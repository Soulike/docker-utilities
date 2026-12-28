import assert from 'node:assert/strict';
import {env} from 'node:process';
import {describe, it} from 'node:test';

import {Address4, Address6} from 'ip-address';

import {IPQuery} from '../src/IPQuery.ts';

describe('Retrieve IP Addresses from Remote', () => {
  it('should return IPv4', async () => {
    const ipv4 = await IPQuery.getIPv4();
    assert.equal(Address4.isValid(ipv4), true);
  });

  it(
    'should return IPv6',
    {
      skip: env['GITHUB_ACTIONS']
        ? 'GitHub Actions does not support IPv6.'
        : false,
    },
    async () => {
      const ipv6 = await IPQuery.getIPv6();
      assert.equal(Address6.isValid(ipv6), true);
    },
  );
});
