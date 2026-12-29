import assert from 'node:assert/strict';
import {createSocket} from 'node:dgram';
import {describe, it} from 'node:test';

import {
  createCancellableDnsResolver,
  createDdnsSyncRunner,
} from '../src/syncRunner.ts';
import {
  createDnsError,
  createFakeDnsResolver,
  createRecordingLogger,
  createSyncFetch,
  isVultrRequest,
  loadTestConfig,
  vultrPageResponse,
} from './helpers/syncRunnerHarness.ts';

describe('Steady-state DNS gating and dual-stack coordination via createDdnsSyncRunner', () => {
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
    const {fetch, requests} = createSyncFetch({
      ipv4: '203.0.113.10',
      ipv6: '2001:db8::1',
      vultrList: [
        {
          id: 'apex-a',
          type: 'A',
          name: '',
          data: '203.0.113.10',
          ttl: 600,
        },
      ],
      vultrUpdate: ['apex-a'],
      vultrCreate: true,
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
    assert.deepEqual(
      queries.map(({type, hostname}) => ({type, hostname})),
      [
        {type: 'A', hostname: 'example.com'},
        {type: 'AAAA', hostname: 'example.com'},
      ],
    );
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
      const {fetch, requests} = createSyncFetch({
        ipv4: () => new Response(observedIp, {status: 200}),
        vultrList: () =>
          vultrPageResponse([
            {
              id: 'rec-1',
              type: 'A',
              name: 'home',
              data: currentVultrIp,
              ttl: 300,
            },
          ]),
        vultrUpdate: ['rec-1'],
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
        queries.map(({type, hostname}) => ({type, hostname})),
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

  it(
    'bounds steady-state DNS lookups by requestTimeoutMs and falls through to Vultr on timeout',
    {timeout: 1_000},
    async (t) => {
      const {config, heartbeatFilePath} = await loadTestConfig(t);
      const {logger, logs} = createRecordingLogger();
      const pendingLookup = Promise.withResolvers<readonly string[]>();
      t.after(() => pendingLookup.resolve([]));

      const {dnsResolver, queries} = createFakeDnsResolver({
        resolve4: () => pendingLookup.promise,
      });

      let observedIp = '203.0.113.10';
      const {fetch, requests} = createSyncFetch({
        ipv4: () => new Response(observedIp, {status: 200}),
        vultrList: [
          {
            id: 'rec-1',
            type: 'A',
            name: 'home',
            data: '203.0.113.10',
            ttl: 300,
          },
        ],
        vultrUpdate: ['rec-1'],
      });

      const runner = createDdnsSyncRunner(config, {
        fetch,
        dnsResolver,
        logger,
        requestTimeoutMs: 25,
        heartbeatFilePath,
      });

      await runner.syncOnce();
      observedIp = '203.0.113.20';

      const callerController = new AbortController();
      const outcomes = await runner.syncOnce({
        signal: callerController.signal,
      });

      assert.equal(outcomes[0]?.status, 'updated');
      assert.equal(queries.length, 1);
      assert.equal(queries[0]?.signal.aborted, true);
      assert.equal(callerController.signal.aborted, false);
      assert.equal(
        requests.filter((request) => request.method === 'PATCH').length,
        1,
      );
      assert.equal(logs.infos.length, 1);
      assert.equal(logs.errors.length, 0);
    },
  );

  it(
    'cancels native c-ares UDP DNS queries via createCancellableDnsResolver on timeout and caller abort',
    {timeout: 3_000},
    async (t) => {
      const server = createSocket('udp4');
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.bind(0, '127.0.0.1', () => {
          server.off('error', reject);
          resolve();
        });
      });
      t.after(async () => {
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
        });
      });
      const address = server.address();
      assert.ok(typeof address !== 'string');
      const silentDnsServer = `127.0.0.1:${address.port}`;

      const {config, heartbeatFilePath} = await loadTestConfig(t);
      const {logger, logs} = createRecordingLogger();
      let observedIp = '203.0.113.10';
      const {fetch, requests} = createSyncFetch({
        ipv4: () => new Response(observedIp, {status: 200}),
        vultrList: [
          {
            id: 'rec-1',
            type: 'A',
            name: 'home',
            data: '203.0.113.10',
            ttl: 300,
          },
        ],
        vultrUpdate: ['rec-1'],
      });

      const runner = createDdnsSyncRunner(config, {
        fetch,
        dnsResolver: createCancellableDnsResolver([silentDnsServer]),
        logger,
        requestTimeoutMs: 50,
        heartbeatFilePath,
      });

      const startup = await runner.syncOnce();
      assert.equal(startup[0]?.status, 'unchanged');

      // Steady-state query times out against the silent UDP server, cancels c-ares, and falls through to Vultr.
      observedIp = '203.0.113.20';
      const afterTimeout = await runner.syncOnce();
      assert.equal(afterTimeout[0]?.status, 'updated');
      assert.equal(
        requests.filter((request) => request.method === 'PATCH').length,
        1,
      );

      // Caller abort cancels an in-flight c-ares query immediately without calling Vultr.
      const longTimeoutRunner = createDdnsSyncRunner(config, {
        fetch,
        dnsResolver: createCancellableDnsResolver([silentDnsServer]),
        logger,
        requestTimeoutMs: 10_000,
        heartbeatFilePath,
      });
      await longTimeoutRunner.syncOnce();
      const vultrCountBeforeAbort = requests.filter(isVultrRequest).length;

      const queryReceived = Promise.withResolvers<void>();
      t.after(() => queryReceived.resolve());
      server.once('message', () => queryReceived.resolve());

      const abortController = new AbortController();
      const stopReason = new Error('SIGTERM during native DNS lookup');
      const abortedSync = longTimeoutRunner.syncOnce({
        signal: abortController.signal,
      });
      await queryReceived.promise;
      abortController.abort(stopReason);

      await assert.rejects(
        () => abortedSync,
        (error: unknown) => error === stopReason,
      );
      assert.equal(
        requests.filter(isVultrRequest).length,
        vultrCountBeforeAbort,
      );
      assert.equal(logs.errors.length, 0);
    },
  );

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
    const {dnsResolver, queries} = createFakeDnsResolver({
      resolve4: () => {
        lookupStarted.resolve();
        return pendingLookup.promise;
      },
    });
    const {fetch, requests} = createSyncFetch({
      ipv4: '203.0.113.10',
      vultrList: [
        {
          id: 'rec-1',
          type: 'A',
          name: 'home',
          data: '203.0.113.10',
          ttl: 300,
        },
      ],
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
    assert.equal(queries[0]?.signal.aborted, true);
    pendingLookup.reject(createDnsError('ETIMEOUT', 'home.example.com'));
    await Promise.resolve();

    assert.equal(
      requests.filter(isVultrRequest).length,
      vultrCountAfterStartup,
    );
    assert.equal(logs.errors.length, 0);
  });

  it('shares a single paginated Vultr zone listing across same-name target record and @ apex dual-stack targets on a steady-state tick', async (t) => {
    const scenarios: ReadonlyArray<{
      readonly label: string;
      readonly targetName: string;
      readonly wireName: string;
      readonly displayName: string;
    }> = [
      {
        label: 'same-name target record',
        targetName: 'home',
        wireName: 'home',
        displayName: 'home.example.com',
      },
      {
        label: '@ apex',
        targetName: '@',
        wireName: '',
        displayName: 'example.com',
      },
    ];

    for (const scenario of scenarios) {
      const {config, heartbeatFilePath} = await loadTestConfig(t, {
        IPV4_SUBDOMAIN: scenario.targetName,
        IPV6_SUBDOMAIN: scenario.targetName,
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
      const {fetch, requests} = createSyncFetch({
        ipv4: () => new Response(ipv4, {status: 200}),
        ipv6: () => new Response(ipv6, {status: 200}),
        vultrList: (_request, cursor) => {
          if (cursor === null) {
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
          if (cursor === 'cursor-page-2') {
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
          throw new Error(`Unexpected cursor: ${cursor}`);
        },
        vultrUpdate: ['rec-a', 'rec-aaaa'],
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
        queries.map(({type, hostname}) => ({type, hostname})),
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
    const {fetch} = createSyncFetch({
      ipv4: '203.0.113.10',
      ipv6: () => new Response(ipv6, {status: 200}),
      vultrList: () => {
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
      },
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
      const {fetch} = createSyncFetch({
        ipv4Providers: () => {
          if (outageActive && direction.failingFamily === 'A') {
            throw new TypeError('fetch failed');
          }
          return new Response(ipv4, {status: 200});
        },
        ipv6Providers: () => {
          if (outageActive && direction.failingFamily === 'AAAA') {
            throw new TypeError('fetch failed');
          }
          return new Response(ipv6, {status: 200});
        },
        vultrList: [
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
        ],
        vultrUpdate: ['rec-a', 'rec-aaaa'],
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
      const {fetch, requests} = createSyncFetch({
        ipv4: '203.0.113.20',
        ipv6: '2001:db8::2',
        vultrList: [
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
        ],
        vultrUpdate: {
          'rec-a': () =>
            direction.failingRecordId === 'rec-a'
              ? new Response('internal error', {status: 500})
              : new Response(null, {status: 204}),
          'rec-aaaa': () =>
            direction.failingRecordId === 'rec-aaaa'
              ? new Response('internal error', {status: 500})
              : new Response(null, {status: 204}),
        },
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
    const {fetch, requests} = createSyncFetch({
      ipv4: '203.0.113.10',
      ipv6Providers: () => {
        if (ipv6Unavailable) {
          throw new TypeError('fetch failed');
        }
        return new Response('2001:db8::1', {status: 200});
      },
      vultrList: () =>
        vultrPageResponse([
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
        ]),
      vultrUpdate: {
        'rec-a': () => {
          aTtl = 180;
          return new Response(null, {status: 204});
        },
        'rec-aaaa': () => {
          aaaaTtl = 180;
          return new Response(null, {status: 204});
        },
      },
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
    assert.deepEqual(
      queries.map(({type, hostname}) => ({type, hostname})),
      [{type: 'A', hostname: 'home.example.com'}],
    );

    const vultrCountAfterTick2 = requests.filter(isVultrRequest).length;

    const tick3 = await runner.syncOnce();
    assert.equal(tick3[0]?.status, 'unchanged');
    assert.equal(tick3[1]?.status, 'unchanged');
    assert.deepEqual(
      queries.map(({type, hostname}) => ({type, hostname})),
      [
        {type: 'A', hostname: 'home.example.com'},
        {type: 'A', hostname: 'home.example.com'},
        {type: 'AAAA', hostname: 'home.example.com'},
      ],
    );
    assert.equal(requests.filter(isVultrRequest).length, vultrCountAfterTick2);
  });
});
