import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {createDdnsSyncRunner} from '../src/syncRunner.ts';
import {
  type BodySettlementTracker,
  createFakeFetch,
  createRecordingLogger,
  createSyncFetch,
  createTrackedBodyResponse,
  IPV4_PROVIDER_URLS,
  IPV6_PROVIDER_URLS,
  isVultrRequest,
  loadTestConfig,
  stallUntilAborted,
} from './helpers/syncRunnerHarness.ts';

describe('Observed IP discovery via createDdnsSyncRunner', () => {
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

      const outcomes = await createDdnsSyncRunner(config, {
        fetch,
        logger,
        heartbeatFilePath,
      }).syncOnce();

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

  it('falls back across built-in IPv4 providers on network error and non-2xx responses', async (t) => {
    const trackers: BodySettlementTracker[] = [];
    const {config, heartbeatFilePath} = await loadTestConfig(t);
    const {logger, logs} = createRecordingLogger();
    const {fetch, requests} = createSyncFetch({
      ipv4Providers: (request) => {
        if (request.url === 'https://api.ipify.org') {
          throw new TypeError('fetch failed', {
            cause: Object.assign(new Error('connect ECONNREFUSED'), {
              code: 'ECONNREFUSED',
            }),
          });
        }
        if (request.url === 'https://ipv4.icanhazip.com') {
          return createTrackedBodyResponse(
            trackers,
            'icanhazip-503',
            'service unavailable',
            503,
            'Service Unavailable',
          );
        }
        return new Response('203.0.113.77\n', {status: 200});
      },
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
    const {fetch, requests} = createSyncFetch({
      ipv6Providers: (request) => {
        if (request.url === 'https://api6.ipify.org') {
          return new Response('203.0.113.10', {status: 200});
        }
        if (request.url === 'https://ipv6.icanhazip.com') {
          return stallUntilAborted(request.signal);
        }
        return new Response('2001:db8:abcd::9f1e\n', {status: 200});
      },
      vultrList: [],
      vultrCreate: true,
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
    const {fetch, requests} = createSyncFetch({
      ipv4Providers: (request) => {
        if (request.url === 'https://api.ipify.org') {
          throw new TypeError('fetch failed', {
            cause: new Error('ECONNRESET'),
          });
        }
        if (request.url === 'https://ipv4.icanhazip.com') {
          return new Response('bad gateway', {status: 502});
        }
        return new Response('not-an-ip', {status: 200});
      },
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

  it('includes AggregateError sub-errors and cause.code in Observed IP failure diagnostics when cause.message is empty', async (t) => {
    const {config, heartbeatFilePath} = await loadTestConfig(t);
    const {logger} = createRecordingLogger();
    const {fetch} = createSyncFetch({
      ipv4Providers: (request) => {
        if (request.url === 'https://api.ipify.org') {
          const aggregateCause = Object.assign(
            new AggregateError(
              [
                new Error('connect ECONNREFUSED 198.51.100.1:443'),
                new Error('connect ENETUNREACH 2001:db8::1:443'),
              ],
              '',
            ),
            {code: 'ECONNREFUSED'},
          );
          throw new TypeError('fetch failed', {cause: aggregateCause});
        }
        if (request.url === 'https://ipv4.icanhazip.com') {
          const codeOnlyCause = Object.assign(new Error(''), {
            code: 'EAI_AGAIN',
          });
          throw new TypeError('fetch failed', {cause: codeOnlyCause});
        }
        const codelessAggregate = new AggregateError(
          [new Error('connect ETIMEDOUT 198.51.100.2:443')],
          '',
        );
        throw new TypeError('fetch failed', {cause: codelessAggregate});
      },
    });

    const outcomes = await createDdnsSyncRunner(config, {
      fetch,
      logger,
      heartbeatFilePath,
    }).syncOnce();

    const outcome = outcomes[0];
    assert.ok(outcome && outcome.status === 'failed');
    assert.ok(outcome.error instanceof AggregateError);
    assert.match(outcome.error.message, /ECONNREFUSED/);
    assert.match(outcome.error.message, /connect ENETUNREACH 2001:db8::1:443/);
    assert.match(outcome.error.message, /EAI_AGAIN/);
    assert.match(
      outcome.error.message,
      /connect ETIMEDOUT 198\.51\.100\.2:443/,
    );
  });
});
