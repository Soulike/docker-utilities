import assert from 'node:assert/strict';
import {env} from 'node:process';
import {after, before, describe, it} from 'node:test';

import {DNSConfigurator} from '../src/DNSConfigurator.ts';

describe('DNSConfigurator', () => {
  let dnsConfigurator: DNSConfigurator | undefined;

  before(() => {
    const apiKey = env['VULTR_API_KEY'];
    assert.ok(
      apiKey,
      'Vultr API Key is not set as environment variable VULTR_API_KEY',
    );
    dnsConfigurator = new DNSConfigurator(apiKey, 'soulike.tech', 'test.ddns');
  });

  after(async () => {
    if (dnsConfigurator === undefined) {
      return;
    }
    await Promise.all([
      dnsConfigurator.setIPv4('127.0.0.1', 300),
      dnsConfigurator.setIPv6('::1', 300),
    ]);
  });

  it('should set IPv4', async () => {
    assert.ok(dnsConfigurator);
    const ip = '192.168.123.45';
    await dnsConfigurator.setIPv4(ip, 300);
    const ipv4OnDNSServer = await dnsConfigurator.getIPv4();
    assert.equal(ipv4OnDNSServer, ip);
  });

  it('should set IPv6', async () => {
    assert.ok(dnsConfigurator);
    const ip = '8440:89aa:a063:8dd0:cb2b:a67c:60c0:85d3';
    await dnsConfigurator.setIPv6(ip, 300);
    const ipv6OnDNSServer = await dnsConfigurator.getIPv6();
    assert.equal(ipv6OnDNSServer, ip);
  });
});
