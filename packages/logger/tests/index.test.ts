import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {Logger} from '../src/index.ts';

describe('Logger', () => {
  it('should log info level message', (t) => {
    const infoMock = t.mock.method(console, 'info', () => {});
    const message = 'This is a info level message.';

    Logger.info(message);

    assert.equal(infoMock.mock.callCount(), 1);
    const logged = infoMock.mock.calls[0]?.arguments[0];
    assert.ok(typeof logged === 'string');
    assert.ok(logged.includes('INFO'));
    assert.ok(logged.includes(message));
  });

  it('should log error level message and print trace', (t) => {
    const errorMock = t.mock.method(console, 'error', () => {});
    const traceMock = t.mock.method(console, 'trace', () => {});
    const message = 'This is a error level message.';

    Logger.error(message);

    assert.equal(errorMock.mock.callCount(), 1);
    const logged = errorMock.mock.calls[0]?.arguments[0];
    assert.ok(typeof logged === 'string');
    assert.ok(logged.includes('ERROR'));
    assert.ok(logged.includes(message));
    assert.equal(traceMock.mock.callCount(), 1);
  });

  it('should log warning level message', (t) => {
    const warnMock = t.mock.method(console, 'warn', () => {});
    const message = 'This is a warning level message.';

    Logger.warning(message);

    assert.equal(warnMock.mock.callCount(), 1);
    const logged = warnMock.mock.calls[0]?.arguments[0];
    assert.ok(typeof logged === 'string');
    assert.ok(logged.includes('WARNING'));
    assert.ok(logged.includes(message));
  });
});
