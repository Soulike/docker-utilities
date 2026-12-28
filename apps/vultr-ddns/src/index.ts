import * as assert from 'node:assert';
import process, {env} from 'node:process';
import {inspect} from 'node:util';

import {Logger} from 'logger';

import {DNSConfigurator} from './DNSConfigurator.ts';
import {IPQuery} from './IPQuery.ts';
import {
  parseDDNSInterval,
  startUpdateLoop,
  type UpdateLoopHandle,
} from './scheduler.ts';
import {VultrAPI} from './VultrAPI.ts';

const DOMAIN = env['DOMAIN'];
const IPV4_SUBDOMAIN = env['IPV4_SUBDOMAIN'];
const IPV6_SUBDOMAIN = env['IPV6_SUBDOMAIN'];
const TTL = parseDDNSInterval(env['DDNS_INTERVAL']);

assert.ok(DOMAIN, 'Environment variable DOMAIN is not set properly.');
assert.ok(
  IPV4_SUBDOMAIN || IPV6_SUBDOMAIN,
  'Both environment variable IPV4_SUBDOMAIN and IPV6_SUBDOMAIN are not set properly.',
);

const API_KEY = VultrAPI.getAPIKey();
const loops: UpdateLoopHandle[] = [];

if (IPV4_SUBDOMAIN) {
  const dnsConfigurator = new DNSConfigurator(API_KEY, DOMAIN, IPV4_SUBDOMAIN);
  loops.push(
    startUpdateLoop(
      async () => {
        const address = await IPQuery.getIPv4();
        await dnsConfigurator.setIPv4(address, TTL);
        Logger.info(
          `DNS A record of ${IPV4_SUBDOMAIN}.${DOMAIN} is updated to ${address}.`,
        );
      },
      TTL * 1000,
      (error) => {
        Logger.error(
          `Failed to update DNS A record of ${IPV4_SUBDOMAIN}.${DOMAIN}: ${inspect(error, {depth: 4})}`,
        );
      },
    ),
  );
}

if (IPV6_SUBDOMAIN) {
  const dnsConfigurator = new DNSConfigurator(API_KEY, DOMAIN, IPV6_SUBDOMAIN);
  loops.push(
    startUpdateLoop(
      async () => {
        const address = await IPQuery.getIPv6();
        await dnsConfigurator.setIPv6(address, TTL);
        Logger.info(
          `DNS AAAA record of ${IPV6_SUBDOMAIN}.${DOMAIN} is updated to ${address}.`,
        );
      },
      TTL * 1000,
      (error) => {
        Logger.error(
          `Failed to update DNS AAAA record of ${IPV6_SUBDOMAIN}.${DOMAIN}: ${inspect(error, {depth: 4})}`,
        );
      },
    ),
  );
}

const shutdown = () => {
  process.off('SIGINT', shutdown);
  process.off('SIGTERM', shutdown);
  for (const loop of loops) {
    loop.stop();
  }
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
