import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {parseDDNSInterval, startUpdateLoop} from '../src/scheduler.ts';

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    await Promise.resolve();
  }
}

describe('parseDDNSInterval', () => {
  it('defaults to 600 seconds when DDNS_INTERVAL is unset', () => {
    assert.equal(parseDDNSInterval(undefined), 600);
  });

  it('parses valid positive integer intervals up to the 32-bit timer bound', () => {
    assert.equal(parseDDNSInterval('1'), 1);
    assert.equal(parseDDNSInterval('60'), 60);
    assert.equal(parseDDNSInterval('2147483'), 2147483);
  });

  it('rejects empty, non-integer, non-positive, and timer-overflowing values', () => {
    for (const invalid of [
      '',
      '0',
      '-10',
      'abc',
      '60s',
      '1.5',
      '0x10',
      ' 60',
      '2147484',
    ]) {
      assert.throws(() => parseDDNSInterval(invalid), /DDNS_INTERVAL/);
    }
  });
});

describe('startUpdateLoop', () => {
  it('runs immediately and waits for settlement before scheduling the next run', async (t) => {
    t.mock.timers.enable({apis: ['setTimeout']});
    const pendingRuns: Array<PromiseWithResolvers<void>> = [];

    const loop = startUpdateLoop(
      () => {
        const deferred = Promise.withResolvers<void>();
        pendingRuns.push(deferred);
        return deferred.promise;
      },
      1000,
      () => {
        assert.fail('onError should not be called on successful runs');
      },
    );
    t.after(() => loop.stop());

    assert.equal(pendingRuns.length, 1);

    t.mock.timers.tick(5000);
    await flushMicrotasks();
    assert.equal(pendingRuns.length, 1);

    pendingRuns[0]?.resolve();
    await flushMicrotasks();
    assert.equal(pendingRuns.length, 1);

    t.mock.timers.tick(999);
    await flushMicrotasks();
    assert.equal(pendingRuns.length, 1);

    t.mock.timers.tick(1);
    await flushMicrotasks();
    assert.equal(pendingRuns.length, 2);

    pendingRuns[1]?.resolve();
    await flushMicrotasks();
  });

  it('logs rejections via onError and continues scheduling subsequent runs', async (t) => {
    t.mock.timers.enable({apis: ['setTimeout']});
    const failure = new Error('temporary network outage');
    const errors: unknown[] = [];
    let attempts = 0;

    const loop = startUpdateLoop(
      async () => {
        attempts += 1;
        if (attempts === 1) {
          throw failure;
        }
      },
      1000,
      (error) => {
        errors.push(error);
      },
    );
    t.after(() => loop.stop());

    await flushMicrotasks();
    assert.equal(attempts, 1);
    assert.deepEqual(errors, [failure]);

    t.mock.timers.tick(1000);
    await flushMicrotasks();
    assert.equal(attempts, 2);
    assert.deepEqual(errors, [failure]);
  });

  it('does not schedule another run after stop is called during an in-flight task', async (t) => {
    t.mock.timers.enable({apis: ['setTimeout']});
    const firstRun = Promise.withResolvers<void>();
    let attempts = 0;

    const loop = startUpdateLoop(
      () => {
        attempts += 1;
        return firstRun.promise;
      },
      1000,
      () => {},
    );
    t.after(() => loop.stop());

    assert.equal(attempts, 1);
    loop.stop();

    firstRun.resolve();
    await flushMicrotasks();

    t.mock.timers.tick(10_000);
    await flushMicrotasks();
    assert.equal(attempts, 1);
  });

  it('rejects out-of-range intervalMs', () => {
    for (const invalidMs of [0, -100, Number.NaN, 2_147_483_648]) {
      assert.throws(
        () =>
          startUpdateLoop(
            async () => {},
            invalidMs,
            () => {},
          ),
        RangeError,
      );
    }
  });
});
