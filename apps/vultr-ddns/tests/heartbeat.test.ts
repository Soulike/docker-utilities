import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  readdir,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import process from 'node:process';
import {describe, it} from 'node:test';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';

import type {TargetRecord} from '../src/config.ts';
import {runHealthcheck} from '../src/healthcheck.ts';
import {
  createHeartbeatWriter,
  evaluateHeartbeat,
  evaluateHeartbeatFromEnv,
} from '../src/heartbeat.ts';

const execFileAsync = promisify(execFile);
const HEALTHCHECK_ENTRYPOINT = fileURLToPath(
  new URL('../src/healthcheck.ts', import.meta.url),
);

async function createTempDir(t: {
  after(fn: () => Promise<void> | void): void;
}): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'vultr-ddns-heartbeat-'));
  t.after(async () => {
    await rm(dir, {recursive: true, force: true});
  });
  return dir;
}

const IPV4_TARGET: TargetRecord = {
  type: 'A',
  wireName: 'ipv4.ddns',
  displayName: 'ipv4.ddns.example.com',
};

const IPV6_TARGET: TargetRecord = {
  type: 'AAAA',
  wireName: 'ipv6.ddns',
  displayName: 'ipv6.ddns.example.com',
};

describe('heartbeat writer and evaluator', () => {
  it('reports unhealthy when the heartbeat file does not exist', async (t) => {
    const dir = await createTempDir(t);
    const filePath = join(dir, 'heartbeat.json');

    const status = await evaluateHeartbeat({
      targets: [IPV4_TARGET],
      syncIntervalSeconds: 60,
      filePath,
      now: () => 1_700_000_000_000,
    });

    assert.equal(status.healthy, false);
    assert.match(status.reason, /does not exist/i);
  });

  it('atomically writes per-target timestamps without leftover temp files and reports healthy when all targets are fresh', async (t) => {
    const dir = await createTempDir(t);
    const filePath = join(dir, 'heartbeat.json');
    let currentTime = 1_700_000_000_000;

    const writer = createHeartbeatWriter({
      filePath,
      now: () => currentTime,
    });

    await writer.recordTargetSuccess(IPV4_TARGET);
    currentTime += 5000;
    await writer.recordTargetSuccess(IPV6_TARGET);

    const entries = await readdir(dir);
    assert.deepEqual(entries, ['heartbeat.json']);

    // Exactly at 3 * 60s = 180_000ms from IPV4_TARGET's write is still healthy.
    const atBoundary = await evaluateHeartbeat({
      targets: [IPV4_TARGET, IPV6_TARGET],
      syncIntervalSeconds: 60,
      filePath,
      now: () => 1_700_000_180_000,
    });
    assert.deepEqual(atBoundary, {healthy: true});

    // 1ms past 3 * DDNS_INTERVAL for IPV4_TARGET flips unhealthy even while IPV6_TARGET is fresh.
    const pastBoundary = await evaluateHeartbeat({
      targets: [IPV4_TARGET, IPV6_TARGET],
      syncIntervalSeconds: 60,
      filePath,
      now: () => 1_700_000_180_001,
    });
    assert.equal(pastBoundary.healthy, false);
    assert.match(pastBoundary.reason, /ipv4\.ddns\.example\.com/);
    assert.match(pastBoundary.reason, /stale/i);
  });

  it('reports unhealthy in dual-stack when one target is stale or missing while the other stays fresh', async (t) => {
    const dir = await createTempDir(t);
    const filePath = join(dir, 'heartbeat.json');
    let currentTime = 1_700_000_000_000;

    const writer = createHeartbeatWriter({
      filePath,
      now: () => currentTime,
    });

    // Only IPv4 has succeeded so far; IPv6 is missing.
    await writer.recordTargetSuccess(IPV4_TARGET);
    const missingIpv6 = await evaluateHeartbeat({
      targets: [IPV4_TARGET, IPV6_TARGET],
      syncIntervalSeconds: 60,
      filePath,
      now: () => 1_700_000_010_000,
    });
    assert.equal(missingIpv6.healthy, false);
    assert.match(missingIpv6.reason, /ipv6\.ddns\.example\.com/);
    assert.match(missingIpv6.reason, /AAAA/);

    // IPv6 succeeds once at t=0, then IPv4 keeps refreshing while IPv6 goes stale.
    await writer.recordTargetSuccess(IPV6_TARGET);
    currentTime = 1_700_000_200_000;
    await writer.recordTargetSuccess(IPV4_TARGET);

    const staleIpv6 = await evaluateHeartbeat({
      targets: [IPV4_TARGET, IPV6_TARGET],
      syncIntervalSeconds: 60,
      filePath,
      now: () => 1_700_000_200_000,
    });
    assert.equal(staleIpv6.healthy, false);
    assert.match(staleIpv6.reason, /ipv6\.ddns\.example\.com/);
    assert.match(staleIpv6.reason, /stale/i);

    // Once IPv6 succeeds again, health recovers.
    await writer.recordTargetSuccess(IPV6_TARGET);
    const recovered = await evaluateHeartbeat({
      targets: [IPV4_TARGET, IPV6_TARGET],
      syncIntervalSeconds: 60,
      filePath,
      now: () => 1_700_000_200_000,
    });
    assert.deepEqual(recovered, {healthy: true});
  });

  it('reports unhealthy when the heartbeat file contains malformed JSON', async (t) => {
    const dir = await createTempDir(t);
    const filePath = join(dir, 'heartbeat.json');

    for (const raw of ['', '{not valid json', '{"targets":']) {
      await writeFile(filePath, raw, 'utf-8');
      const status = await evaluateHeartbeat({
        targets: [IPV4_TARGET],
        syncIntervalSeconds: 60,
        filePath,
        now: () => 1_700_000_000_000,
      });
      assert.equal(status.healthy, false, `Expected failure for "${raw}"`);
      assert.match(status.reason, /malformed JSON/i);
    }
  });

  it('reports unhealthy on invalid heartbeat schemas, invalid timestamps, and future timestamps', async (t) => {
    const dir = await createTempDir(t);
    const filePath = join(dir, 'heartbeat.json');
    const nowMs = 1_700_000_000_000;

    const invalidPayloads: ReadonlyArray<{
      readonly label: string;
      readonly json: string;
    }> = [
      {label: 'null root', json: 'null'},
      {label: 'array root', json: '[]'},
      {label: 'missing targets key', json: '{}'},
      {
        label: 'unexpected extra field',
        json: JSON.stringify({
          targets: {'A:ipv4.ddns.example.com': nowMs},
          extra: true,
        }),
      },
      {
        label: 'string timestamp',
        json: JSON.stringify({
          targets: {'A:ipv4.ddns.example.com': '2026-01-01T00:00:00Z'},
        }),
      },
      {
        label: 'null timestamp',
        json: JSON.stringify({
          targets: {'A:ipv4.ddns.example.com': null},
        }),
      },
      {
        label: 'zero timestamp',
        json: JSON.stringify({
          targets: {'A:ipv4.ddns.example.com': 0},
        }),
      },
      {
        label: 'negative timestamp',
        json: JSON.stringify({
          targets: {'A:ipv4.ddns.example.com': -1000},
        }),
      },
      {
        label: 'fractional timestamp',
        json: JSON.stringify({
          targets: {'A:ipv4.ddns.example.com': 1_700_000_000_000.5},
        }),
      },
      {
        label: 'non-safe-integer timestamp',
        json: JSON.stringify({
          targets: {'A:ipv4.ddns.example.com': 1e30},
        }),
      },
      {
        label: 'future timestamp',
        json: JSON.stringify({
          targets: {'A:ipv4.ddns.example.com': nowMs + 1},
        }),
      },
    ];

    for (const testCase of invalidPayloads) {
      await writeFile(filePath, testCase.json, 'utf-8');
      const status = await evaluateHeartbeat({
        targets: [IPV4_TARGET],
        syncIntervalSeconds: 60,
        filePath,
        now: () => nowMs,
      });
      assert.equal(status.healthy, false, testCase.label);
    }
  });

  it('samples the evaluation clock after reading the heartbeat snapshot so a concurrent sync is not misclassified as future-dated', async (t) => {
    const dir = await createTempDir(t);
    const filePath = join(dir, 'heartbeat.json');
    const entryTimeMs = 1_700_000_000_000;
    const publishedTimeMs = entryTimeMs + 1;
    let currentTimeMs = entryTimeMs;

    // Simulate a daemon publishing a fresh heartbeat stamped t+1 right as the
    // probe's async file read runs while wall-clock time advances from t to t+1.
    await writeFile(
      filePath,
      JSON.stringify({targets: {'A:ipv4.ddns.example.com': publishedTimeMs}}),
      'utf-8',
    );

    const statusPromise = evaluateHeartbeat({
      targets: [IPV4_TARGET],
      syncIntervalSeconds: 60,
      filePath,
      now: () => currentTimeMs,
    });
    currentTimeMs = publishedTimeMs;

    assert.deepEqual(await statusPromise, {healthy: true});

    // Positive control: a timestamp genuinely ahead of post-read now() still fails.
    await writeFile(
      filePath,
      JSON.stringify({
        targets: {'A:ipv4.ddns.example.com': publishedTimeMs + 1},
      }),
      'utf-8',
    );
    const genuinelyFuture = await evaluateHeartbeat({
      targets: [IPV4_TARGET],
      syncIntervalSeconds: 60,
      filePath,
      now: () => publishedTimeMs,
    });
    assert.equal(genuinelyFuture.healthy, false);
    assert.match(genuinelyFuture.reason, /future heartbeat timestamp/i);
  });

  it('rejects non-regular files (directories and symlinks) at the heartbeat path', async (t) => {
    const dir = await createTempDir(t);
    const dirTarget = join(dir, 'as-dir');
    await mkdir(dirTarget);

    const dirStatus = await evaluateHeartbeat({
      targets: [IPV4_TARGET],
      syncIntervalSeconds: 60,
      filePath: dirTarget,
      now: () => 1_700_000_000_000,
    });
    assert.equal(dirStatus.healthy, false);

    const realFile = join(dir, 'real-heartbeat.json');
    await writeFile(
      realFile,
      JSON.stringify({targets: {'A:ipv4.ddns.example.com': 1_700_000_000_000}}),
      'utf-8',
    );
    const symlinkPath = join(dir, 'link-heartbeat.json');
    await symlink(realFile, symlinkPath);

    const symlinkStatus = await evaluateHeartbeat({
      targets: [IPV4_TARGET],
      syncIntervalSeconds: 60,
      filePath: symlinkPath,
      now: () => 1_700_000_000_000,
    });
    assert.equal(symlinkStatus.healthy, false);
  });

  it(
    'rejects a FIFO at the heartbeat path without blocking open()',
    {timeout: 2_000},
    async (t) => {
      if (process.platform === 'win32') {
        t.skip('POSIX FIFOs are unavailable on Windows');
        return;
      }

      const dir = await createTempDir(t);
      const fifoPath = join(dir, 'heartbeat.fifo');
      try {
        await execFileAsync('mkfifo', [fifoPath]);
      } catch (error: unknown) {
        if (
          typeof error === 'object' &&
          error !== null &&
          'code' in error &&
          error.code === 'ENOENT'
        ) {
          t.skip('mkfifo command is unavailable');
          return;
        }
        throw error;
      }

      const status = await evaluateHeartbeat({
        targets: [IPV4_TARGET],
        syncIntervalSeconds: 60,
        filePath: fifoPath,
        now: () => 1_700_000_000_000,
      });
      assert.equal(status.healthy, false);
      assert.match(status.reason, /not a regular file/i);
    },
  );

  it('preserves all targets when concurrent recordTargetSuccess calls overlap', async (t) => {
    const dir = await createTempDir(t);
    const filePath = join(dir, 'heartbeat.json');
    const nowMs = 1_700_000_000_000;
    const writer = createHeartbeatWriter({filePath, now: () => nowMs});

    await Promise.all([
      writer.recordTargetSuccess(IPV4_TARGET),
      writer.recordTargetSuccess(IPV6_TARGET),
    ]);

    const status = await evaluateHeartbeat({
      targets: [IPV4_TARGET, IPV6_TARGET],
      syncIntervalSeconds: 60,
      filePath,
      now: () => nowMs,
    });
    assert.deepEqual(status, {healthy: true});
    assert.deepEqual(await readdir(dir), ['heartbeat.json']);
  });

  it('cleans up its temporary file when atomic rename fails', async (t) => {
    const dir = await createTempDir(t);
    // Placing a directory at the destination path causes rename(file, dir) to fail with EISDIR/ENOTDIR.
    const destinationDir = join(dir, 'heartbeat.json');
    await mkdir(destinationDir);

    const writer = createHeartbeatWriter({
      filePath: destinationDir,
      now: () => 1_700_000_000_000,
    });

    await assert.rejects(() => writer.recordTargetSuccess(IPV4_TARGET));

    const entries = await readdir(dir);
    assert.deepEqual(entries, ['heartbeat.json']);
  });

  it('evaluates env-configured targets including @ apex without requiring VULTR_API_KEY_FILE and maps to CLI exit codes', async (t) => {
    const dir = await createTempDir(t);
    const filePath = join(dir, 'heartbeat.json');
    const nowMs = 1_700_000_000_000;
    const writer = createHeartbeatWriter({filePath, now: () => nowMs});

    await writer.recordTargetSuccess({
      type: 'A',
      wireName: '',
      displayName: 'example.com',
    });
    await writer.recordTargetSuccess({
      type: 'AAAA',
      wireName: '',
      displayName: 'example.com',
    });

    const env: NodeJS.ProcessEnv = {
      DOMAIN: 'example.com',
      IPV4_SUBDOMAIN: '@',
      IPV6_SUBDOMAIN: '@',
      DDNS_INTERVAL: '60',
    };

    const healthyStatus = await evaluateHeartbeatFromEnv(env, {
      filePath,
      now: () => nowMs + 180_000,
    });
    assert.deepEqual(healthyStatus, {healthy: true});

    const healthyErrors: string[] = [];
    const healthyExitCode = await runHealthcheck(
      env,
      {filePath, now: () => nowMs + 180_000},
      (message) => healthyErrors.push(message),
    );
    assert.equal(healthyExitCode, 0);
    assert.deepEqual(healthyErrors, []);

    const staleErrors: string[] = [];
    const staleExitCode = await runHealthcheck(
      env,
      {filePath, now: () => nowMs + 180_001},
      (message) => staleErrors.push(message),
    );
    assert.equal(staleExitCode, 1);
    assert.equal(staleErrors.length, 1);
    assert.match(staleErrors[0] ?? '', /example\.com/);

    // Invalid configuration fails closed as exit code 1.
    const invalidEnvErrors: string[] = [];
    const invalidEnvCode = await runHealthcheck(
      {},
      {filePath, now: () => nowMs},
      (message) => invalidEnvErrors.push(message),
    );
    assert.equal(invalidEnvCode, 1);
    assert.match(invalidEnvErrors[0] ?? '', /DOMAIN/);
  });

  it('executes src/healthcheck.ts as a standalone Node CLI entrypoint and exits non-zero when unhealthy', async () => {
    await assert.rejects(
      () =>
        execFileAsync(process.execPath, [HEALTHCHECK_ENTRYPOINT], {
          env: {},
          timeout: 5_000,
        }),
      (error: unknown) => {
        assert.ok(error && typeof error === 'object');
        assert.equal('code' in error && error.code, 1);
        assert.ok(
          'stderr' in error &&
            typeof error.stderr === 'string' &&
            /Unhealthy:.*DOMAIN/.test(error.stderr),
        );
        return true;
      },
    );
  });
});
