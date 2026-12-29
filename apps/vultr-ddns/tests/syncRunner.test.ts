import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {describe, it} from 'node:test';

import {type DdnsConfig, loadConfig} from '../src/config.ts';
import {
  createDdnsSyncRunner,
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
): Promise<DdnsConfig> {
  const dir = await mkdtemp(join(tmpdir(), 'vultr-ddns-sync-'));
  t.after(async () => {
    await rm(dir, {recursive: true, force: true});
  });
  const apiKeyFile = join(dir, 'vultr-api-key');
  await writeFile(apiKeyFile, apiKeyContents, 'utf-8');

  return loadConfig({
    DOMAIN: 'example.com',
    IPV4_SUBDOMAIN: 'home',
    VULTR_API_KEY_FILE: apiKeyFile,
    DDNS_INTERVAL: '60',
    DNS_TTL: '300',
    ...overrides,
  });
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
    const config = await loadTestConfig(t);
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

    const runner = createDdnsSyncRunner(config, {fetch, logger});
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
    const config = await loadTestConfig(t);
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

    const runner = createDdnsSyncRunner(config, {fetch, logger});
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
    const config = await loadTestConfig(t);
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

    const runner = createDdnsSyncRunner(config, {fetch, logger});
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
    const config = await loadTestConfig(t, {DNS_TTL: '180'});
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

    const runner = createDdnsSyncRunner(config, {fetch, logger});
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
    const config = await loadTestConfig(t, {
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

    const runner = createDdnsSyncRunner(config, {fetch, logger});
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
    const config = await loadTestConfig(t, {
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

    const runner = createDdnsSyncRunner(config, {fetch, logger});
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
      readonly ipUrl: string;
      readonly body: string;
    }> = [
      {
        label: 'IPv4 CIDR',
        env: {IPV4_SUBDOMAIN: 'home', IPV6_SUBDOMAIN: ''},
        ipUrl: 'https://api.ipify.org',
        body: '203.0.113.10/24',
      },
      {
        label: 'IPv6 returned for IPv4',
        env: {IPV4_SUBDOMAIN: 'home', IPV6_SUBDOMAIN: ''},
        ipUrl: 'https://api.ipify.org',
        body: '2001:db8::1',
      },
      {
        label: 'IPv6 CIDR',
        env: {IPV4_SUBDOMAIN: '', IPV6_SUBDOMAIN: 'home'},
        ipUrl: 'https://api6.ipify.org',
        body: '2001:db8::1/64',
      },
      {
        label: 'IPv6 zone index',
        env: {IPV4_SUBDOMAIN: '', IPV6_SUBDOMAIN: 'home'},
        ipUrl: 'https://api6.ipify.org',
        body: 'fe80::1%eth0',
      },
      {
        label: 'IPv4 returned for IPv6',
        env: {IPV4_SUBDOMAIN: '', IPV6_SUBDOMAIN: 'home'},
        ipUrl: 'https://api6.ipify.org',
        body: '203.0.113.10',
      },
      {
        label: 'non-IP text',
        env: {IPV4_SUBDOMAIN: 'home', IPV6_SUBDOMAIN: ''},
        ipUrl: 'https://api.ipify.org',
        body: '<html>error</html>',
      },
    ];

    for (const testCase of cases) {
      const config = await loadTestConfig(t, testCase.env);
      const {logger, logs} = createRecordingLogger();
      const {fetch, requests} = createFakeFetch((request) => {
        if (request.url === testCase.ipUrl && request.method === 'GET') {
          return new Response(testCase.body, {status: 200});
        }
        throw new Error(
          `[${testCase.label}] Vultr should not be called on invalid observed IP: ${request.method} ${request.url}`,
        );
      });

      const runner = createDdnsSyncRunner(config, {fetch, logger});
      const outcomes = await runner.syncOnce();

      assert.equal(outcomes.length, 1, testCase.label);
      assert.equal(outcomes[0]?.status, 'failed', testCase.label);
      assert.equal(requests.length, 1, testCase.label);
      assert.equal(logs.infos.length, 0, testCase.label);
      assert.equal(logs.errors.length, 1, testCase.label);
    }
  });

  it('updates IPv6 record via PATCH when canonical IPv6 address genuinely differs', async (t) => {
    const config = await loadTestConfig(t, {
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

    const runner = createDdnsSyncRunner(config, {fetch, logger});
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
    const config = await loadTestConfig(t);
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

    const runner = createDdnsSyncRunner(config, {fetch, logger});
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
    const config = await loadTestConfig(t);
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

    const runner = createDdnsSyncRunner(config, {fetch, logger});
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
    const config = await loadTestConfig(t);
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

    const runner = createDdnsSyncRunner(config, {fetch, logger});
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

    const config = await loadTestConfig(t, {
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

    const runner = createDdnsSyncRunner(config, {fetch, logger});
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
    const config = await loadTestConfig(t, {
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
    const config = await loadTestConfig(t, {}, `${secretKey}\n`);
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
    const config = await loadTestConfig(t);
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
    }).syncOnce();

    assert.equal(outcomes[0]?.status, 'failed');
    for (const tracker of trackers) {
      assert.equal(tracker.settled, true, tracker.label);
    }
  });

  it('enforces redirect: error and surfaces redirect rejection as a target failure', async (t) => {
    const config = await loadTestConfig(t);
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
    }).syncOnce();

    const outcome = outcomes[0];
    assert.ok(outcome && outcome.status === 'failed');
    assert.ok(outcome.error instanceof TypeError);
    assert.match(outcome.error.message, /redirect/i);
    assert.equal(logs.errors.length, 1);
  });

  it('aborts immediately without making HTTP requests when caller signal is already aborted', async (t) => {
    const config = await loadTestConfig(t);
    const {logger, logs} = createRecordingLogger();
    const {fetch, requests} = createFakeFetch(() => {
      throw new Error('fetch must not be invoked when already aborted');
    });
    const controller = new AbortController();
    const stopReason = new Error('daemon shutting down');
    controller.abort(stopReason);

    const runner = createDdnsSyncRunner(config, {fetch, logger});
    await assert.rejects(
      () => runner.syncOnce({signal: controller.signal}),
      (error: unknown) => error === stopReason,
    );
    assert.equal(requests.length, 0);
    assert.equal(logs.errors.length, 0);
  });

  it('propagates mid-flight caller AbortSignal cancellation to fetch and stops subsequent work', async (t) => {
    const config = await loadTestConfig(t, {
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

    const runner = createDdnsSyncRunner(config, {fetch, logger});
    await assert.rejects(
      () => runner.syncOnce({signal: controller.signal}),
      (error: unknown) => error === stopReason,
    );
    assert.equal(requests.length, 1);
    assert.equal(logs.errors.length, 0);
  });
});
