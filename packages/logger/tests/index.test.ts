import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {Logger} from '../src/index.ts';

function extractTimestamp(logged: string): string {
  const start = logged.indexOf('][') + 2;
  const end = logged.indexOf(']', start);
  assert.ok(start > 1 && end > start, `Missing timestamp in "${logged}"`);
  return logged.slice(start, end);
}

describe('Logger', () => {
  it('should log info level message', (t) => {
    const infoMock = t.mock.method(console, 'info', () => {});
    const message = 'This is a info level message.';

    Logger.info(message);

    assert.equal(infoMock.mock.callCount(), 1);
    const logged = infoMock.mock.calls[0]?.arguments[0];
    assert.ok(typeof logged === 'string');
    assert.ok(logged.includes('[INFO]'));
    assert.ok(logged.includes(message));
    const timestamp = extractTimestamp(logged);
    assert.ok(timestamp.endsWith('Z'));
    assert.ok(!Number.isNaN(Date.parse(timestamp)));
  });

  it('should log error level message without printing trace', (t) => {
    const errorMock = t.mock.method(console, 'error', () => {});
    const traceMock = t.mock.method(console, 'trace', () => {});
    const message = 'This is a error level message.';

    Logger.error(message);

    assert.equal(errorMock.mock.callCount(), 1);
    const call = errorMock.mock.calls[0];
    assert.ok(call !== undefined);
    assert.equal(call.arguments.length, 1);
    const [logged] = call.arguments;
    assert.ok(typeof logged === 'string');
    const timestamp = extractTimestamp(logged);
    assert.ok(timestamp.endsWith('Z'));
    assert.ok(!Number.isNaN(Date.parse(timestamp)));
    assert.equal(logged, `[ERROR][${timestamp}] ${message}`);
    assert.equal(traceMock.mock.callCount(), 0);
  });

  it('should log error level message with error object without printing trace', (t) => {
    const errorMock = t.mock.method(console, 'error', () => {});
    const traceMock = t.mock.method(console, 'trace', () => {});
    const message = 'Failed to reach upstream.';
    const cause = new Error('ECONNREFUSED');

    Logger.error(message, cause);

    assert.equal(errorMock.mock.callCount(), 1);
    const call = errorMock.mock.calls[0];
    assert.ok(call !== undefined);
    assert.equal(call.arguments.length, 2);
    const [logged, loggedError] = call.arguments;
    assert.ok(typeof logged === 'string');
    const timestamp = extractTimestamp(logged);
    assert.ok(timestamp.endsWith('Z'));
    assert.ok(!Number.isNaN(Date.parse(timestamp)));
    assert.equal(logged, `[ERROR][${timestamp}] ${message}`);
    assert.equal(loggedError, cause);
    assert.equal(traceMock.mock.callCount(), 0);
  });

  it('should log warning level message', (t) => {
    const warnMock = t.mock.method(console, 'warn', () => {});
    const message = 'This is a warning level message.';

    Logger.warning(message);

    assert.equal(warnMock.mock.callCount(), 1);
    const logged = warnMock.mock.calls[0]?.arguments[0];
    assert.ok(typeof logged === 'string');
    assert.ok(logged.includes('[WARNING]'));
    assert.ok(logged.includes(message));
  });
});
