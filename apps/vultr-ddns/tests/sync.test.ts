import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {describe, it} from 'node:test';

import {type DdnsConfig, DdnsUpdater, loadConfig} from '../src/sync.ts';

const LIST_URL =
  'https://api.vultr.com/v2/domains/example.com/records?per_page=500';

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

    const trailingSpaceKeyFile = join(dir, 'api-key ');
    await writeFile(trailingSpaceKeyFile, 'spaced-key\n');
    const withSpacedPath = await loadConfig({
      DOMAIN: 'example.com',
      IPV4_SUBDOMAIN: 'home',
      VULTR_API_KEY_FILE: trailingSpaceKeyFile,
    });
    assert.equal(withSpacedPath.apiKey, 'spaced-key');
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

describe('DdnsUpdater', () => {
  it('auto-creates a missing A record via POST with auth and redirect:error', async () => {
    const calls: Array<{url: string; init: RequestInit | undefined}> = [];
    const {logger, infos, errors} = makeLogger();
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const url = String(input);
      calls.push({url, init});
      if (url === 'https://api.ipify.org')
        return new Response('203.0.113.10\n');
      if (url === LIST_URL) return jsonPage([]);
      if (
        url === 'https://api.vultr.com/v2/domains/example.com/records' &&
        init?.method === 'POST'
      ) {
        return new Response('', {status: 201});
      }
      throw new Error(`Unexpected ${init?.method ?? 'GET'} ${url}`);
    };

    const res = await new DdnsUpdater(makeConfig(), {fetch, logger}).syncOnce();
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

  it('skips PATCH when canonical IPv6, TTL, and case-insensitive name match; updates on IP or TTL drift and encodes IDs', async () => {
    const patchPayloads: unknown[] = [];
    const {logger, infos, errors} = makeLogger();
    let observed = '2001:db8::1';
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url === 'https://api6.ipify.org') return new Response(observed);
      if (url === LIST_URL) {
        return jsonPage([
          {
            id: 'r6/a',
            type: 'aaaa',
            name: 'home',
            data: '2001:0DB8:0000:0000::1',
            ttl: 300,
          },
        ]);
      }
      if (
        url === 'https://api.vultr.com/v2/domains/example.com/records/r6%2Fa' &&
        init?.method === 'PATCH'
      ) {
        assert.equal(init.redirect, 'error');
        assert.equal(
          new Headers(init.headers).get('authorization'),
          'Bearer secret-key',
        );
        patchPayloads.push(JSON.parse(String(init.body)));
        return new Response(null, {status: 204});
      }
      throw new Error(`Unexpected ${url}`);
    };

    const cfg = makeConfig({
      targets: [
        {type: 'AAAA', wireName: 'Home', displayName: 'Home.example.com'},
      ],
    });

    const noop = await new DdnsUpdater(cfg, {fetch, logger}).syncOnce();
    assert.deepEqual(
      noop.map((r) => r.status),
      ['unchanged'],
    );
    assert.deepEqual(patchPayloads, []);
    assert.deepEqual(infos, []);

    observed = '2001:db8::2';
    const updated = await new DdnsUpdater(cfg, {fetch, logger}).syncOnce();
    assert.deepEqual(
      updated.map((r) => r.status),
      ['updated'],
    );
    assert.deepEqual(patchPayloads, [
      {name: 'Home', data: '2001:db8::2', ttl: 300},
    ]);
    assert.equal(infos.length, 1);

    observed = '2001:db8::1';
    const ttlPatched = await new DdnsUpdater(
      makeConfig({
        recordTtlSeconds: 180,
        targets: cfg.targets,
      }),
      {fetch, logger},
    ).syncOnce();
    assert.deepEqual(
      ttlPatched.map((r) => r.status),
      ['updated'],
    );
    assert.deepEqual(patchPayloads[1], {
      name: 'Home',
      data: '2001:db8::1',
      ttl: 180,
    });
    assert.equal(errors.length, 0);
  });

  it('paginates zone records once for dual-stack @ apex targets and rejects repeated cursors', async () => {
    let listCalls = 0;
    const {logger, infos, errors} = makeLogger();
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url === 'https://api.ipify.org') return new Response('203.0.113.5');
      if (url === 'https://api6.ipify.org') return new Response('2001:db8::5');
      if (url === LIST_URL) {
        listCalls += 1;
        return jsonPage(
          [{id: 'a1', type: 'A', name: '', data: '203.0.113.5', ttl: 300}],
          'c2',
        );
      }
      if (url === `${LIST_URL}&cursor=c2`) {
        return jsonPage([
          {id: 'a6', type: 'AAAA', name: '', data: '2001:db8::9', ttl: 300},
        ]);
      }
      if (
        url === 'https://api.vultr.com/v2/domains/example.com/records/a6' &&
        init?.method === 'PATCH'
      ) {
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
    const res = await new DdnsUpdater(cfg, {fetch, logger}).syncOnce();
    assert.deepEqual(
      res.map((r) => r.status),
      ['unchanged', 'updated'],
    );
    assert.equal(listCalls, 1);
    assert.match(infos[0] ?? '', /for example\.com /);
    assert.equal(errors.length, 0);

    const loopFetch: typeof globalThis.fetch = async (input) => {
      if (String(input) === 'https://api.ipify.org')
        return new Response('203.0.113.5');
      return jsonPage([], 'same-cursor');
    };
    const loopRes = await new DdnsUpdater(makeConfig(), {
      fetch: loopFetch,
      logger,
    }).syncOnce();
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
    const dupRes = await new DdnsUpdater(makeConfig(), {
      fetch: dupFetch,
      logger,
    }).syncOnce();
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
    const dotRes = await new DdnsUpdater(makeConfig(), {
      fetch: dotFetch,
      logger,
    }).syncOnce();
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
    const ok = await new DdnsUpdater(makeConfig(), {
      fetch: fallbackFetch,
      logger,
    }).syncOnce();
    assert.deepEqual(
      ok.map((r) => r.status),
      ['unchanged'],
    );

    const allFailFetch: typeof globalThis.fetch = async () =>
      new Response('down', {status: 503});
    const failed = await new DdnsUpdater(makeConfig(), {
      fetch: allFailFetch,
      logger,
    }).syncOnce();
    assert.deepEqual(
      failed.map((r) => r.status),
      ['failed'],
    );
    assert.ok(errors[0]?.error instanceof AggregateError);
  });

  it('reconciles directly on startup, gates steady-state ticks via DNS, and isolates dual-stack failures', async () => {
    let vultrCalls = 0;
    let vultrIpv4 = '203.0.113.1';
    let dnsMode: 'match' | 'multi' | 'not-found' = 'match';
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
      if (url === LIST_URL) {
        return jsonPage([
          {id: 'r4', type: 'A', name: 'home', data: vultrIpv4, ttl: 300},
        ]);
      }
      if (init?.method === 'PATCH') {
        vultrIpv4 = '203.0.113.10';
        return new Response(null, {status: 204});
      }
      throw new Error(`Unexpected ${url}`);
    };

    const updater = new DdnsUpdater(
      makeConfig({
        targets: [
          {type: 'A', wireName: 'home', displayName: 'home.example.com'},
          {type: 'AAAA', wireName: 'home', displayName: 'home.example.com'},
        ],
      }),
      {
        fetch,
        logger,
        resolveDns: async () => {
          if (dnsMode === 'match') return ['203.0.113.10'];
          if (dnsMode === 'multi') return ['203.0.113.10', '203.0.113.99'];
          throw Object.assign(new Error('ENOTFOUND'), {code: 'ENOTFOUND'});
        },
      },
    );

    // Tick 1 (startup): bypasses DNS, updates IPv4 on Vultr even while IPv6 fails.
    const startup = await updater.syncOnce();
    assert.deepEqual(
      startup.map((r) => r.status),
      ['updated', 'failed'],
    );
    assert.equal(vultrCalls, 2);

    // Tick 2 (steady-state DNS match): IPv4 skips Vultr despite IPv6 still failing.
    const matched = await updater.syncOnce();
    assert.deepEqual(
      matched.map((r) => r.status),
      ['unchanged', 'failed'],
    );
    assert.equal(vultrCalls, 2);

    // Tick 3 (multiple DNS answers) & Tick 4 (ENOTFOUND): fall through to Vultr.
    vultrIpv4 = '203.0.113.99';
    dnsMode = 'multi';
    const multi = await updater.syncOnce();
    assert.deepEqual(
      multi.map((r) => r.status),
      ['updated', 'failed'],
    );
    assert.equal(vultrCalls, 4);

    vultrIpv4 = '203.0.113.99';
    dnsMode = 'not-found';
    const missing = await updater.syncOnce();
    assert.deepEqual(
      missing.map((r) => r.status),
      ['updated', 'failed'],
    );
    assert.equal(vultrCalls, 6);
    assert.equal(errors.length, 4);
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

    const updater = new DdnsUpdater(makeConfig(), {fetch});
    await assert.rejects(() => updater.syncOnce(controller.signal), {
      name: 'AbortError',
    });
    assert.equal(seenSignal?.aborted, true);
  });
});
