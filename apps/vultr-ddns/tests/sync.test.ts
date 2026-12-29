import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {describe, it} from 'node:test';

import {type DdnsConfig, loadConfig, syncOnce} from '../src/sync.ts';

function jsonPage(
  records: ReadonlyArray<{
    id: string;
    type: string;
    name: string;
    data: string;
    ttl: number;
  }>,
  next = '',
): Response {
  return Response.json({
    records,
    meta: {total: records.length, links: {next, prev: ''}},
  });
}

function makeConfig(overrides: Partial<DdnsConfig> = {}): DdnsConfig {
  return {
    zone: 'example.com',
    apiKey: 'secret-key',
    syncIntervalSeconds: 60,
    recordTtlSeconds: 300,
    targets: [{type: 'A', wireName: 'home', displayName: 'home.example.com'}],
    ...overrides,
  };
}

function makeLogger() {
  const infos: string[] = [];
  const errors: Array<{message: string; error: unknown}> = [];
  return {
    logger: {
      info: (message: string) => infos.push(message),
      error: (message: string, error?: unknown) =>
        errors.push({message, error}),
    },
    infos,
    errors,
  };
}

describe('loadConfig', () => {
  it('parses valid env vars, DNS_TTL fallback, and @ apex targets', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'vultr-ddns-'));
    t.after(() => rm(dir, {recursive: true, force: true}));
    const keyFile = join(dir, 'api-key');
    await writeFile(keyFile, '  my-key \n');

    const cfg = await loadConfig({
      DOMAIN: 'example.com',
      IPV4_SUBDOMAIN: '@',
      IPV6_SUBDOMAIN: 'ipv6.ddns',
      DDNS_INTERVAL: '60',
      VULTR_API_KEY_FILE: keyFile,
    });
    assert.equal(cfg.zone, 'example.com');
    assert.equal(cfg.apiKey, 'my-key');
    assert.equal(cfg.syncIntervalSeconds, 60);
    assert.equal(cfg.recordTtlSeconds, 60);
    assert.deepEqual(cfg.targets, [
      {type: 'A', wireName: '', displayName: 'example.com'},
      {
        type: 'AAAA',
        wireName: 'ipv6.ddns',
        displayName: 'ipv6.ddns.example.com',
      },
    ]);

    const withTtl = await loadConfig({
      DOMAIN: 'example.com',
      IPV4_SUBDOMAIN: 'home',
      DDNS_INTERVAL: '60',
      DNS_TTL: '300',
      VULTR_API_KEY_FILE: keyFile,
    });
    assert.equal(withTtl.recordTtlSeconds, 300);
  });

  it('rejects missing or invalid DOMAIN, DNS_TTL, targets, or API key file', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'vultr-ddns-'));
    t.after(() => rm(dir, {recursive: true, force: true}));
    const emptyKey = join(dir, 'empty');
    await writeFile(emptyKey, '  \n');

    await assert.rejects(
      () => loadConfig({IPV4_SUBDOMAIN: 'a', VULTR_API_KEY_FILE: emptyKey}),
      /DOMAIN/,
    );
    await assert.rejects(
      () =>
        loadConfig({
          DOMAIN: '..',
          IPV4_SUBDOMAIN: 'a',
          VULTR_API_KEY_FILE: emptyKey,
        }),
      /DOMAIN/,
    );
    await assert.rejects(
      () => loadConfig({DOMAIN: 'example.com', VULTR_API_KEY_FILE: emptyKey}),
      /IPV4_SUBDOMAIN/,
    );
    await assert.rejects(
      () =>
        loadConfig({
          DOMAIN: 'example.com',
          IPV4_SUBDOMAIN: 'a',
          DNS_TTL: '0',
          VULTR_API_KEY_FILE: emptyKey,
        }),
      /DNS_TTL/,
    );
    await assert.rejects(
      () =>
        loadConfig({
          DOMAIN: 'example.com',
          IPV4_SUBDOMAIN: 'a',
          VULTR_API_KEY_FILE: emptyKey,
        }),
      /empty/,
    );
  });
});

describe('syncOnce', () => {
  it('auto-creates a missing A record via POST with auth and redirect:error', async () => {
    const calls: Array<{url: string; init: RequestInit | undefined}> = [];
    const {logger, infos, errors} = makeLogger();
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const url = String(input);
      calls.push({url, init});
      if (url === 'https://api.ipify.org')
        return new Response('203.0.113.10\n');
      if (
        url ===
        'https://api.vultr.com/v2/domains/example.com/records?per_page=500'
      )
        return jsonPage([]);
      if (
        url === 'https://api.vultr.com/v2/domains/example.com/records' &&
        init?.method === 'POST'
      ) {
        return new Response('', {status: 201});
      }
      throw new Error(`Unexpected ${init?.method ?? 'GET'} ${url}`);
    };

    const res = await syncOnce(makeConfig(), {
      fetch,
      logger,
      skipDnsCheck: true,
    });
    assert.deepEqual(
      res.map((r) => r.status),
      ['created'],
    );
    const post = calls.find((c) => c.init?.method === 'POST');
    assert.ok(post);
    assert.equal(post.init?.redirect, 'error');
    assert.equal(
      new Headers(post.init?.headers).get('authorization'),
      'Bearer secret-key',
    );
    assert.deepEqual(JSON.parse(String(post.init?.body)), {
      type: 'A',
      name: 'home',
      data: '203.0.113.10',
      ttl: 300,
    });
    assert.equal(infos.length, 1);
    assert.equal(errors.length, 0);
  });

  it('skips PATCH and stays silent when canonical IPv6, TTL, and case-insensitive name match; updates when drifted', async () => {
    const methods: string[] = [];
    const {logger, infos, errors} = makeLogger();
    let observed = '2001:db8::1';
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const url = String(input);
      methods.push(init?.method ?? 'GET');
      if (url === 'https://api6.ipify.org') return new Response(observed);
      if (url.includes('/records?per_page=500')) {
        return jsonPage([
          {
            id: 'r6',
            type: 'aaaa',
            name: 'home',
            data: '2001:0DB8:0000:0000::1',
            ttl: 300,
          },
        ]);
      }
      if (url.endsWith('/records/r6') && init?.method === 'PATCH') {
        assert.deepEqual(JSON.parse(String(init.body)), {
          name: 'Home',
          data: '2001:db8::2',
          ttl: 300,
        });
        return new Response(null, {status: 204});
      }
      throw new Error(`Unexpected ${url}`);
    };

    const cfg = makeConfig({
      targets: [
        {type: 'AAAA', wireName: 'Home', displayName: 'Home.example.com'},
      ],
    });

    const noop = await syncOnce(cfg, {fetch, logger, skipDnsCheck: true});
    assert.deepEqual(
      noop.map((r) => r.status),
      ['unchanged'],
    );
    assert.equal(methods.includes('PATCH'), false);
    assert.deepEqual(infos, []);

    observed = '2001:db8::2';
    const updated = await syncOnce(cfg, {fetch, logger, skipDnsCheck: true});
    assert.deepEqual(
      updated.map((r) => r.status),
      ['updated'],
    );
    assert.equal(methods.includes('PATCH'), true);
    assert.equal(infos.length, 1);
    assert.equal(errors.length, 0);

    // TTL-only drift also triggers PATCH and percent-encodes record IDs.
    const ttlPatched = await syncOnce(
      makeConfig({
        recordTtlSeconds: 180,
        targets: [
          {type: 'AAAA', wireName: 'Home', displayName: 'Home.example.com'},
        ],
      }),
      {
        fetch: async (input, init) => {
          const url = String(input);
          if (url === 'https://api6.ipify.org')
            return new Response('2001:db8::1');
          if (
            url ===
            'https://api.vultr.com/v2/domains/example.com/records?per_page=500'
          ) {
            return jsonPage([
              {
                id: 'r6/a',
                type: 'AAAA',
                name: 'home',
                data: '2001:db8::1',
                ttl: 300,
              },
            ]);
          }
          assert.equal(
            url,
            'https://api.vultr.com/v2/domains/example.com/records/r6%2Fa',
          );
          assert.equal(init?.method, 'PATCH');
          assert.deepEqual(JSON.parse(String(init?.body)), {
            name: 'Home',
            data: '2001:db8::1',
            ttl: 180,
          });
          return new Response(null, {status: 204});
        },
        logger,
        skipDnsCheck: true,
      },
    );
    assert.deepEqual(
      ttlPatched.map((r) => r.status),
      ['updated'],
    );
  });

  it('paginates zone records once for dual-stack @ apex targets and rejects repeated cursors', async () => {
    let listCalls = 0;
    const {logger, infos, errors} = makeLogger();
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url === 'https://api.ipify.org') return new Response('203.0.113.5');
      if (url === 'https://api6.ipify.org') return new Response('2001:db8::5');
      if (
        url ===
        'https://api.vultr.com/v2/domains/example.com/records?per_page=500'
      ) {
        listCalls += 1;
        return jsonPage(
          [{id: 'a1', type: 'A', name: '', data: '203.0.113.5', ttl: 300}],
          'c2',
        );
      }
      if (
        url ===
        'https://api.vultr.com/v2/domains/example.com/records?per_page=500&cursor=c2'
      ) {
        return jsonPage([
          {id: 'a6', type: 'AAAA', name: '', data: '2001:db8::9', ttl: 300},
        ]);
      }
      if (url.endsWith('/records/a6') && init?.method === 'PATCH') {
        return new Response(null, {status: 204});
      }
      throw new Error(`Unexpected ${url}`);
    };

    const cfg = makeConfig({
      targets: [
        {type: 'A', wireName: '', displayName: 'example.com'},
        {type: 'AAAA', wireName: '', displayName: 'example.com'},
      ],
    });
    const res = await syncOnce(cfg, {fetch, logger, skipDnsCheck: true});
    assert.deepEqual(
      res.map((r) => r.status),
      ['unchanged', 'updated'],
    );
    assert.equal(listCalls, 1);
    assert.match(infos[0] ?? '', /for example\.com /);
    assert.equal(errors.length, 0);

    // Repeated pagination cursor must fail without looping.
    const loopFetch: typeof globalThis.fetch = async (input) => {
      if (String(input) === 'https://api.ipify.org')
        return new Response('203.0.113.5');
      return jsonPage([], 'same-cursor');
    };
    const loopRes = await syncOnce(makeConfig(), {
      fetch: loopFetch,
      logger,
      skipDnsCheck: true,
    });
    assert.deepEqual(
      loopRes.map((r) => r.status),
      ['failed'],
    );
    assert.match(String(errors[0]?.error), /Repeated pagination cursor/);
  });

  it('fails explicitly on duplicate Vultr records or dot-segment record IDs without mutating', async () => {
    let mutated = false;
    const {logger, errors} = makeLogger();
    const dupFetch: typeof globalThis.fetch = async (input, init) => {
      if (init?.method === 'PATCH' || init?.method === 'POST') mutated = true;
      if (String(input) === 'https://api.ipify.org')
        return new Response('203.0.113.10');
      return jsonPage([
        {id: 'r1', type: 'A', name: 'home', data: '203.0.113.1', ttl: 300},
        {id: 'r2', type: 'A', name: 'home', data: '203.0.113.2', ttl: 300},
      ]);
    };
    const dupRes = await syncOnce(makeConfig(), {
      fetch: dupFetch,
      logger,
      skipDnsCheck: true,
    });
    assert.deepEqual(
      dupRes.map((r) => r.status),
      ['failed'],
    );
    assert.equal(mutated, false);
    assert.match(String(errors[0]?.error), /duplicate/i);

    const dotFetch: typeof globalThis.fetch = async (input, init) => {
      if (init?.method === 'PATCH') mutated = true;
      if (String(input) === 'https://api.ipify.org')
        return new Response('203.0.113.10');
      return jsonPage([
        {id: '..', type: 'A', name: 'home', data: '203.0.113.1', ttl: 300},
      ]);
    };
    const dotRes = await syncOnce(makeConfig(), {
      fetch: dotFetch,
      logger,
      skipDnsCheck: true,
    });
    assert.deepEqual(
      dotRes.map((r) => r.status),
      ['failed'],
    );
    assert.equal(mutated, false);
  });

  it('falls back across IP providers on network/HTTP/invalid-IP errors and fails when all fail', async () => {
    const {logger, errors} = makeLogger();
    const fallbackFetch: typeof globalThis.fetch = async (input) => {
      const url = String(input);
      if (url === 'https://api.ipify.org') throw new TypeError('fetch failed');
      if (url === 'https://ipv4.icanhazip.com')
        return new Response('203.0.113.10/24');
      if (url === 'https://v4.ident.me') return new Response('203.0.113.10');
      return jsonPage([
        {id: 'r1', type: 'A', name: 'home', data: '203.0.113.10', ttl: 300},
      ]);
    };
    const ok = await syncOnce(makeConfig(), {
      fetch: fallbackFetch,
      logger,
      skipDnsCheck: true,
    });
    assert.deepEqual(
      ok.map((r) => r.status),
      ['unchanged'],
    );

    const allFailFetch: typeof globalThis.fetch = async () =>
      new Response('down', {status: 503});
    const failed = await syncOnce(makeConfig(), {
      fetch: allFailFetch,
      logger,
      skipDnsCheck: true,
    });
    assert.deepEqual(
      failed.map((r) => r.status),
      ['failed'],
    );
    assert.ok(errors[0]?.error instanceof AggregateError);
  });

  it('gates steady-state ticks with DNS lookup and isolates IPv4/IPv6 failures', async () => {
    let vultrCalls = 0;
    const {logger, errors} = makeLogger();
    const ipv6Urls = new Set([
      'https://api6.ipify.org',
      'https://ipv6.icanhazip.com',
      'https://v6.ident.me',
    ]);
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url === 'https://api.ipify.org') return new Response('203.0.113.10');
      if (ipv6Urls.has(url)) {
        throw new TypeError('no ipv6 route');
      }
      vultrCalls += 1;
      if (
        url ===
        'https://api.vultr.com/v2/domains/example.com/records?per_page=500'
      ) {
        return jsonPage([
          {id: 'r4', type: 'A', name: 'home', data: '203.0.113.1', ttl: 300},
        ]);
      }
      if (init?.method === 'PATCH') return new Response(null, {status: 204});
      throw new Error(`Unexpected ${url}`);
    };

    const dualCfg = makeConfig({
      targets: [
        {type: 'A', wireName: 'home', displayName: 'home.example.com'},
        {type: 'AAAA', wireName: 'home', displayName: 'home.example.com'},
      ],
    });

    // Steady-state DNS match skips Vultr for IPv4 even while IPv6 fails independently.
    const matched = await syncOnce(dualCfg, {
      fetch,
      logger,
      resolveDns: async () => ['203.0.113.10'],
    });
    assert.deepEqual(
      matched.map((r) => r.status),
      ['unchanged', 'failed'],
    );
    assert.equal(vultrCalls, 0);

    // Multiple DNS answers (even if first matches) fall through to Vultr.
    const multiDns = await syncOnce(dualCfg, {
      fetch,
      logger,
      resolveDns: async () => ['203.0.113.10', '203.0.113.99'],
    });
    assert.deepEqual(
      multiDns.map((r) => r.status),
      ['updated', 'failed'],
    );

    // DNS mismatch or lookup failure falls through to Vultr for IPv4 while IPv6 still fails independently.
    const drifted = await syncOnce(dualCfg, {
      fetch,
      logger,
      resolveDns: async () => {
        throw Object.assign(new Error('ENOTFOUND'), {code: 'ENOTFOUND'});
      },
    });
    assert.deepEqual(
      drifted.map((r) => r.status),
      ['updated', 'failed'],
    );
    assert.equal(vultrCalls, 4);
    assert.equal(errors.length, 3);
  });

  it('propagates caller AbortSignal to cancel in-flight fetch requests', async () => {
    const controller = new AbortController();
    let seenSignal: AbortSignal | null | undefined;
    const fetch: typeof globalThis.fetch = async (_input, init) => {
      seenSignal = init?.signal;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => reject(init.signal?.reason),
          {once: true},
        );
        controller.abort(new DOMException('shutdown', 'AbortError'));
      });
    };

    await assert.rejects(
      () =>
        syncOnce(makeConfig(), {
          fetch,
          signal: controller.signal,
          skipDnsCheck: true,
        }),
      {name: 'AbortError'},
    );
    assert.equal(seenSignal?.aborted, true);
  });
});
