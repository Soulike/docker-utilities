import assert from 'node:assert/strict';
import {mkdtemp, readdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {describe, it} from 'node:test';

import {type DdnsConfig, loadConfig} from '../src/config.ts';
import {evaluateHeartbeat} from '../src/heartbeat.ts';
import {startUpdateLoop} from '../src/scheduler.ts';
import {
  createDdnsSyncRunner,
  type DnsResolver,
  type SyncLogger,
  type TargetSyncOutcome,
} from '../src/syncRunner.ts';

interface RecordedRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: Headers;
  readonly redirect: RequestInit['redirect'];
  readonly signal: AbortSignal | null | undefined;
  readonly bodyText: string | undefined;
}

interface RecordedDnsQuery {
  readonly type: 'A' | 'AAAA';
  readonly hostname: string;
}

function createFakeDnsResolver(
  handlers: {
    readonly resolve4?: (
      hostname: string,
    ) => Promise<readonly string[]> | readonly string[];
    readonly resolve6?: (
      hostname: string,
    ) => Promise<readonly string[]> | readonly string[];
  } = {},
): {
  readonly dnsResolver: DnsResolver;
  readonly queries: RecordedDnsQuery[];
} {
  const queries: RecordedDnsQuery[] = [];
  return {
    dnsResolver: {
      async resolve4(hostname) {
        queries.push({type: 'A', hostname});
        if (handlers.resolve4 === undefined) {
          throw new Error(`Unexpected resolve4 query for ${hostname}`);
        }
        return handlers.resolve4(hostname);
      },
      async resolve6(hostname) {
        queries.push({type: 'AAAA', hostname});
        if (handlers.resolve6 === undefined) {
          throw new Error(`Unexpected resolve6 query for ${hostname}`);
        }
        return handlers.resolve6(hostname);
      },
    },
    queries,
  };
}

const IPV4_PROVIDER_URLS: readonly string[] = [
  'https://api.ipify.org',
  'https://ipv4.icanhazip.com',
  'https://v4.ident.me',
];

const IPV6_PROVIDER_URLS: readonly string[] = [
  'https://api6.ipify.org',
  'https://ipv6.icanhazip.com',
  'https://v6.ident.me',
];

function isVultrRequest(request: RecordedRequest): boolean {
  return request.url.startsWith('https://api.vultr.com/');
}

function createDnsError(code: string, hostname: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`query ${code} ${hostname}`), {
    code,
    hostname,
  });
}

interface RecordedLogs {
  readonly infos: string[];
  readonly errors: Array<{readonly message: string; readonly error: unknown}>;
}

function createRecordingLogger(): {
  readonly logger: SyncLogger;
  readonly logs: RecordedLogs;
} {
  const logs: RecordedLogs = {infos: [], errors: []};
  return {
    logger: {
      info(message) {
        logs.infos.push(message);
      },
      error(message, error) {
        logs.errors.push({message, error});
      },
    },
    logs,
  };
}

async function loadTestConfig(
  t: {after(fn: () => Promise<void> | void): void},
  overrides: NodeJS.ProcessEnv = {},
  apiKeyContents = 'test-vultr-secret-key\n',
): Promise<{readonly config: DdnsConfig; readonly heartbeatFilePath: string}> {
  const dir = await mkdtemp(join(tmpdir(), 'vultr-ddns-sync-'));
  t.after(async () => {
    await rm(dir, {recursive: true, force: true});
  });
  const apiKeyFile = join(dir, 'vultr-api-key');
  await writeFile(apiKeyFile, apiKeyContents, 'utf-8');
  const heartbeatFilePath = join(dir, 'heartbeat.json');

  const config = await loadConfig({
    DOMAIN: 'example.com',
    IPV4_SUBDOMAIN: 'home',
    VULTR_API_KEY_FILE: apiKeyFile,
    DDNS_INTERVAL: '60',
    DNS_TTL: '300',
    ...overrides,
  });
  return {config, heartbeatFilePath};
}

function createFakeFetch(
  handler: (request: RecordedRequest) => Promise<Response> | Response,
): {
  readonly fetch: typeof globalThis.fetch;
  readonly requests: RecordedRequest[];
} {
  const requests: RecordedRequest[] = [];
  const fakeFetch: typeof globalThis.fetch = async (input, init) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const method = init?.method ?? 'GET';
    const headers = new Headers(init?.headers);
    const bodyText = typeof init?.body === 'string' ? init.body : undefined;
    const recorded: RecordedRequest = {
      url,
      method,
      headers,
      redirect: init?.redirect,
      signal: init?.signal,
      bodyText,
    };
    requests.push(recorded);
    return handler(recorded);
  };
  return {fetch: fakeFetch, requests};
}

function vultrPageResponse(
  records: ReadonlyArray<{
    id: string;
    type: string;
    name: string;
    data: string;
    ttl: number;
    priority?: number;
  }>,
  options: {next?: string; prev?: string; total?: number} = {},
): Response {
  return new Response(
    JSON.stringify({
      records: records.map((record) => ({
        priority: 0,
        ...record,
      })),
      meta: {
        total: options.total ?? records.length,
        links: {
          next: options.next ?? '',
          prev: options.prev ?? '',
        },
      },
    }),
    {status: 200, headers: {'Content-Type': 'application/json'}},
  );
}

describe('createDdnsSyncRunner', () => {
  it('auto-creates a missing A target record via POST with clean payload and logs creation', async (t) => {
    const {config, heartbeatFilePath} = await loadTestConfig(t);
    const {logger, logs} = createRecordingLogger();
    const {fetch, requests} = createFakeFetch((request) => {
      if (request.url === 'https://api.ipify.org' && request.method === 'GET') {
        return new Response('203.0.113.10\n', {status: 200});
      }
      if (
        request.url ===
          'https://api.vultr.com/v2/domains/example.com/records?per_page=500' &&
        request.method === 'GET'
      ) {
        return vultrPageResponse([]);
      }
      if (
        request.url ===
          'https://api.vultr.com/v2/domains/example.com/records' &&
        request.method === 'POST'
      ) {
        return new Response(JSON.stringify({record: {id: 'rec-created-1'}}), {
          status: 201,
          headers: {'Content-Type': 'application/json'},
        });
      }
      throw new Error(`Unexpected request: ${request.method} ${request.url}`);
    });

    const runner = createDdnsSyncRunner(config, {
      fetch,
      logger,
      heartbeatFilePath,
    });
    const outcomes = await runner.syncOnce();

    assert.deepEqual(outcomes, [
      {
        status: 'created',
        target: {
          type: 'A',
          wireName: 'home',
          displayName: 'home.example.com',
        },
        address: '203.0.113.10',
        ttl: 300,
      },
    ] satisfies readonly TargetSyncOutcome[]);

    const postRequest = requests.find((request) => request.method === 'POST');
    assert.ok(postRequest, 'Expected a POST request to create missing record');
    assert.equal(
      postRequest.headers.get('authorization'),
      'Bearer test-vultr-secret-key',
    );
    assert.equal(postRequest.headers.get('content-type'), 'application/json');
    assert.equal(postRequest.redirect, 'error');
    assert.deepEqual(JSON.parse(postRequest.bodyText ?? ''), {
      type: 'A',
      name: 'home',
      data: '203.0.113.10',
      ttl: 300,
    });

    assert.equal(logs.infos.length, 1);
    assert.match(logs.infos[0] ?? '', /home\.example\.com/);
    assert.match(logs.infos[0] ?? '', /203\.0\.113\.10/);
    assert.equal(logs.errors.length, 0);
  });

  it('stays silent and avoids PATCH when existing record IP and TTL already match', async (t) => {
    const {config, heartbeatFilePath} = await loadTestConfig(t);
    const {logger, logs} = createRecordingLogger();
    const {fetch, requests} = createFakeFetch((request) => {
      if (request.url === 'https://api.ipify.org' && request.method === 'GET') {
        return new Response('203.0.113.10', {status: 200});
      }
      if (
        request.url ===
          'https://api.vultr.com/v2/domains/example.com/records?per_page=500' &&
        request.method === 'GET'
      ) {
        return vultrPageResponse([
          {
            id: 'rec-1',
            type: 'A',
            name: 'home',
            data: '203.0.113.10',
            ttl: 300,
          },
        ]);
      }
      throw new Error(`Unexpected request: ${request.method} ${request.url}`);
    });

    const runner = createDdnsSyncRunner(config, {
      fetch,
      logger,
      heartbeatFilePath,
    });
    const outcomes = await runner.syncOnce();

    assert.deepEqual(outcomes, [
      {
        status: 'unchanged',
        target: {
          type: 'A',
          wireName: 'home',
          displayName: 'home.example.com',
        },
        address: '203.0.113.10',
        ttl: 300,
      },
    ]);
    assert.equal(
      requests.some(
        (request) => request.method === 'PATCH' || request.method === 'POST',
      ),
      false,
    );
    assert.deepEqual(logs.infos, []);
    assert.deepEqual(logs.errors, []);
  });

  it('updates a drifted IP address via PATCH with clean {name, data, ttl} payload and logs update', async (t) => {
    const {config, heartbeatFilePath} = await loadTestConfig(t);
    const {logger, logs} = createRecordingLogger();
    const {fetch, requests} = createFakeFetch((request) => {
      if (request.url === 'https://api.ipify.org' && request.method === 'GET') {
        return new Response('203.0.113.20', {status: 200});
      }
      if (
        request.url ===
          'https://api.vultr.com/v2/domains/example.com/records?per_page=500' &&
        request.method === 'GET'
      ) {
        return vultrPageResponse([
          {
            id: 'rec-1',
            type: 'A',
            name: 'home',
            data: '203.0.113.10',
            ttl: 300,
          },
        ]);
      }
      if (
        request.url ===
          'https://api.vultr.com/v2/domains/example.com/records/rec-1' &&
        request.method === 'PATCH'
      ) {
        return new Response(null, {status: 204});
      }
      throw new Error(`Unexpected request: ${request.method} ${request.url}`);
    });

    const runner = createDdnsSyncRunner(config, {
      fetch,
      logger,
      heartbeatFilePath,
    });
    const outcomes = await runner.syncOnce();

    assert.deepEqual(outcomes, [
      {
        status: 'updated',
        target: {
          type: 'A',
          wireName: 'home',
          displayName: 'home.example.com',
        },
        address: '203.0.113.20',
        ttl: 300,
      },
    ]);

    const patchRequest = requests.find((request) => request.method === 'PATCH');
    assert.ok(patchRequest, 'Expected a PATCH request for drifted IP');
    assert.equal(patchRequest.redirect, 'error');
    assert.equal(
      patchRequest.headers.get('authorization'),
      'Bearer test-vultr-secret-key',
    );
    assert.equal(patchRequest.headers.get('content-type'), 'application/json');
    assert.deepEqual(JSON.parse(patchRequest.bodyText ?? ''), {
      name: 'home',
      data: '203.0.113.20',
      ttl: 300,
    });
    assert.equal(logs.infos.length, 1);
    assert.match(logs.infos[0] ?? '', /home\.example\.com/);
    assert.match(logs.infos[0] ?? '', /203\.0\.113\.20/);
    assert.equal(logs.errors.length, 0);
  });

  it('updates via PATCH when IP matches but configured DNS_TTL changed', async (t) => {
    const {config, heartbeatFilePath} = await loadTestConfig(t, {
      DNS_TTL: '180',
    });
    const {logger, logs} = createRecordingLogger();
    const {fetch, requests} = createFakeFetch((request) => {
      if (request.url === 'https://api.ipify.org' && request.method === 'GET') {
        return new Response('203.0.113.10', {status: 200});
      }
      if (
        request.url ===
          'https://api.vultr.com/v2/domains/example.com/records?per_page=500' &&
        request.method === 'GET'
      ) {
        return vultrPageResponse([
          {
            id: 'rec-ttl',
            type: 'A',
            name: 'home',
            data: '203.0.113.10',
            ttl: 600,
          },
        ]);
      }
      if (
        request.url ===
          'https://api.vultr.com/v2/domains/example.com/records/rec-ttl' &&
        request.method === 'PATCH'
      ) {
        return new Response(null, {status: 204});
      }
      throw new Error(`Unexpected request: ${request.method} ${request.url}`);
    });

    const runner = createDdnsSyncRunner(config, {
      fetch,
      logger,
      heartbeatFilePath,
    });
    const outcomes = await runner.syncOnce();

    assert.deepEqual(outcomes, [
      {
        status: 'updated',
        target: {
          type: 'A',
          wireName: 'home',
          displayName: 'home.example.com',
        },
        address: '203.0.113.10',
        ttl: 180,
      },
    ]);
    const patchRequest = requests.find((request) => request.method === 'PATCH');
    assert.ok(patchRequest);
    assert.deepEqual(JSON.parse(patchRequest.bodyText ?? ''), {
      name: 'home',
      data: '203.0.113.10',
      ttl: 180,
    });
    assert.equal(logs.infos.length, 1);
    assert.equal(logs.errors.length, 0);
  });

  it('maps @ apex targets to empty wire name across list/create/update, shares one zone listing, and logs bare zone name', async (t) => {
    const {config, heartbeatFilePath} = await loadTestConfig(t, {
      IPV4_SUBDOMAIN: '@',
      IPV6_SUBDOMAIN: '@',
    });
    const {logger, logs} = createRecordingLogger();
    const {fetch, requests} = createFakeFetch((request) => {
      if (request.url === 'https://api.ipify.org' && request.method === 'GET') {
        return new Response('203.0.113.55', {status: 200});
      }
      if (
        request.url === 'https://api6.ipify.org' &&
        request.method === 'GET'
      ) {
        return new Response('2001:db8::55', {status: 200});
      }
      if (
        request.url ===
          'https://api.vultr.com/v2/domains/example.com/records?per_page=500' &&
        request.method === 'GET'
      ) {
        return vultrPageResponse([
          {
            id: 'apex-a',
            type: 'A',
            name: '',
            data: '203.0.113.10',
            ttl: 300,
          },
          {
            id: 'sub-a',
            type: 'A',
            name: '@',
            data: '198.51.100.1',
            ttl: 300,
          },
        ]);
      }
      if (
        request.url ===
          'https://api.vultr.com/v2/domains/example.com/records/apex-a' &&
        request.method === 'PATCH'
      ) {
        return new Response(null, {status: 204});
      }
      if (
        request.url ===
          'https://api.vultr.com/v2/domains/example.com/records' &&
        request.method === 'POST'
      ) {
        return new Response(JSON.stringify({record: {id: 'apex-aaaa'}}), {
          status: 201,
        });
      }
      throw new Error(`Unexpected request: ${request.method} ${request.url}`);
    });

    const runner = createDdnsSyncRunner(config, {
      fetch,
      logger,
      heartbeatFilePath,
    });
    const outcomes = await runner.syncOnce();

    assert.deepEqual(outcomes, [
      {
        status: 'updated',
        target: {type: 'A', wireName: '', displayName: 'example.com'},
        address: '203.0.113.55',
        ttl: 300,
      },
      {
        status: 'created',
        target: {type: 'AAAA', wireName: '', displayName: 'example.com'},
        address: '2001:db8::55',
        ttl: 300,
      },
    ]);

    const listRequests = requests.filter(
      (request) =>
        request.method === 'GET' &&
        request.url.startsWith('https://api.vultr.com/'),
    );
    assert.equal(listRequests.length, 1);

    const patchRequest = requests.find((request) => request.method === 'PATCH');
    assert.ok(patchRequest);
    assert.deepEqual(JSON.parse(patchRequest.bodyText ?? ''), {
      name: '',
      data: '203.0.113.55',
      ttl: 300,
    });

    const postRequest = requests.find((request) => request.method === 'POST');
    assert.ok(postRequest);
    assert.deepEqual(JSON.parse(postRequest.bodyText ?? ''), {
      type: 'AAAA',
      name: '',
      data: '2001:db8::55',
      ttl: 300,
    });

    assert.equal(logs.infos.length, 2);
    for (const line of logs.infos) {
      assert.match(line, /\bexample\.com\b/);
      assert.doesNotMatch(line, /@\.example\.com/);
      assert.doesNotMatch(line, / \.example\.com/);
    }
    assert.equal(logs.errors.length, 0);
  });

  it('treats differently compressed or cased IPv6 representations as unchanged without PATCH', async (t) => {
    const {config, heartbeatFilePath} = await loadTestConfig(t, {
      IPV4_SUBDOMAIN: '',
      IPV6_SUBDOMAIN: 'ipv6',
    });
    const {logger, logs} = createRecordingLogger();
    const {fetch, requests} = createFakeFetch((request) => {
      if (
        request.url === 'https://api6.ipify.org' &&
        request.method === 'GET'
      ) {
        return new Response('2001:db8::1', {status: 200});
      }
      if (
        request.url ===
          'https://api.vultr.com/v2/domains/example.com/records?per_page=500' &&
        request.method === 'GET'
      ) {
        return vultrPageResponse([
          {
            id: 'rec-v6',
            type: 'AAAA',
            name: 'ipv6',
            data: '2001:0DB8:0000:0000:0000:0000:0000:0001',
            ttl: 300,
          },
        ]);
      }
      throw new Error(`Unexpected request: ${request.method} ${request.url}`);
    });

    const runner = createDdnsSyncRunner(config, {
      fetch,
      logger,
      heartbeatFilePath,
    });
    const outcomes = await runner.syncOnce();

    assert.deepEqual(outcomes, [
      {
        status: 'unchanged',
        target: {
          type: 'AAAA',
          wireName: 'ipv6',
          displayName: 'ipv6.example.com',
        },
        address: '2001:db8::1',
        ttl: 300,
      },
    ]);
    assert.equal(
      requests.some(
        (request) => request.method === 'PATCH' || request.method === 'POST',
      ),
      false,
    );
    assert.deepEqual(logs.infos, []);
    assert.deepEqual(logs.errors, []);
  });

  it('rejects CIDR suffixes, IPv6 zone IDs, wrong family, and garbage IP responses without mutating Vultr', async (t) => {
    const cases: ReadonlyArray<{
      readonly label: string;
      readonly env: NodeJS.ProcessEnv;
      readonly ipUrls: readonly string[];
      readonly body: string;
    }> = [
      {
        label: 'IPv4 CIDR',
        env: {IPV4_SUBDOMAIN: 'home', IPV6_SUBDOMAIN: ''},
        ipUrls: IPV4_PROVIDER_URLS,
        body: '203.0.113.10/24',
      },
      {
        label: 'IPv6 returned for IPv4',
        env: {IPV4_SUBDOMAIN: 'home', IPV6_SUBDOMAIN: ''},
        ipUrls: IPV4_PROVIDER_URLS,
        body: '2001:db8::1',
      },
      {
        label: 'IPv6 CIDR',
        env: {IPV4_SUBDOMAIN: '', IPV6_SUBDOMAIN: 'home'},
        ipUrls: IPV6_PROVIDER_URLS,
        body: '2001:db8::1/64',
      },
      {
        label: 'IPv6 zone index',
        env: {IPV4_SUBDOMAIN: '', IPV6_SUBDOMAIN: 'home'},
        ipUrls: IPV6_PROVIDER_URLS,
        body: 'fe80::1%eth0',
      },
      {
        label: 'IPv4 returned for IPv6',
        env: {IPV4_SUBDOMAIN: '', IPV6_SUBDOMAIN: 'home'},
        ipUrls: IPV6_PROVIDER_URLS,
        body: '203.0.113.10',
      },
      {
        label: 'non-IP text',
        env: {IPV4_SUBDOMAIN: 'home', IPV6_SUBDOMAIN: ''},
        ipUrls: IPV4_PROVIDER_URLS,
        body: '<html>error</html>',
      },
    ];

    for (const testCase of cases) {
      const {config, heartbeatFilePath} = await loadTestConfig(t, testCase.env);
      const {logger, logs} = createRecordingLogger();
      const {fetch, requests} = createFakeFetch((request) => {
        if (testCase.ipUrls.includes(request.url) && request.method === 'GET') {
          return new Response(testCase.body, {status: 200});
        }
        throw new Error(
          `[${testCase.label}] Vultr should not be called on invalid observed IP: ${request.method} ${request.url}`,
        );
      });

      const runner = createDdnsSyncRunner(config, {
        fetch,
        logger,
        heartbeatFilePath,
      });
      const outcomes = await runner.syncOnce();

      assert.equal(outcomes.length, 1, testCase.label);
      assert.equal(outcomes[0]?.status, 'failed', testCase.label);
      assert.deepEqual(
        requests.map((request) => request.url),
        testCase.ipUrls,
        testCase.label,
      );
      assert.equal(logs.infos.length, 0, testCase.label);
      assert.equal(logs.errors.length, 1, testCase.label);
    }
  });

  it('updates IPv6 record via PATCH when canonical IPv6 address genuinely differs', async (t) => {
    const {config, heartbeatFilePath} = await loadTestConfig(t, {
      IPV4_SUBDOMAIN: '',
      IPV6_SUBDOMAIN: 'ipv6',
    });
    const {logger, logs} = createRecordingLogger();
    const {fetch, requests} = createFakeFetch((request) => {
      if (
        request.url === 'https://api6.ipify.org' &&
        request.method === 'GET'
      ) {
        return new Response('2001:db8::2', {status: 200});
      }
      if (
        request.url ===
          'https://api.vultr.com/v2/domains/example.com/records?per_page=500' &&
        request.method === 'GET'
      ) {
        return vultrPageResponse([
          {
            id: 'rec-v6',
            type: 'AAAA',
            name: 'ipv6',
            data: '2001:0db8:0000:0000:0000:0000:0000:0001',
            ttl: 300,
          },
        ]);
      }
      if (
        request.url ===
          'https://api.vultr.com/v2/domains/example.com/records/rec-v6' &&
        request.method === 'PATCH'
      ) {
        return new Response(null, {status: 204});
      }
      throw new Error(`Unexpected request: ${request.method} ${request.url}`);
    });

    const runner = createDdnsSyncRunner(config, {
      fetch,
      logger,
      heartbeatFilePath,
    });
    const outcomes = await runner.syncOnce();

    assert.equal(outcomes[0]?.status, 'updated');
    const patchRequest = requests.find((request) => request.method === 'PATCH');
    assert.ok(patchRequest);
    assert.deepEqual(JSON.parse(patchRequest.bodyText ?? ''), {
      name: 'ipv6',
      data: '2001:db8::2',
      ttl: 300,
    });
    assert.equal(logs.infos.length, 1);
  });

  it('paginates zone records with per_page=500 and meta.links.next cursors', async (t) => {
    const {config, heartbeatFilePath} = await loadTestConfig(t);
    const {logger, logs} = createRecordingLogger();
    const {fetch, requests} = createFakeFetch((request) => {
      if (request.url === 'https://api.ipify.org' && request.method === 'GET') {
        return new Response('203.0.113.42', {status: 200});
      }
      if (
        request.url ===
          'https://api.vultr.com/v2/domains/example.com/records?per_page=500' &&
        request.method === 'GET'
      ) {
        return vultrPageResponse(
          [
            {
              id: 'other-1',
              type: 'A',
              name: 'other',
              data: '198.51.100.1',
              ttl: 300,
            },
          ],
          {next: 'cursor-page-2', total: 2},
        );
      }
      if (
        request.url ===
          'https://api.vultr.com/v2/domains/example.com/records?per_page=500&cursor=cursor-page-2' &&
        request.method === 'GET'
      ) {
        return vultrPageResponse(
          [
            {
              id: 'rec-page-2',
              type: 'A',
              name: 'home',
              data: '203.0.113.10',
              ttl: 300,
            },
          ],
          {next: '', prev: 'cursor-page-1', total: 2},
        );
      }
      if (
        request.url ===
          'https://api.vultr.com/v2/domains/example.com/records/rec-page-2' &&
        request.method === 'PATCH'
      ) {
        return new Response(null, {status: 204});
      }
      throw new Error(`Unexpected request: ${request.method} ${request.url}`);
    });

    const runner = createDdnsSyncRunner(config, {
      fetch,
      logger,
      heartbeatFilePath,
    });
    const outcomes = await runner.syncOnce();

    assert.deepEqual(outcomes, [
      {
        status: 'updated',
        target: {
          type: 'A',
          wireName: 'home',
          displayName: 'home.example.com',
        },
        address: '203.0.113.42',
        ttl: 300,
      },
    ]);
    assert.equal(
      requests.filter(
        (request) =>
          request.method === 'GET' &&
          request.url.startsWith('https://api.vultr.com/'),
      ).length,
      2,
    );
    assert.equal(logs.errors.length, 0);
  });

  it('fails explicitly when Vultr pagination repeats a cursor without looping or mutating', async (t) => {
    const {config, heartbeatFilePath} = await loadTestConfig(t);
    const {logger, logs} = createRecordingLogger();
    const {fetch, requests} = createFakeFetch((request) => {
      if (request.url === 'https://api.ipify.org' && request.method === 'GET') {
        return new Response('203.0.113.42', {status: 200});
      }
      if (
        request.url ===
          'https://api.vultr.com/v2/domains/example.com/records?per_page=500' &&
        request.method === 'GET'
      ) {
        return vultrPageResponse([], {next: 'cursor-a'});
      }
      if (
        request.url ===
          'https://api.vultr.com/v2/domains/example.com/records?per_page=500&cursor=cursor-a' &&
        request.method === 'GET'
      ) {
        return vultrPageResponse([], {next: 'cursor-b'});
      }
      if (
        request.url ===
          'https://api.vultr.com/v2/domains/example.com/records?per_page=500&cursor=cursor-b' &&
        request.method === 'GET'
      ) {
        return vultrPageResponse([], {next: 'cursor-a'});
      }
      throw new Error(`Unexpected request: ${request.method} ${request.url}`);
    });

    const runner = createDdnsSyncRunner(config, {
      fetch,
      logger,
      heartbeatFilePath,
    });
    const outcomes = await runner.syncOnce();

    assert.equal(outcomes.length, 1);
    const outcome = outcomes[0];
    assert.ok(outcome && outcome.status === 'failed');
    assert.ok(outcome.error instanceof Error);
    assert.match(outcome.error.message, /cursor-a/i);
    assert.equal(
      requests.some(
        (request) => request.method === 'POST' || request.method === 'PATCH',
      ),
      false,
    );
    assert.equal(logs.infos.length, 0);
    assert.equal(logs.errors.length, 1);
  });

  it('fails explicitly without mutating when Vultr returns duplicate matching records', async (t) => {
    const {config, heartbeatFilePath} = await loadTestConfig(t);
    const {logger, logs} = createRecordingLogger();
    const {fetch, requests} = createFakeFetch((request) => {
      if (request.url === 'https://api.ipify.org' && request.method === 'GET') {
        return new Response('203.0.113.10', {status: 200});
      }
      if (
        request.url ===
          'https://api.vultr.com/v2/domains/example.com/records?per_page=500' &&
        request.method === 'GET'
      ) {
        return vultrPageResponse([
          {
            id: 'dup-1',
            type: 'A',
            name: 'home',
            data: '203.0.113.10',
            ttl: 300,
          },
          {
            id: 'dup-2',
            type: 'A',
            name: 'home',
            data: '203.0.113.99',
            ttl: 300,
          },
        ]);
      }
      throw new Error(`Unexpected request: ${request.method} ${request.url}`);
    });

    const runner = createDdnsSyncRunner(config, {
      fetch,
      logger,
      heartbeatFilePath,
    });
    const outcomes = await runner.syncOnce();

    assert.equal(outcomes.length, 1);
    const outcome = outcomes[0];
    assert.ok(outcome && outcome.status === 'failed');
    assert.ok(outcome.error instanceof Error);
    assert.match(outcome.error.message, /home\.example\.com/);
    assert.match(outcome.error.message, /\bA\b/);
    assert.match(outcome.error.message, /\b2\b/);
    assert.equal(
      requests.some(
        (request) => request.method === 'POST' || request.method === 'PATCH',
      ),
      false,
    );
    assert.equal(logs.infos.length, 0);
    assert.equal(logs.errors.length, 1);
  });

  it('percent-encodes zone and record ID path segments across GET, POST, and PATCH', async (t) => {
    const rawZone = 'example.com/nested?x=1#frag';
    const expectedEncodedZone = 'example.com%2Fnested%3Fx%3D1%23frag';
    const rawRecordId = 'rec/42?override=true#hash';
    const expectedEncodedRecordId = 'rec%2F42%3Foverride%3Dtrue%23hash';

    const {config, heartbeatFilePath} = await loadTestConfig(t, {
      DOMAIN: rawZone,
      IPV4_SUBDOMAIN: 'home',
      IPV6_SUBDOMAIN: 'v6',
    });
    const {logger, logs} = createRecordingLogger();
    const {fetch, requests} = createFakeFetch((request) => {
      if (request.url === 'https://api.ipify.org' && request.method === 'GET') {
        return new Response('203.0.113.11', {status: 200});
      }
      if (
        request.url === 'https://api6.ipify.org' &&
        request.method === 'GET'
      ) {
        return new Response('2001:db8::11', {status: 200});
      }
      if (
        request.url ===
          `https://api.vultr.com/v2/domains/${expectedEncodedZone}/records?per_page=500` &&
        request.method === 'GET'
      ) {
        return vultrPageResponse([
          {
            id: rawRecordId,
            type: 'A',
            name: 'home',
            data: '203.0.113.10',
            ttl: 300,
          },
        ]);
      }
      if (
        request.url ===
          `https://api.vultr.com/v2/domains/${expectedEncodedZone}/records/${expectedEncodedRecordId}` &&
        request.method === 'PATCH'
      ) {
        return new Response(null, {status: 204});
      }
      if (
        request.url ===
          `https://api.vultr.com/v2/domains/${expectedEncodedZone}/records` &&
        request.method === 'POST'
      ) {
        return new Response(JSON.stringify({record: {id: 'new-v6'}}), {
          status: 201,
        });
      }
      throw new Error(`Unexpected request: ${request.method} ${request.url}`);
    });

    const runner = createDdnsSyncRunner(config, {
      fetch,
      logger,
      heartbeatFilePath,
    });
    const outcomes = await runner.syncOnce();

    assert.equal(outcomes[0]?.status, 'updated');
    assert.equal(outcomes[1]?.status, 'created');
    assert.equal(logs.errors.length, 0);

    for (const request of requests) {
      assert.equal(request.redirect, 'error');
    }
    const ipRequests = requests.filter((request) =>
      request.url.includes('ipify.org'),
    );
    assert.equal(ipRequests.length, 2);
    for (const request of ipRequests) {
      assert.equal(request.headers.get('authorization'), null);
    }
  });

  function createTrackedBodyResponse(
    trackers: Array<{readonly label: string; settled: boolean}>,
    label: string,
    payload: string,
    status: number,
    statusText = '',
  ): Response {
    const tracker = {label, settled: false};
    trackers.push(tracker);
    const bytes = new TextEncoder().encode(payload);
    let sent = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!sent) {
          sent = true;
          controller.enqueue(bytes);
          return;
        }
        tracker.settled = true;
        controller.close();
      },
      cancel() {
        tracker.settled = true;
      },
    });
    return new Response(stream, {status, statusText});
  }

  it('consumes or cancels response bodies across GET, POST, and PATCH operations', async (t) => {
    const trackers: Array<{readonly label: string; settled: boolean}> = [];
    const {config, heartbeatFilePath} = await loadTestConfig(t, {
      IPV4_SUBDOMAIN: 'home',
      IPV6_SUBDOMAIN: 'v6',
    });
    const {logger} = createRecordingLogger();
    const {fetch} = createFakeFetch((request) => {
      if (request.url === 'https://api.ipify.org') {
        return createTrackedBodyResponse(
          trackers,
          'ip-v4',
          '203.0.113.10',
          200,
        );
      }
      if (request.url === 'https://api6.ipify.org') {
        return createTrackedBodyResponse(trackers, 'ip-v6', '2001:db8::2', 200);
      }
      if (request.method === 'GET') {
        return createTrackedBodyResponse(
          trackers,
          'vultr-list',
          JSON.stringify({
            records: [
              {
                id: 'rec-v6',
                type: 'AAAA',
                name: 'v6',
                data: '2001:db8::1',
                ttl: 300,
                priority: 0,
              },
            ],
            meta: {total: 1, links: {next: '', prev: ''}},
          }),
          200,
        );
      }
      if (request.method === 'POST') {
        return createTrackedBodyResponse(
          trackers,
          'vultr-create-201',
          JSON.stringify({record: {id: 'rec-v4'}}),
          201,
        );
      }
      if (request.method === 'PATCH') {
        return createTrackedBodyResponse(trackers, 'vultr-patch-200', '', 200);
      }
      throw new Error(`Unexpected: ${request.method} ${request.url}`);
    });

    const outcomes = await createDdnsSyncRunner(config, {
      fetch,
      logger,
      heartbeatFilePath,
    }).syncOnce();

    assert.equal(outcomes[0]?.status, 'created');
    assert.equal(outcomes[1]?.status, 'updated');
    for (const tracker of trackers) {
      assert.equal(
        tracker.settled,
        true,
        `Response body "${tracker.label}" was neither consumed nor cancelled`,
      );
    }
  });

  it('consumes error response bodies on HTTP failures and never leaks the API key', async (t) => {
    const trackers: Array<{readonly label: string; settled: boolean}> = [];
    const secretKey = 'super-secret-vultr-token-12345';
    const {config, heartbeatFilePath} = await loadTestConfig(
      t,
      {},
      `${secretKey}\n`,
    );
    const {logger, logs} = createRecordingLogger();
    const {fetch} = createFakeFetch((request) => {
      if (request.url === 'https://api.ipify.org') {
        return createTrackedBodyResponse(
          trackers,
          'ip-err',
          '203.0.113.10',
          200,
        );
      }
      return createTrackedBodyResponse(
        trackers,
        'vultr-500',
        '{"error":"internal server failure"}',
        500,
        'Internal Server Error',
      );
    });

    const outcomes = await createDdnsSyncRunner(config, {
      fetch,
      logger,
      heartbeatFilePath,
    }).syncOnce();

    const outcome = outcomes[0];
    assert.ok(outcome && outcome.status === 'failed');
    assert.ok(outcome.error instanceof Error);
    assert.match(outcome.error.message, /500/);
    assert.match(outcome.error.message, /internal server failure/);
    assert.equal(outcome.error.message.includes(secretKey), false);
    assert.equal(logs.errors.length, 1);
    for (const tracker of trackers) {
      assert.equal(tracker.settled, true, tracker.label);
    }
  });

  it('rejects malformed Vultr JSON responses via schema validation and settles the response body', async (t) => {
    const trackers: Array<{readonly label: string; settled: boolean}> = [];
    const {config, heartbeatFilePath} = await loadTestConfig(t);
    const {logger} = createRecordingLogger();
    const {fetch} = createFakeFetch((request) => {
      if (request.url === 'https://api.ipify.org') {
        return createTrackedBodyResponse(
          trackers,
          'ip-bad-schema',
          '203.0.113.10',
          200,
        );
      }
      return createTrackedBodyResponse(
        trackers,
        'vultr-bad-schema',
        JSON.stringify({records: [{id: '', type: 'A'}]}),
        200,
      );
    });

    const outcomes = await createDdnsSyncRunner(config, {
      fetch,
      logger,
      heartbeatFilePath,
    }).syncOnce();

    assert.equal(outcomes[0]?.status, 'failed');
    for (const tracker of trackers) {
      assert.equal(tracker.settled, true, tracker.label);
    }
  });

  it('enforces redirect: error and surfaces redirect rejection as a target failure', async (t) => {
    const {config, heartbeatFilePath} = await loadTestConfig(t);
    const {logger, logs} = createRecordingLogger();
    const {fetch} = createFakeFetch((request) => {
      if (request.url === 'https://api.ipify.org') {
        return new Response('203.0.113.10', {status: 200});
      }
      assert.equal(request.redirect, 'error');
      throw new TypeError('fetch failed: unexpected redirect');
    });

    const outcomes = await createDdnsSyncRunner(config, {
      fetch,
      logger,
      heartbeatFilePath,
    }).syncOnce();

    const outcome = outcomes[0];
    assert.ok(outcome && outcome.status === 'failed');
    assert.ok(outcome.error instanceof TypeError);
    assert.match(outcome.error.message, /redirect/i);
    assert.equal(logs.errors.length, 1);
  });

  it('aborts immediately without making HTTP requests when caller signal is already aborted', async (t) => {
    const {config, heartbeatFilePath} = await loadTestConfig(t);
    const {logger, logs} = createRecordingLogger();
    const {fetch, requests} = createFakeFetch(() => {
      throw new Error('fetch must not be invoked when already aborted');
    });
    const controller = new AbortController();
    const stopReason = new Error('daemon shutting down');
    controller.abort(stopReason);

    const runner = createDdnsSyncRunner(config, {
      fetch,
      logger,
      heartbeatFilePath,
    });
    await assert.rejects(
      () => runner.syncOnce({signal: controller.signal}),
      (error: unknown) => error === stopReason,
    );
    assert.equal(requests.length, 0);
    assert.equal(logs.errors.length, 0);
  });

  it('propagates mid-flight caller AbortSignal cancellation to fetch and stops subsequent work', async (t) => {
    const {config, heartbeatFilePath} = await loadTestConfig(t, {
      IPV4_SUBDOMAIN: 'ipv4',
      IPV6_SUBDOMAIN: 'ipv6',
    });
    const {logger, logs} = createRecordingLogger();
    const controller = new AbortController();
    const stopReason = new Error('SIGTERM received');

    const {fetch, requests} = createFakeFetch((request) => {
      return new Promise<Response>((_resolve, reject) => {
        const signal = request.signal;
        assert.ok(signal, 'Expected composed AbortSignal on fetch request');
        const onAbort = () => {
          reject(signal.reason);
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, {once: true});
        controller.abort(stopReason);
      });
    });

    const runner = createDdnsSyncRunner(config, {
      fetch,
      logger,
      heartbeatFilePath,
    });
    await assert.rejects(
      () => runner.syncOnce({signal: controller.signal}),
      (error: unknown) => error === stopReason,
    );
    assert.equal(requests.length, 1);
    assert.equal(logs.errors.length, 0);
  });

  it('falls back across built-in IPv4 providers on network error and non-2xx responses', async (t) => {
    const trackers: Array<{readonly label: string; settled: boolean}> = [];
    const {config, heartbeatFilePath} = await loadTestConfig(t);
    const {logger, logs} = createRecordingLogger();
    const {fetch, requests} = createFakeFetch((request) => {
      if (request.url === 'https://api.ipify.org' && request.method === 'GET') {
        throw new TypeError('fetch failed', {
          cause: Object.assign(new Error('connect ECONNREFUSED'), {
            code: 'ECONNREFUSED',
          }),
        });
      }
      if (
        request.url === 'https://ipv4.icanhazip.com' &&
        request.method === 'GET'
      ) {
        return createTrackedBodyResponse(
          trackers,
          'icanhazip-503',
          'service unavailable',
          503,
          'Service Unavailable',
        );
      }
      if (request.url === 'https://v4.ident.me' && request.method === 'GET') {
        return new Response('203.0.113.77\n', {status: 200});
      }
      if (
        request.url ===
          'https://api.vultr.com/v2/domains/example.com/records?per_page=500' &&
        request.method === 'GET'
      ) {
        return vultrPageResponse([
          {
            id: 'rec-1',
            type: 'A',
            name: 'home',
            data: '203.0.113.10',
            ttl: 300,
          },
        ]);
      }
      if (
        request.url ===
          'https://api.vultr.com/v2/domains/example.com/records/rec-1' &&
        request.method === 'PATCH'
      ) {
        return new Response(null, {status: 204});
      }
      throw new Error(`Unexpected request: ${request.method} ${request.url}`);
    });

    const outcomes = await createDdnsSyncRunner(config, {
      fetch,
      logger,
      heartbeatFilePath,
    }).syncOnce();

    assert.deepEqual(outcomes, [
      {
        status: 'updated',
        target: {
          type: 'A',
          wireName: 'home',
          displayName: 'home.example.com',
        },
        address: '203.0.113.77',
        ttl: 300,
      },
    ]);

    const ipRequests = requests.filter((request) => !isVultrRequest(request));
    assert.deepEqual(
      ipRequests.map((request) => request.url),
      IPV4_PROVIDER_URLS,
    );
    for (const request of ipRequests) {
      assert.equal(request.redirect, 'error');
      assert.equal(request.headers.get('authorization'), null);
    }
    for (const tracker of trackers) {
      assert.equal(tracker.settled, true, tracker.label);
    }
    assert.equal(logs.infos.length, 1);
    assert.equal(logs.errors.length, 0);
  });

  it('falls back across built-in IPv6 providers on invalid address body and per-request timeout', async (t) => {
    const {config, heartbeatFilePath} = await loadTestConfig(t, {
      IPV4_SUBDOMAIN: '',
      IPV6_SUBDOMAIN: 'home',
    });
    const {logger, logs} = createRecordingLogger();
    const callerController = new AbortController();
    const {fetch, requests} = createFakeFetch((request) => {
      if (
        request.url === 'https://api6.ipify.org' &&
        request.method === 'GET'
      ) {
        return new Response('203.0.113.10', {status: 200});
      }
      if (
        request.url === 'https://ipv6.icanhazip.com' &&
        request.method === 'GET'
      ) {
        return new Promise<Response>((_resolve, reject) => {
          const signal = request.signal;
          assert.ok(signal, 'Expected composed timeout signal');
          const onAbort = () => reject(signal.reason);
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener('abort', onAbort, {once: true});
        });
      }
      if (request.url === 'https://v6.ident.me' && request.method === 'GET') {
        return new Response('2001:db8:abcd::9f1e\n', {status: 200});
      }
      if (
        request.url ===
          'https://api.vultr.com/v2/domains/example.com/records?per_page=500' &&
        request.method === 'GET'
      ) {
        return vultrPageResponse([]);
      }
      if (
        request.url ===
          'https://api.vultr.com/v2/domains/example.com/records' &&
        request.method === 'POST'
      ) {
        return new Response(JSON.stringify({record: {id: 'rec-v6'}}), {
          status: 201,
        });
      }
      throw new Error(`Unexpected request: ${request.method} ${request.url}`);
    });

    const outcomes = await createDdnsSyncRunner(config, {
      fetch,
      logger,
      requestTimeoutMs: 25,
      heartbeatFilePath,
    }).syncOnce({signal: callerController.signal});

    assert.deepEqual(outcomes, [
      {
        status: 'created',
        target: {
          type: 'AAAA',
          wireName: 'home',
          displayName: 'home.example.com',
        },
        address: '2001:db8:abcd::9f1e',
        ttl: 300,
      },
    ]);
    assert.deepEqual(
      requests
        .filter((request) => !isVultrRequest(request))
        .map((request) => request.url),
      IPV6_PROVIDER_URLS,
    );
    assert.equal(logs.infos.length, 1);
    assert.equal(logs.errors.length, 0);
  });

  it('fails clearly with all provider diagnostics only when every Observed IP provider fails', async (t) => {
    const {config, heartbeatFilePath} = await loadTestConfig(t);
    const {logger, logs} = createRecordingLogger();
    const {fetch, requests} = createFakeFetch((request) => {
      if (request.url === 'https://api.ipify.org') {
        throw new TypeError('fetch failed', {
          cause: new Error('ECONNRESET'),
        });
      }
      if (request.url === 'https://ipv4.icanhazip.com') {
        return new Response('bad gateway', {status: 502});
      }
      if (request.url === 'https://v4.ident.me') {
        return new Response('not-an-ip', {status: 200});
      }
      throw new Error(`Vultr should not be called: ${request.url}`);
    });

    const outcomes = await createDdnsSyncRunner(config, {
      fetch,
      logger,
      heartbeatFilePath,
    }).syncOnce();

    assert.equal(outcomes.length, 1);
    const outcome = outcomes[0];
    assert.ok(outcome && outcome.status === 'failed');
    assert.ok(outcome.error instanceof AggregateError);
    assert.equal(outcome.error.errors.length, 3);
    assert.match(outcome.error.message, /api\.ipify\.org/);
    assert.match(outcome.error.message, /ECONNRESET/);
    assert.match(outcome.error.message, /ipv4\.icanhazip\.com/);
    assert.match(outcome.error.message, /502/);
    assert.match(outcome.error.message, /v4\.ident\.me/);
    assert.match(outcome.error.message, /not-an-ip/);
    assert.equal(requests.some(isVultrRequest), false);
    assert.equal(logs.infos.length, 0);
    assert.equal(logs.errors.length, 1);
  });

  it('bypasses DNS on startup reconciliation and skips Vultr on steady-state ticks when DNS matches canonically', async (t) => {
    const {config, heartbeatFilePath} = await loadTestConfig(t, {
      IPV4_SUBDOMAIN: '@',
      IPV6_SUBDOMAIN: '@',
      DNS_TTL: '180',
    });
    const {logger, logs} = createRecordingLogger();
    const {dnsResolver, queries} = createFakeDnsResolver({
      resolve4: (hostname) => {
        assert.equal(hostname, 'example.com');
        return ['203.0.113.10'];
      },
      resolve6: (hostname) => {
        assert.equal(hostname, 'example.com');
        return ['2001:0DB8:0000:0000:0000:0000:0000:0001'];
      },
    });
    const {fetch, requests} = createFakeFetch((request) => {
      if (request.url === 'https://api.ipify.org') {
        return new Response('203.0.113.10', {status: 200});
      }
      if (request.url === 'https://api6.ipify.org') {
        return new Response('2001:db8::1', {status: 200});
      }
      if (
        request.url ===
          'https://api.vultr.com/v2/domains/example.com/records?per_page=500' &&
        request.method === 'GET'
      ) {
        return vultrPageResponse([
          {
            id: 'apex-a',
            type: 'A',
            name: '',
            data: '203.0.113.10',
            ttl: 600,
          },
        ]);
      }
      if (
        request.url ===
          'https://api.vultr.com/v2/domains/example.com/records/apex-a' &&
        request.method === 'PATCH'
      ) {
        return new Response(null, {status: 204});
      }
      if (
        request.url ===
          'https://api.vultr.com/v2/domains/example.com/records' &&
        request.method === 'POST'
      ) {
        return new Response(JSON.stringify({record: {id: 'apex-aaaa'}}), {
          status: 201,
        });
      }
      throw new Error(`Unexpected request: ${request.method} ${request.url}`);
    });

    const runner = createDdnsSyncRunner(config, {
      fetch,
      dnsResolver,
      logger,
      heartbeatFilePath,
    });

    const startupOutcomes = await runner.syncOnce();
    assert.deepEqual(startupOutcomes, [
      {
        status: 'updated',
        target: {type: 'A', wireName: '', displayName: 'example.com'},
        address: '203.0.113.10',
        ttl: 180,
      },
      {
        status: 'created',
        target: {type: 'AAAA', wireName: '', displayName: 'example.com'},
        address: '2001:db8::1',
        ttl: 180,
      },
    ]);
    assert.deepEqual(queries, []);

    const vultrCountAfterStartup = requests.filter(isVultrRequest).length;
    assert.equal(vultrCountAfterStartup, 3);
    assert.equal(logs.infos.length, 2);

    const steadyOutcomes = await runner.syncOnce();
    assert.deepEqual(steadyOutcomes, [
      {
        status: 'unchanged',
        target: {type: 'A', wireName: '', displayName: 'example.com'},
        address: '203.0.113.10',
        ttl: 180,
      },
      {
        status: 'unchanged',
        target: {type: 'AAAA', wireName: '', displayName: 'example.com'},
        address: '2001:db8::1',
        ttl: 180,
      },
    ]);
    assert.deepEqual(queries, [
      {type: 'A', hostname: 'example.com'},
      {type: 'AAAA', hostname: 'example.com'},
    ]);
    assert.equal(
      requests.filter(isVultrRequest).length,
      vultrCountAfterStartup,
    );
    assert.equal(logs.infos.length, 2);
    assert.equal(logs.errors.length, 0);
  });

  it('falls through to Vultr on steady-state DNS mismatch, ENOTFOUND, ENODATA, lookup error, empty answer, and multiple DNS records', async (t) => {
    const cases: ReadonlyArray<{
      readonly label: string;
      readonly steadyObservedIp: string;
      readonly vultrRecordIp: string;
      readonly resolve4: (hostname: string) => Promise<readonly string[]>;
    }> = [
      {
        label: 'DNS IP mismatch',
        steadyObservedIp: '203.0.113.20',
        vultrRecordIp: '203.0.113.10',
        resolve4: async () => ['203.0.113.10'],
      },
      {
        label: 'DNS ENOTFOUND',
        steadyObservedIp: '203.0.113.20',
        vultrRecordIp: '203.0.113.10',
        resolve4: async (hostname) => {
          throw createDnsError('ENOTFOUND', hostname);
        },
      },
      {
        label: 'DNS ENODATA',
        steadyObservedIp: '203.0.113.20',
        vultrRecordIp: '203.0.113.10',
        resolve4: async (hostname) => {
          throw createDnsError('ENODATA', hostname);
        },
      },
      {
        label: 'DNS ESERVFAIL lookup error',
        steadyObservedIp: '203.0.113.20',
        vultrRecordIp: '203.0.113.10',
        resolve4: async (hostname) => {
          throw createDnsError('ESERVFAIL', hostname);
        },
      },
      {
        label: 'empty DNS answer',
        steadyObservedIp: '203.0.113.20',
        vultrRecordIp: '203.0.113.10',
        resolve4: async () => [],
      },
      {
        label: 'multiple DNS answers even when first matches observed IP',
        steadyObservedIp: '203.0.113.10',
        vultrRecordIp: '203.0.113.99',
        resolve4: async () => ['203.0.113.10', '203.0.113.99'],
      },
      {
        label: 'invalid DNS record string',
        steadyObservedIp: '203.0.113.20',
        vultrRecordIp: '203.0.113.10',
        resolve4: async () => ['2001:db8::1'],
      },
    ];

    for (const testCase of cases) {
      const {config, heartbeatFilePath} = await loadTestConfig(t);
      const {logger, logs} = createRecordingLogger();
      const {dnsResolver, queries} = createFakeDnsResolver({
        resolve4: testCase.resolve4,
      });

      let observedIp = '203.0.113.10';
      let currentVultrIp = '203.0.113.10';
      const {fetch, requests} = createFakeFetch((request) => {
        if (request.url === 'https://api.ipify.org') {
          return new Response(observedIp, {status: 200});
        }
        if (
          request.url ===
            'https://api.vultr.com/v2/domains/example.com/records?per_page=500' &&
          request.method === 'GET'
        ) {
          return vultrPageResponse([
            {
              id: 'rec-1',
              type: 'A',
              name: 'home',
              data: currentVultrIp,
              ttl: 300,
            },
          ]);
        }
        if (
          request.url ===
            'https://api.vultr.com/v2/domains/example.com/records/rec-1' &&
          request.method === 'PATCH'
        ) {
          return new Response(null, {status: 204});
        }
        throw new Error(
          `[${testCase.label}] Unexpected request: ${request.method} ${request.url}`,
        );
      });

      const runner = createDdnsSyncRunner(config, {
        fetch,
        dnsResolver,
        logger,
        heartbeatFilePath,
      });

      const startupOutcomes = await runner.syncOnce();
      assert.equal(startupOutcomes[0]?.status, 'unchanged', testCase.label);
      assert.equal(queries.length, 0, testCase.label);

      observedIp = testCase.steadyObservedIp;
      currentVultrIp = testCase.vultrRecordIp;
      const steadyOutcomes = await runner.syncOnce();

      assert.deepEqual(
        steadyOutcomes,
        [
          {
            status: 'updated',
            target: {
              type: 'A',
              wireName: 'home',
              displayName: 'home.example.com',
            },
            address: testCase.steadyObservedIp,
            ttl: 300,
          },
        ],
        testCase.label,
      );
      assert.deepEqual(
        queries,
        [{type: 'A', hostname: 'home.example.com'}],
        testCase.label,
      );
      assert.equal(
        requests.filter((request) => request.method === 'PATCH').length,
        1,
        testCase.label,
      );
      assert.equal(logs.infos.length, 1, testCase.label);
      assert.equal(logs.errors.length, 0, testCase.label);
    }
  });

  it('shares a single paginated Vultr zone listing across same-name and @ apex dual-stack targets on a steady-state tick', async (t) => {
    const scenarios: ReadonlyArray<{
      readonly label: string;
      readonly subdomain: string;
      readonly wireName: string;
      readonly displayName: string;
    }> = [
      {
        label: 'same-name subdomain',
        subdomain: 'home',
        wireName: 'home',
        displayName: 'home.example.com',
      },
      {
        label: '@ apex',
        subdomain: '@',
        wireName: '',
        displayName: 'example.com',
      },
    ];

    for (const scenario of scenarios) {
      const {config, heartbeatFilePath} = await loadTestConfig(t, {
        IPV4_SUBDOMAIN: scenario.subdomain,
        IPV6_SUBDOMAIN: scenario.subdomain,
      });
      const {logger, logs} = createRecordingLogger();
      const {dnsResolver, queries} = createFakeDnsResolver({
        resolve4: async () => ['203.0.113.10'],
        resolve6: async (hostname) => {
          throw createDnsError('ENODATA', hostname);
        },
      });

      let ipv4 = '203.0.113.10';
      let ipv6 = '2001:db8::1';
      const {fetch, requests} = createFakeFetch((request) => {
        if (request.url === 'https://api.ipify.org') {
          return new Response(ipv4, {status: 200});
        }
        if (request.url === 'https://api6.ipify.org') {
          return new Response(ipv6, {status: 200});
        }
        if (
          request.url ===
            'https://api.vultr.com/v2/domains/example.com/records?per_page=500' &&
          request.method === 'GET'
        ) {
          return vultrPageResponse(
            [
              {
                id: 'rec-a',
                type: 'A',
                name: scenario.wireName,
                data: '203.0.113.10',
                ttl: 300,
              },
            ],
            {next: 'cursor-page-2', total: 2},
          );
        }
        if (
          request.url ===
            'https://api.vultr.com/v2/domains/example.com/records?per_page=500&cursor=cursor-page-2' &&
          request.method === 'GET'
        ) {
          return vultrPageResponse(
            [
              {
                id: 'rec-aaaa',
                type: 'AAAA',
                name: scenario.wireName,
                data: '2001:db8::1',
                ttl: 300,
              },
            ],
            {next: '', prev: 'cursor-page-1', total: 2},
          );
        }
        if (
          (request.url ===
            'https://api.vultr.com/v2/domains/example.com/records/rec-a' ||
            request.url ===
              'https://api.vultr.com/v2/domains/example.com/records/rec-aaaa') &&
          request.method === 'PATCH'
        ) {
          return new Response(null, {status: 204});
        }
        throw new Error(
          `[${scenario.label}] Unexpected request: ${request.method} ${request.url}`,
        );
      });

      const runner = createDdnsSyncRunner(config, {
        fetch,
        dnsResolver,
        logger,
        heartbeatFilePath,
      });

      const startupOutcomes = await runner.syncOnce();
      assert.deepEqual(
        startupOutcomes.map((outcome) => outcome.status),
        ['unchanged', 'unchanged'],
        scenario.label,
      );
      const listRequestsBeforeSteady = requests.filter(
        (request) => request.method === 'GET' && isVultrRequest(request),
      ).length;
      assert.equal(listRequestsBeforeSteady, 2, scenario.label);

      ipv4 = '203.0.113.20';
      ipv6 = '2001:db8::2';
      const steadyOutcomes = await runner.syncOnce();

      assert.deepEqual(
        steadyOutcomes,
        [
          {
            status: 'updated',
            target: {
              type: 'A',
              wireName: scenario.wireName,
              displayName: scenario.displayName,
            },
            address: '203.0.113.20',
            ttl: 300,
          },
          {
            status: 'updated',
            target: {
              type: 'AAAA',
              wireName: scenario.wireName,
              displayName: scenario.displayName,
            },
            address: '2001:db8::2',
            ttl: 300,
          },
        ],
        scenario.label,
      );
      assert.deepEqual(
        queries,
        [
          {type: 'A', hostname: scenario.displayName},
          {type: 'AAAA', hostname: scenario.displayName},
        ],
        scenario.label,
      );

      const steadyListRequests = requests
        .filter(
          (request) => request.method === 'GET' && isVultrRequest(request),
        )
        .slice(listRequestsBeforeSteady);
      assert.deepEqual(
        steadyListRequests.map((request) => request.url),
        [
          'https://api.vultr.com/v2/domains/example.com/records?per_page=500',
          'https://api.vultr.com/v2/domains/example.com/records?per_page=500&cursor=cursor-page-2',
        ],
        scenario.label,
      );
      assert.equal(logs.infos.length, 2, scenario.label);
      assert.equal(logs.errors.length, 0, scenario.label);
    }
  });

  it('keeps DNS-matched family unchanged when the other family fails Vultr zone listing', async (t) => {
    const {config, heartbeatFilePath} = await loadTestConfig(t, {
      IPV4_SUBDOMAIN: 'home',
      IPV6_SUBDOMAIN: 'home',
    });
    const {logger, logs} = createRecordingLogger();
    const {dnsResolver} = createFakeDnsResolver({
      resolve4: async () => ['203.0.113.10'],
      resolve6: async () => ['2001:db8::1'],
    });

    let failVultr = false;
    let ipv6 = '2001:db8::1';
    const {fetch} = createFakeFetch((request) => {
      if (request.url === 'https://api.ipify.org') {
        return new Response('203.0.113.10', {status: 200});
      }
      if (request.url === 'https://api6.ipify.org') {
        return new Response(ipv6, {status: 200});
      }
      if (isVultrRequest(request)) {
        if (failVultr) {
          return new Response('upstream failure', {status: 503});
        }
        return vultrPageResponse([
          {
            id: 'rec-a',
            type: 'A',
            name: 'home',
            data: '203.0.113.10',
            ttl: 300,
          },
          {
            id: 'rec-aaaa',
            type: 'AAAA',
            name: 'home',
            data: '2001:db8::1',
            ttl: 300,
          },
        ]);
      }
      throw new Error(`Unexpected request: ${request.method} ${request.url}`);
    });

    const runner = createDdnsSyncRunner(config, {
      fetch,
      dnsResolver,
      logger,
      heartbeatFilePath,
    });
    await runner.syncOnce();

    failVultr = true;
    ipv6 = '2001:db8::2';
    const steadyOutcomes = await runner.syncOnce();

    assert.equal(steadyOutcomes[0]?.status, 'unchanged');
    assert.equal(steadyOutcomes[1]?.status, 'failed');
    assert.equal(logs.infos.length, 0);
    assert.equal(logs.errors.length, 1);
  });

  it('isolates Observed IP discovery failures between IPv4 and IPv6 in both directions', async (t) => {
    const directions: ReadonlyArray<{
      readonly label: string;
      readonly failingFamily: 'A' | 'AAAA';
    }> = [
      {label: 'IPv6 outage does not block IPv4', failingFamily: 'AAAA'},
      {label: 'IPv4 outage does not block IPv6', failingFamily: 'A'},
    ];

    for (const direction of directions) {
      const {config, heartbeatFilePath} = await loadTestConfig(t, {
        IPV4_SUBDOMAIN: 'home',
        IPV6_SUBDOMAIN: 'home',
      });
      const {logger, logs} = createRecordingLogger();
      const {dnsResolver} = createFakeDnsResolver({
        resolve4: async () => ['203.0.113.10'],
        resolve6: async () => ['2001:db8::1'],
      });

      let outageActive = false;
      let ipv4 = '203.0.113.10';
      let ipv6 = '2001:db8::1';
      const {fetch} = createFakeFetch((request) => {
        if (IPV4_PROVIDER_URLS.includes(request.url)) {
          if (outageActive && direction.failingFamily === 'A') {
            throw new TypeError('fetch failed');
          }
          return new Response(ipv4, {status: 200});
        }
        if (IPV6_PROVIDER_URLS.includes(request.url)) {
          if (outageActive && direction.failingFamily === 'AAAA') {
            throw new TypeError('fetch failed');
          }
          return new Response(ipv6, {status: 200});
        }
        if (
          request.url ===
            'https://api.vultr.com/v2/domains/example.com/records?per_page=500' &&
          request.method === 'GET'
        ) {
          return vultrPageResponse([
            {
              id: 'rec-a',
              type: 'A',
              name: 'home',
              data: '203.0.113.10',
              ttl: 300,
            },
            {
              id: 'rec-aaaa',
              type: 'AAAA',
              name: 'home',
              data: '2001:db8::1',
              ttl: 300,
            },
          ]);
        }
        if (
          (request.url ===
            'https://api.vultr.com/v2/domains/example.com/records/rec-a' ||
            request.url ===
              'https://api.vultr.com/v2/domains/example.com/records/rec-aaaa') &&
          request.method === 'PATCH'
        ) {
          return new Response(null, {status: 204});
        }
        throw new Error(
          `[${direction.label}] Unexpected request: ${request.method} ${request.url}`,
        );
      });

      const runner = createDdnsSyncRunner(config, {
        fetch,
        dnsResolver,
        logger,
        heartbeatFilePath,
      });
      await runner.syncOnce();

      outageActive = true;
      ipv4 = '203.0.113.20';
      ipv6 = '2001:db8::2';
      const outcomes = await runner.syncOnce();

      if (direction.failingFamily === 'AAAA') {
        assert.equal(outcomes[0]?.status, 'updated', direction.label);
        assert.equal(outcomes[1]?.status, 'failed', direction.label);
      } else {
        assert.equal(outcomes[0]?.status, 'failed', direction.label);
        assert.equal(outcomes[1]?.status, 'updated', direction.label);
      }
      assert.equal(logs.infos.length, 1, direction.label);
      assert.equal(logs.errors.length, 1, direction.label);
    }
  });

  it('isolates per-family Vultr reconciliation failures in both directions during a shared tick', async (t) => {
    const directions: ReadonlyArray<{
      readonly label: string;
      readonly failingRecordId: 'rec-a' | 'rec-aaaa';
    }> = [
      {
        label: 'IPv6 Vultr PATCH failure does not block IPv4 update',
        failingRecordId: 'rec-aaaa',
      },
      {
        label: 'IPv4 Vultr PATCH failure does not block IPv6 update',
        failingRecordId: 'rec-a',
      },
    ];

    for (const direction of directions) {
      const {config, heartbeatFilePath} = await loadTestConfig(t, {
        IPV4_SUBDOMAIN: 'home',
        IPV6_SUBDOMAIN: 'home',
      });
      const {logger, logs} = createRecordingLogger();
      const {fetch, requests} = createFakeFetch((request) => {
        if (request.url === 'https://api.ipify.org') {
          return new Response('203.0.113.20', {status: 200});
        }
        if (request.url === 'https://api6.ipify.org') {
          return new Response('2001:db8::2', {status: 200});
        }
        if (
          request.url ===
            'https://api.vultr.com/v2/domains/example.com/records?per_page=500' &&
          request.method === 'GET'
        ) {
          return vultrPageResponse([
            {
              id: 'rec-a',
              type: 'A',
              name: 'home',
              data: '203.0.113.10',
              ttl: 300,
            },
            {
              id: 'rec-aaaa',
              type: 'AAAA',
              name: 'home',
              data: '2001:db8::1',
              ttl: 300,
            },
          ]);
        }
        if (
          request.url ===
            `https://api.vultr.com/v2/domains/example.com/records/${direction.failingRecordId}` &&
          request.method === 'PATCH'
        ) {
          return new Response('internal error', {status: 500});
        }
        if (
          (request.url ===
            'https://api.vultr.com/v2/domains/example.com/records/rec-a' ||
            request.url ===
              'https://api.vultr.com/v2/domains/example.com/records/rec-aaaa') &&
          request.method === 'PATCH'
        ) {
          return new Response(null, {status: 204});
        }
        throw new Error(
          `[${direction.label}] Unexpected request: ${request.method} ${request.url}`,
        );
      });

      const outcomes = await createDdnsSyncRunner(config, {
        fetch,
        logger,
        heartbeatFilePath,
      }).syncOnce();

      assert.equal(
        requests.filter(
          (request) => request.method === 'GET' && isVultrRequest(request),
        ).length,
        1,
        direction.label,
      );
      if (direction.failingRecordId === 'rec-aaaa') {
        assert.equal(outcomes[0]?.status, 'updated', direction.label);
        assert.equal(outcomes[1]?.status, 'failed', direction.label);
      } else {
        assert.equal(outcomes[0]?.status, 'failed', direction.label);
        assert.equal(outcomes[1]?.status, 'updated', direction.label);
      }
      assert.equal(logs.infos.length, 1, direction.label);
      assert.equal(logs.errors.length, 1, direction.label);
    }
  });

  it('retries direct Vultr startup reconciliation for a family that failed on startup while already-reconciled families use DNS gating', async (t) => {
    const {config, heartbeatFilePath} = await loadTestConfig(t, {
      IPV4_SUBDOMAIN: 'home',
      IPV6_SUBDOMAIN: 'home',
      DNS_TTL: '180',
    });
    const {logger} = createRecordingLogger();
    const {dnsResolver, queries} = createFakeDnsResolver({
      resolve4: async () => ['203.0.113.10'],
      resolve6: async () => ['2001:db8::1'],
    });

    let ipv6Unavailable = true;
    let aTtl = 600;
    let aaaaTtl = 600;
    const {fetch, requests} = createFakeFetch((request) => {
      if (request.url === 'https://api.ipify.org') {
        return new Response('203.0.113.10', {status: 200});
      }
      if (IPV6_PROVIDER_URLS.includes(request.url)) {
        if (ipv6Unavailable) {
          throw new TypeError('fetch failed');
        }
        return new Response('2001:db8::1', {status: 200});
      }
      if (
        request.url ===
          'https://api.vultr.com/v2/domains/example.com/records?per_page=500' &&
        request.method === 'GET'
      ) {
        return vultrPageResponse([
          {
            id: 'rec-a',
            type: 'A',
            name: 'home',
            data: '203.0.113.10',
            ttl: aTtl,
          },
          {
            id: 'rec-aaaa',
            type: 'AAAA',
            name: 'home',
            data: '2001:db8::1',
            ttl: aaaaTtl,
          },
        ]);
      }
      if (
        request.url ===
          'https://api.vultr.com/v2/domains/example.com/records/rec-a' &&
        request.method === 'PATCH'
      ) {
        aTtl = 180;
        return new Response(null, {status: 204});
      }
      if (
        request.url ===
          'https://api.vultr.com/v2/domains/example.com/records/rec-aaaa' &&
        request.method === 'PATCH'
      ) {
        aaaaTtl = 180;
        return new Response(null, {status: 204});
      }
      throw new Error(`Unexpected request: ${request.method} ${request.url}`);
    });

    const runner = createDdnsSyncRunner(config, {
      fetch,
      dnsResolver,
      logger,
      heartbeatFilePath,
    });

    const tick1 = await runner.syncOnce();
    assert.equal(tick1[0]?.status, 'updated');
    assert.equal(tick1[1]?.status, 'failed');
    assert.deepEqual(queries, []);

    ipv6Unavailable = false;
    const tick2 = await runner.syncOnce();
    assert.equal(tick2[0]?.status, 'unchanged');
    assert.equal(tick2[1]?.status, 'updated');
    assert.deepEqual(queries, [{type: 'A', hostname: 'home.example.com'}]);

    const vultrCountAfterTick2 = requests.filter(isVultrRequest).length;

    const tick3 = await runner.syncOnce();
    assert.equal(tick3[0]?.status, 'unchanged');
    assert.equal(tick3[1]?.status, 'unchanged');
    assert.deepEqual(queries, [
      {type: 'A', hostname: 'home.example.com'},
      {type: 'A', hostname: 'home.example.com'},
      {type: 'AAAA', hostname: 'home.example.com'},
    ]);
    assert.equal(requests.filter(isVultrRequest).length, vultrCountAfterTick2);
  });

  it('aborts an in-flight steady-state DNS lookup when caller AbortSignal fires', async (t) => {
    const {config, heartbeatFilePath} = await loadTestConfig(t);
    const {logger, logs} = createRecordingLogger();
    const lookupStarted = Promise.withResolvers<void>();
    const pendingLookup = Promise.withResolvers<readonly string[]>();
    t.after(() => {
      lookupStarted.resolve();
      pendingLookup.resolve([]);
    });

    const controller = new AbortController();
    const stopReason = new Error('SIGTERM during DNS check');
    const {dnsResolver} = createFakeDnsResolver({
      resolve4: () => {
        lookupStarted.resolve();
        return pendingLookup.promise;
      },
    });
    const {fetch, requests} = createFakeFetch((request) => {
      if (request.url === 'https://api.ipify.org') {
        return new Response('203.0.113.10', {status: 200});
      }
      if (
        request.url ===
          'https://api.vultr.com/v2/domains/example.com/records?per_page=500' &&
        request.method === 'GET'
      ) {
        return vultrPageResponse([
          {
            id: 'rec-1',
            type: 'A',
            name: 'home',
            data: '203.0.113.10',
            ttl: 300,
          },
        ]);
      }
      throw new Error(`Unexpected request: ${request.method} ${request.url}`);
    });

    const runner = createDdnsSyncRunner(config, {
      fetch,
      dnsResolver,
      logger,
      heartbeatFilePath,
    });
    await runner.syncOnce();
    const vultrCountAfterStartup = requests.filter(isVultrRequest).length;

    const steadySync = runner.syncOnce({signal: controller.signal});
    await lookupStarted.promise;
    controller.abort(stopReason);

    await assert.rejects(
      () => steadySync,
      (error: unknown) => error === stopReason,
    );
    pendingLookup.reject(createDnsError('ETIMEOUT', 'home.example.com'));
    await Promise.resolve();

    assert.equal(
      requests.filter(isVultrRequest).length,
      vultrCountAfterStartup,
    );
    assert.equal(logs.errors.length, 0);
  });

  it('atomically records per-target heartbeat timestamps on startup and steady-state DNS-matched ticks without advancing failed targets', async (t) => {
    const {config, heartbeatFilePath} = await loadTestConfig(t, {
      IPV4_SUBDOMAIN: 'ipv4',
      IPV6_SUBDOMAIN: 'ipv6',
      DDNS_INTERVAL: '60',
    });
    const {logger} = createRecordingLogger();
    const {dnsResolver} = createFakeDnsResolver({
      resolve4: async () => ['203.0.113.10'],
      resolve6: async () => ['2001:db8::1'],
    });

    let nowMs = 1_700_000_000_000;
    let ipv6Down = false;
    const {fetch} = createFakeFetch((request) => {
      if (request.url === 'https://api.ipify.org') {
        return new Response('203.0.113.10', {status: 200});
      }
      if (IPV6_PROVIDER_URLS.includes(request.url)) {
        if (ipv6Down) {
          throw new TypeError('fetch failed');
        }
        return new Response('2001:db8::1', {status: 200});
      }
      if (
        request.url ===
          'https://api.vultr.com/v2/domains/example.com/records?per_page=500' &&
        request.method === 'GET'
      ) {
        return vultrPageResponse([
          {
            id: 'rec-a',
            type: 'A',
            name: 'ipv4',
            data: '203.0.113.10',
            ttl: 300,
          },
          {
            id: 'rec-aaaa',
            type: 'AAAA',
            name: 'ipv6',
            data: '2001:db8::1',
            ttl: 300,
          },
        ]);
      }
      throw new Error(`Unexpected request: ${request.method} ${request.url}`);
    });

    const runner = createDdnsSyncRunner(config, {
      fetch,
      dnsResolver,
      logger,
      heartbeatFilePath,
      now: () => nowMs,
    });

    // Startup sync succeeds for both families -> healthy and no temp files left behind.
    await runner.syncOnce();
    assert.deepEqual((await readdir(dirname(heartbeatFilePath))).sort(), [
      'heartbeat.json',
      'vultr-api-key',
    ]);
    assert.deepEqual(
      await evaluateHeartbeat({
        targets: config.targets,
        syncIntervalSeconds: config.syncIntervalSeconds,
        filePath: heartbeatFilePath,
        now: () => nowMs,
      }),
      {healthy: true},
    );

    // Steady-state DNS-matched tick refreshes both targets without calling Vultr.
    nowMs += 60_000;
    await runner.syncOnce();
    assert.deepEqual(
      await evaluateHeartbeat({
        targets: config.targets,
        syncIntervalSeconds: config.syncIntervalSeconds,
        filePath: heartbeatFilePath,
        now: () => nowMs + 180_000,
      }),
      {healthy: true},
    );

    // IPv6 outage begins; IPv4 keeps refreshing while IPv6 timestamp stays pinned at t=60_000.
    ipv6Down = true;
    nowMs += 180_001;
    const partialOutcomes = await runner.syncOnce();
    assert.equal(partialOutcomes[0]?.status, 'unchanged');
    assert.equal(partialOutcomes[1]?.status, 'failed');

    const degradedStatus = await evaluateHeartbeat({
      targets: config.targets,
      syncIntervalSeconds: config.syncIntervalSeconds,
      filePath: heartbeatFilePath,
      now: () => nowMs,
    });
    assert.equal(degradedStatus.healthy, false);
    assert.match(degradedStatus.reason, /ipv6\.example\.com/);
    assert.match(degradedStatus.reason, /stale/i);
  });

  it('aborts in-flight IP-discovery and Vultr HTTP requests when startUpdateLoop stops, without logging errors or writing heartbeats', async (t) => {
    const scenarios: ReadonlyArray<{
      readonly label: string;
      readonly stallOn: 'ip-discovery' | 'vultr-list';
    }> = [
      {label: 'in-flight IP discovery', stallOn: 'ip-discovery'},
      {label: 'in-flight Vultr zone listing', stallOn: 'vultr-list'},
    ];

    for (const scenario of scenarios) {
      t.mock.timers.enable({apis: ['setTimeout']});
      const dir = await mkdtemp(join(tmpdir(), 'vultr-ddns-sync-abort-'));
      t.after(async () => {
        await rm(dir, {recursive: true, force: true});
      });
      const heartbeatFilePath = join(dir, 'heartbeat.json');
      const {config} = await loadTestConfig(t);
      const {logger, logs} = createRecordingLogger();
      const loopErrors: unknown[] = [];
      const requestStarted = Promise.withResolvers<void>();
      const requestAborted = Promise.withResolvers<void>();
      const taskSettled = Promise.withResolvers<void>();
      t.after(() => {
        requestStarted.resolve();
        requestAborted.resolve();
        taskSettled.resolve();
      });

      const {fetch, requests} = createFakeFetch((request) => {
        const shouldStall =
          (scenario.stallOn === 'ip-discovery' &&
            request.url === 'https://api.ipify.org') ||
          (scenario.stallOn === 'vultr-list' && isVultrRequest(request));

        if (!shouldStall) {
          return new Response('203.0.113.10', {status: 200});
        }

        requestStarted.resolve();
        return new Promise<Response>((_resolve, reject) => {
          const signal = request.signal;
          assert.ok(signal, 'Expected composed AbortSignal on fetch');
          const onAbort = () => {
            requestAborted.resolve();
            reject(signal.reason);
          };
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener('abort', onAbort, {once: true});
        });
      });

      const runner = createDdnsSyncRunner(config, {
        fetch,
        logger,
        heartbeatFilePath,
        now: () => 1_700_000_000_000,
      });

      const loop = startUpdateLoop(
        async (signal) => {
          try {
            await runner.syncOnce({signal});
          } finally {
            taskSettled.resolve();
          }
        },
        60_000,
        (error) => {
          loopErrors.push(error);
        },
      );
      t.after(() => loop.stop());

      await requestStarted.promise;
      loop.stop();
      await requestAborted.promise;
      await taskSettled.promise;

      const requestCountAfterStop = requests.length;
      t.mock.timers.tick(300_000);
      await Promise.resolve();
      await Promise.resolve();

      assert.equal(requests.length, requestCountAfterStop, scenario.label);
      assert.deepEqual(loopErrors, [], scenario.label);
      assert.deepEqual(logs.errors, [], scenario.label);
      assert.deepEqual(await readdir(dir), [], scenario.label);
      t.mock.timers.reset();
    }
  });

  it('logs heartbeat write failures without discarding completed DNS sync outcomes or blocking the sibling family', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'vultr-ddns-sync-hberr-'));
    t.after(async () => {
      await rm(dir, {recursive: true, force: true});
    });
    const unwritableHeartbeatPath = join(dir, 'missing-dir', 'heartbeat.json');
    const {config} = await loadTestConfig(t, {
      IPV4_SUBDOMAIN: 'ipv4',
      IPV6_SUBDOMAIN: 'ipv6',
    });
    const {logger, logs} = createRecordingLogger();
    const {fetch} = createFakeFetch((request) => {
      if (request.url === 'https://api.ipify.org') {
        return new Response('203.0.113.10', {status: 200});
      }
      if (request.url === 'https://api6.ipify.org') {
        return new Response('2001:db8::1', {status: 200});
      }
      if (isVultrRequest(request) && request.method === 'GET') {
        return vultrPageResponse([
          {
            id: 'rec-a',
            type: 'A',
            name: 'ipv4',
            data: '203.0.113.10',
            ttl: 300,
          },
          {
            id: 'rec-aaaa',
            type: 'AAAA',
            name: 'ipv6',
            data: '2001:db8::1',
            ttl: 300,
          },
        ]);
      }
      throw new Error(`Unexpected request: ${request.method} ${request.url}`);
    });

    const outcomes = await createDdnsSyncRunner(config, {
      fetch,
      logger,
      heartbeatFilePath: unwritableHeartbeatPath,
      now: () => 1_700_000_000_000,
    }).syncOnce();

    assert.equal(outcomes[0]?.status, 'unchanged');
    assert.equal(outcomes[1]?.status, 'unchanged');
    assert.equal(logs.errors.length, 2);
    assert.match(logs.errors[0]?.message ?? '', /heartbeat/i);
  });
});
