import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import type {DdnsConfig} from '../src/config.ts';
import {createDdnsSyncRunner} from '../src/syncRunner.ts';
import {createVultrDnsClient} from '../src/vultrDnsClient.ts';
import {
  type BodySettlementTracker,
  createFakeFetch,
  createRecordingLogger,
  createSyncFetch,
  createTrackedBodyResponse,
  isVultrRequest,
  loadTestConfig,
  stallUntilAborted,
  vultrPageResponse,
} from './helpers/syncRunnerHarness.ts';

describe('Vultr DNS wire protocol and HTTP hardening via createDdnsSyncRunner', () => {
  it('paginates zone records with per_page=500 and meta.links.next cursors', async (t) => {
    const {config, heartbeatFilePath} = await loadTestConfig(t);
    const {logger, logs} = createRecordingLogger();
    const {fetch, requests} = createSyncFetch({
      ipv4: '203.0.113.42',
      vultrList: (_request, cursor) => {
        if (cursor === null) {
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
        if (cursor === 'cursor-page-2') {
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
        throw new Error(`Unexpected cursor: ${cursor}`);
      },
      vultrUpdate: ['rec-page-2'],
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
        address: '203.0.113.42',
        ttl: 300,
      },
    ]);
    assert.equal(
      requests.filter(
        (request) => request.method === 'GET' && isVultrRequest(request),
      ).length,
      2,
    );
    assert.equal(logs.errors.length, 0);
  });

  it('fails explicitly when Vultr pagination repeats a cursor without looping or mutating', async (t) => {
    const {config, heartbeatFilePath} = await loadTestConfig(t);
    const {logger, logs} = createRecordingLogger();
    const {fetch, requests} = createSyncFetch({
      ipv4: '203.0.113.42',
      vultrList: (_request, cursor) => {
        if (cursor === null) {
          return vultrPageResponse([], {next: 'cursor-a'});
        }
        if (cursor === 'cursor-a') {
          return vultrPageResponse([], {next: 'cursor-b'});
        }
        if (cursor === 'cursor-b') {
          return vultrPageResponse([], {next: 'cursor-a'});
        }
        throw new Error(`Unexpected cursor: ${cursor}`);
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
    const {fetch, requests} = createSyncFetch({
      encodedZone: expectedEncodedZone,
      ipv4: '203.0.113.11',
      ipv6: '2001:db8::11',
      vultrList: [
        {
          id: rawRecordId,
          type: 'A',
          name: 'home',
          data: '203.0.113.10',
          ttl: 300,
        },
      ],
      vultrUpdate: [expectedEncodedRecordId],
      vultrCreate: true,
    });

    const outcomes = await createDdnsSyncRunner(config, {
      fetch,
      logger,
      heartbeatFilePath,
    }).syncOnce();

    assert.equal(outcomes[0]?.status, 'updated');
    assert.equal(outcomes[1]?.status, 'created');
    assert.equal(logs.errors.length, 0);

    for (const request of requests) {
      assert.equal(request.redirect, 'error');
    }
    const ipRequests = requests.filter((request) => !isVultrRequest(request));
    assert.equal(ipRequests.length, 2);
    for (const request of ipRequests) {
      assert.equal(request.headers.get('authorization'), null);
    }
  });

  it('rejects dot-segment zone and API record IDs without issuing altered Vultr requests', async (t) => {
    for (const dotSegment of ['.', '..']) {
      const {config, heartbeatFilePath} = await loadTestConfig(t);
      const {logger} = createRecordingLogger();
      const {fetch, requests} = createSyncFetch({
        ipv4: '203.0.113.20',
        vultrList: [
          {
            id: dotSegment,
            type: 'A',
            name: 'home',
            data: '203.0.113.10',
            ttl: 300,
          },
        ],
      });

      const outcomes = await createDdnsSyncRunner(config, {
        fetch,
        logger,
        heartbeatFilePath,
      }).syncOnce();

      assert.equal(outcomes[0]?.status, 'failed', `record.id="${dotSegment}"`);
      assert.equal(
        requests.some((request) => request.method === 'PATCH'),
        false,
        `PATCH must not run for record.id="${dotSegment}"`,
      );
    }

    for (const dotSegment of ['.', '..']) {
      const {config, heartbeatFilePath} = await loadTestConfig(t);
      const tamperedConfig: DdnsConfig = {...config, zone: dotSegment};
      const {logger} = createRecordingLogger();
      const {fetch, requests} = createSyncFetch({ipv4: '203.0.113.20'});

      const outcomes = await createDdnsSyncRunner(tamperedConfig, {
        fetch,
        logger,
        heartbeatFilePath,
      }).syncOnce();

      assert.equal(outcomes[0]?.status, 'failed', `zone="${dotSegment}"`);
      assert.equal(
        requests.some(isVultrRequest),
        false,
        `No Vultr request should be sent for zone="${dotSegment}"`,
      );
    }

    // Defense in depth at the Vultr adapter boundary even if called directly.
    const {fetch: neverFetch, requests: directRequests} = createFakeFetch(
      (request) => {
        throw new Error(
          `Direct Vultr call must not invoke fetch: ${request.method} ${request.url}`,
        );
      },
    );
    const client = createVultrDnsClient({
      apiKey: 'test-key',
      fetch: neverFetch,
    });
    for (const dotSegment of ['.', '..']) {
      await assert.rejects(
        () => client.listRecords(dotSegment),
        /path segment/i,
      );
      await assert.rejects(
        () =>
          client.createRecord(dotSegment, {
            type: 'A',
            name: 'home',
            data: '203.0.113.10',
            ttl: 300,
          }),
        /path segment/i,
      );
      await assert.rejects(
        () =>
          client.updateRecord('example.com', dotSegment, {
            name: 'home',
            data: '203.0.113.10',
            ttl: 300,
          }),
        /path segment/i,
      );
    }
    assert.equal(directRequests.length, 0);
  });

  it('consumes or cancels response bodies across GET, POST, and PATCH operations', async (t) => {
    const trackers: BodySettlementTracker[] = [];
    const {config, heartbeatFilePath} = await loadTestConfig(t, {
      IPV4_SUBDOMAIN: 'home',
      IPV6_SUBDOMAIN: 'v6',
    });
    const {logger} = createRecordingLogger();
    const {fetch} = createSyncFetch({
      ipv4: () =>
        createTrackedBodyResponse(trackers, 'ip-v4', '203.0.113.10', 200),
      ipv6: () =>
        createTrackedBodyResponse(trackers, 'ip-v6', '2001:db8::2', 200),
      vultrList: () =>
        createTrackedBodyResponse(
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
        ),
      vultrCreate: () =>
        createTrackedBodyResponse(
          trackers,
          'vultr-create-201',
          JSON.stringify({record: {id: 'rec-v4'}}),
          201,
        ),
      vultrUpdate: {
        'rec-v6': () =>
          createTrackedBodyResponse(trackers, 'vultr-patch-200', '', 200),
      },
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
    const trackers: BodySettlementTracker[] = [];
    const secretKey = 'super-secret-vultr-token-12345';
    const {config, heartbeatFilePath} = await loadTestConfig(
      t,
      {},
      `${secretKey}\n`,
    );
    const {logger, logs} = createRecordingLogger();
    const {fetch} = createSyncFetch({
      ipv4: () =>
        createTrackedBodyResponse(trackers, 'ip-err', '203.0.113.10', 200),
      vultrList: () =>
        createTrackedBodyResponse(
          trackers,
          'vultr-500',
          '{"error":"internal server failure"}',
          500,
          'Internal Server Error',
        ),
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
    const trackers: BodySettlementTracker[] = [];
    const {config, heartbeatFilePath} = await loadTestConfig(t);
    const {logger} = createRecordingLogger();
    const {fetch} = createSyncFetch({
      ipv4: () =>
        createTrackedBodyResponse(
          trackers,
          'ip-bad-schema',
          '203.0.113.10',
          200,
        ),
      vultrList: () =>
        createTrackedBodyResponse(
          trackers,
          'vultr-bad-schema',
          JSON.stringify({records: [{id: '', type: 'A'}]}),
          200,
        ),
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
    const {fetch} = createSyncFetch({
      ipv4: '203.0.113.10',
      vultrList: (request) => {
        assert.equal(request.redirect, 'error');
        throw new TypeError('fetch failed: unexpected redirect');
      },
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
      const stalled = stallUntilAborted(request.signal);
      controller.abort(stopReason);
      return stalled;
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
});
