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

  it('passes an active AbortSignal to each run and aborts it immediately on stop without invoking onError', async (t) => {
    t.mock.timers.enable({apis: ['setTimeout']});
    const receivedSignals: AbortSignal[] = [];
    const errors: unknown[] = [];
    const abortObserved = Promise.withResolvers<unknown>();
    t.after(() => abortObserved.resolve(undefined));

    let attempts = 0;
    const loop = startUpdateLoop(
      async (signal) => {
        attempts += 1;
        receivedSignals.push(signal);
        assert.equal(signal.aborted, false);
        if (attempts === 1) {
          return;
        }
        await new Promise<void>((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => {
              abortObserved.resolve(signal.reason);
              reject(signal.reason);
            },
            {once: true},
          );
        });
      },
      1000,
      (error) => {
        errors.push(error);
      },
    );
    t.after(() => loop.stop());

    await flushMicrotasks();
    assert.equal(attempts, 1);
    assert.equal(receivedSignals[0]?.aborted, false);

    t.mock.timers.tick(1000);
    await flushMicrotasks();
    assert.equal(attempts, 2);

    const activeSignal = receivedSignals[1];
    assert.ok(activeSignal);
    assert.equal(activeSignal.aborted, false);

    loop.stop();
    assert.equal(activeSignal.aborted, true);
    assert.ok(activeSignal.reason instanceof DOMException);
    assert.equal(activeSignal.reason.name, 'AbortError');

    const reason = await abortObserved.promise;
    assert.equal(reason, activeSignal.reason);
    await flushMicrotasks();

    // Calling stop() again is idempotent.
    loop.stop();

    t.mock.timers.tick(10_000);
    await flushMicrotasks();
    assert.equal(attempts, 2);
    assert.deepEqual(errors, []);
  });

  it('distinguishes shutdown cancellation from operational errors including non-shutdown AbortErrors', async (t) => {
    t.mock.timers.enable({apis: ['setTimeout']});
    const unexpectedAbort = new DOMException(
      'inner request aborted',
      'AbortError',
    );
    const cleanupFailure = new Error('cleanup failed during shutdown');
    const errors: unknown[] = [];
    const secondRun = Promise.withResolvers<void>();
    const thirdRun = Promise.withResolvers<void>();
    t.after(() => {
      secondRun.resolve();
      thirdRun.resolve();
    });

    let attempts = 0;
    const loop1 = startUpdateLoop(
      async (signal) => {
        attempts += 1;
        if (attempts === 1) {
          // Loop is still running, so an AbortError from inside the task is an operational error.
          throw unexpectedAbort;
        }
        await secondRun.promise;
        // Simulate a Node fs/timers AbortError wrapping signal.reason as cause.
        throw Object.assign(new Error('The operation was aborted'), {
          name: 'AbortError',
          cause: signal.reason,
        });
      },
      1000,
      (error) => {
        errors.push(error);
      },
    );
    t.after(() => loop1.stop());

    await flushMicrotasks();
    assert.deepEqual(errors, [unexpectedAbort]);

    t.mock.timers.tick(1000);
    await flushMicrotasks();
    loop1.stop();
    secondRun.resolve();
    await flushMicrotasks();
    assert.deepEqual(errors, [unexpectedAbort]);

    // A non-abort operational failure occurring after stop() is still reported to onError.
    const loop2Errors: unknown[] = [];
    const loop2 = startUpdateLoop(
      async () => {
        await thirdRun.promise;
        throw cleanupFailure;
      },
      1000,
      (error) => {
        loop2Errors.push(error);
      },
    );
    t.after(() => loop2.stop());

    loop2.stop();
    thirdRun.resolve();
    await flushMicrotasks();
    assert.deepEqual(loop2Errors, [cleanupFailure]);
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
