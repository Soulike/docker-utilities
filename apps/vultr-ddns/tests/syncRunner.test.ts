import assert from 'node:assert/strict';
import {mkdtemp, readdir, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {describe, it} from 'node:test';

import {evaluateHeartbeat} from '../src/heartbeat.ts';
import {startUpdateLoop} from '../src/scheduler.ts';
import {
  createDdnsSyncRunner,
  type TargetSyncOutcome,
} from '../src/syncRunner.ts';
import {
  createFakeDnsResolver,
  createFakeFetch,
  createRecordingLogger,
  createSyncFetch,
  isVultrRequest,
  loadTestConfig,
  stallUntilAborted,
  vultrPageResponse,
} from './helpers/syncRunnerHarness.ts';

describe('createDdnsSyncRunner', () => {
  it('auto-creates a missing A target record via POST with clean payload and logs creation', async (t) => {
    const {config, heartbeatFilePath} = await loadTestConfig(t);
    const {logger, logs} = createRecordingLogger();
    const {fetch, requests} = createSyncFetch({
      ipv4: '203.0.113.10\n',
      vultrList: [],
      vultrCreate: true,
    });

    const outcomes = await createDdnsSyncRunner(config, {
      fetch,
      logger,
      heartbeatFilePath,
    }).syncOnce();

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

    const outcomes = await createDdnsSyncRunner(config, {
      fetch,
      logger,
      heartbeatFilePath,
    }).syncOnce();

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
    const {fetch, requests} = createSyncFetch({
      ipv4: '203.0.113.20',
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
    const {fetch, requests} = createSyncFetch({
      ipv4: '203.0.113.10',
      vultrList: [
        {
          id: 'rec-ttl',
          type: 'A',
          name: 'home',
          data: '203.0.113.10',
          ttl: 600,
        },
      ],
      vultrUpdate: ['rec-ttl'],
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
    const {fetch, requests} = createSyncFetch({
      ipv4: '203.0.113.55',
      ipv6: '2001:db8::55',
      vultrList: [
        {
          id: 'apex-a',
          type: 'A',
          name: '',
          data: '203.0.113.10',
          ttl: 300,
        },
        {
          id: 'literal-at-a',
          type: 'A',
          name: '@',
          data: '198.51.100.1',
          ttl: 300,
        },
      ],
      vultrUpdate: ['apex-a'],
      vultrCreate: true,
    });

    const outcomes = await createDdnsSyncRunner(config, {
      fetch,
      logger,
      heartbeatFilePath,
    }).syncOnce();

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
      (request) => request.method === 'GET' && isVultrRequest(request),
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

  it('matches Vultr DNS record names and types ASCII case-insensitively without creating duplicates', async (t) => {
    const {config, heartbeatFilePath} = await loadTestConfig(t, {
      IPV4_SUBDOMAIN: 'Home',
    });
    const {logger, logs} = createRecordingLogger();

    let observedIp = '203.0.113.10';
    let records = [
      {
        id: 'rec-lower',
        type: 'a',
        name: 'home',
        data: '203.0.113.10',
        ttl: 300,
      },
    ];
    const {fetch, requests} = createSyncFetch({
      ipv4: () => new Response(observedIp, {status: 200}),
      vultrList: () => vultrPageResponse(records),
      vultrUpdate: ['rec-lower'],
    });

    const runner = createDdnsSyncRunner(config, {
      fetch,
      dnsResolver: createFakeDnsResolver({
        resolve4: async () => ['203.0.113.10'],
      }).dnsResolver,
      logger,
      heartbeatFilePath,
    });

    const unchangedOutcomes = await runner.syncOnce();
    assert.equal(unchangedOutcomes[0]?.status, 'unchanged');
    assert.equal(
      requests.some(
        (request) => request.method === 'POST' || request.method === 'PATCH',
      ),
      false,
    );

    observedIp = '203.0.113.20';
    const updatedOutcomes = await runner.syncOnce();
    assert.equal(updatedOutcomes[0]?.status, 'updated');
    assert.equal(
      requests.filter((request) => request.method === 'PATCH').length,
      1,
    );
    assert.equal(
      requests.some((request) => request.method === 'POST'),
      false,
    );

    // Case-differing duplicates must also be detected and rejected without mutating.
    records = [
      {
        id: 'dup-lower',
        type: 'A',
        name: 'home',
        data: '203.0.113.10',
        ttl: 300,
      },
      {
        id: 'dup-upper',
        type: 'A',
        name: 'HOME',
        data: '203.0.113.99',
        ttl: 300,
      },
    ];
    observedIp = '203.0.113.30';
    const dupOutcomes = await runner.syncOnce();
    assert.equal(dupOutcomes[0]?.status, 'failed');
    assert.equal(logs.errors.length, 1);
  });

  it('treats differently compressed or cased IPv6 representations as unchanged without PATCH', async (t) => {
    const {config, heartbeatFilePath} = await loadTestConfig(t, {
      IPV4_SUBDOMAIN: '',
      IPV6_SUBDOMAIN: 'ipv6',
    });
    const {logger, logs} = createRecordingLogger();
    const {fetch, requests} = createSyncFetch({
      ipv6: '2001:db8::1',
      vultrList: [
        {
          id: 'rec-v6',
          type: 'AAAA',
          name: 'ipv6',
          data: '2001:0DB8:0000:0000:0000:0000:0000:0001',
          ttl: 300,
        },
      ],
    });

    const outcomes = await createDdnsSyncRunner(config, {
      fetch,
      logger,
      heartbeatFilePath,
    }).syncOnce();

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

  it('updates IPv6 record via PATCH when canonical IPv6 address genuinely differs', async (t) => {
    const {config, heartbeatFilePath} = await loadTestConfig(t, {
      IPV4_SUBDOMAIN: '',
      IPV6_SUBDOMAIN: 'ipv6',
    });
    const {logger, logs} = createRecordingLogger();
    const {fetch, requests} = createSyncFetch({
      ipv6: '2001:db8::2',
      vultrList: [
        {
          id: 'rec-v6',
          type: 'AAAA',
          name: 'ipv6',
          data: '2001:0db8:0000:0000:0000:0000:0000:0001',
          ttl: 300,
        },
      ],
      vultrUpdate: ['rec-v6'],
    });

    const outcomes = await createDdnsSyncRunner(config, {
      fetch,
      logger,
      heartbeatFilePath,
    }).syncOnce();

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

  it('fails explicitly without mutating when Vultr returns duplicate matching records', async (t) => {
    const {config, heartbeatFilePath} = await loadTestConfig(t);
    const {logger, logs} = createRecordingLogger();
    const {fetch, requests} = createSyncFetch({
      ipv4: '203.0.113.10',
      vultrList: [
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
      ],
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
    const {fetch} = createSyncFetch({
      ipv4: '203.0.113.10',
      ipv6Providers: () => {
        if (ipv6Down) {
          throw new TypeError('fetch failed');
        }
        return new Response('2001:db8::1', {status: 200});
      },
      vultrList: [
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
      ],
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
        return stallUntilAborted(request.signal, {
          onAbort: () => requestAborted.resolve(),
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
    const {fetch} = createSyncFetch({
      ipv4: '203.0.113.10',
      ipv6: '2001:db8::1',
      vultrList: [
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
      ],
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
