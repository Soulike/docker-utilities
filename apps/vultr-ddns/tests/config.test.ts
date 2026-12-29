import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {describe, it} from 'node:test';

import {
  getTargetRecordKey,
  loadConfig,
  parseTargetConfig,
} from '../src/config.ts';

async function createTempApiKeyFile(
  t: {after(fn: () => Promise<void> | void): void},
  contents: string,
): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'vultr-ddns-config-'));
  t.after(async () => {
    await rm(dir, {recursive: true, force: true});
  });
  const filePath = join(dir, 'api-key');
  await writeFile(filePath, contents, 'utf-8');
  return filePath;
}

describe('loadConfig', () => {
  it('loads valid single-zone configuration and falls back DNS_TTL to DDNS_INTERVAL when unset', async (t) => {
    const apiKeyFile = await createTempApiKeyFile(t, '  secret-vultr-key\n');

    const config = await loadConfig({
      DOMAIN: 'example.com',
      IPV4_SUBDOMAIN: 'ipv4.ddns',
      IPV6_SUBDOMAIN: 'ipv6.ddns',
      VULTR_API_KEY_FILE: apiKeyFile,
      DDNS_INTERVAL: '120',
    });

    assert.deepEqual(config, {
      zone: 'example.com',
      apiKey: 'secret-vultr-key',
      syncIntervalSeconds: 120,
      recordTtlSeconds: 120,
      targets: [
        {
          type: 'A',
          wireName: 'ipv4.ddns',
          displayName: 'ipv4.ddns.example.com',
        },
        {
          type: 'AAAA',
          wireName: 'ipv6.ddns',
          displayName: 'ipv6.ddns.example.com',
        },
      ],
    });
  });

  it('defaults DDNS_INTERVAL and DNS_TTL to 600 seconds when both are unset', async (t) => {
    const apiKeyFile = await createTempApiKeyFile(t, 'api-key');

    const config = await loadConfig({
      DOMAIN: 'example.com',
      IPV4_SUBDOMAIN: 'home',
      VULTR_API_KEY_FILE: apiKeyFile,
    });

    assert.equal(config.syncIntervalSeconds, 600);
    assert.equal(config.recordTtlSeconds, 600);
    assert.deepEqual(config.targets, [
      {type: 'A', wireName: 'home', displayName: 'home.example.com'},
    ]);
  });

  it('parses explicit DNS_TTL independently of DDNS_INTERVAL', async (t) => {
    const apiKeyFile = await createTempApiKeyFile(t, 'api-key');

    const config = await loadConfig({
      DOMAIN: 'example.com',
      IPV4_SUBDOMAIN: 'home',
      VULTR_API_KEY_FILE: apiKeyFile,
      DDNS_INTERVAL: '60',
      DNS_TTL: '2147483647',
    });

    assert.equal(config.syncIntervalSeconds, 60);
    assert.equal(config.recordTtlSeconds, 2_147_483_647);
  });

  it('normalizes @ apex targets to empty wire name and bare zone display name', async (t) => {
    const apiKeyFile = await createTempApiKeyFile(t, 'api-key');

    const config = await loadConfig({
      DOMAIN: 'example.com',
      IPV4_SUBDOMAIN: '@',
      IPV6_SUBDOMAIN: '@',
      VULTR_API_KEY_FILE: apiKeyFile,
    });

    assert.deepEqual(config.targets, [
      {type: 'A', wireName: '', displayName: 'example.com'},
      {type: 'AAAA', wireName: '', displayName: 'example.com'},
    ]);
  });

  it('rejects invalid, non-positive, non-integer, and overflowing DNS_TTL values', async (t) => {
    const apiKeyFile = await createTempApiKeyFile(t, 'api-key');

    for (const invalid of [
      '',
      '0',
      '-30',
      'abc',
      '300s',
      '1.5',
      '0x10',
      ' 300',
      '2147483648',
      '99999999999999999999',
    ]) {
      await assert.rejects(
        () =>
          loadConfig({
            DOMAIN: 'example.com',
            IPV4_SUBDOMAIN: 'home',
            VULTR_API_KEY_FILE: apiKeyFile,
            DNS_TTL: invalid,
          }),
        /DNS_TTL/,
      );
    }
  });

  it('rejects missing, whitespace-invalid, or dot-segment DOMAIN', async (t) => {
    const apiKeyFile = await createTempApiKeyFile(t, 'api-key');

    for (const invalid of [undefined, '', '   ', 'example .com', '.', '..']) {
      const env: NodeJS.ProcessEnv = {
        IPV4_SUBDOMAIN: 'home',
        VULTR_API_KEY_FILE: apiKeyFile,
      };
      if (invalid !== undefined) {
        env['DOMAIN'] = invalid;
      }
      await assert.rejects(() => loadConfig(env), /DOMAIN/);
    }
  });

  it('rejects configuration when neither IPv4 nor IPv6 target is configured', async (t) => {
    const apiKeyFile = await createTempApiKeyFile(t, 'api-key');

    await assert.rejects(
      () =>
        loadConfig({
          DOMAIN: 'example.com',
          VULTR_API_KEY_FILE: apiKeyFile,
        }),
      /IPV4_SUBDOMAIN.*IPV6_SUBDOMAIN/,
    );

    await assert.rejects(
      () =>
        loadConfig({
          DOMAIN: 'example.com',
          IPV4_SUBDOMAIN: '',
          IPV6_SUBDOMAIN: '',
          VULTR_API_KEY_FILE: apiKeyFile,
        }),
      /IPV4_SUBDOMAIN.*IPV6_SUBDOMAIN/,
    );
  });

  it('rejects target names containing whitespace', async (t) => {
    const apiKeyFile = await createTempApiKeyFile(t, 'api-key');

    await assert.rejects(
      () =>
        loadConfig({
          DOMAIN: 'example.com',
          IPV4_SUBDOMAIN: '   ',
          VULTR_API_KEY_FILE: apiKeyFile,
        }),
      /IPV4_SUBDOMAIN/,
    );

    await assert.rejects(
      () =>
        loadConfig({
          DOMAIN: 'example.com',
          IPV6_SUBDOMAIN: 'bad name',
          VULTR_API_KEY_FILE: apiKeyFile,
        }),
      /IPV6_SUBDOMAIN/,
    );
  });

  it('rejects missing, unreadable, or empty VULTR_API_KEY_FILE', async (t) => {
    await assert.rejects(
      () =>
        loadConfig({
          DOMAIN: 'example.com',
          IPV4_SUBDOMAIN: 'home',
        }),
      /VULTR_API_KEY_FILE/,
    );

    await assert.rejects(
      () =>
        loadConfig({
          DOMAIN: 'example.com',
          IPV4_SUBDOMAIN: 'home',
          VULTR_API_KEY_FILE: '/nonexistent/vultr-ddns-missing-key',
        }),
      /VULTR_API_KEY_FILE/,
    );

    const emptyKeyFile = await createTempApiKeyFile(t, '  \n\t  ');
    await assert.rejects(
      () =>
        loadConfig({
          DOMAIN: 'example.com',
          IPV4_SUBDOMAIN: 'home',
          VULTR_API_KEY_FILE: emptyKeyFile,
        }),
      /VULTR_API_KEY_FILE/,
    );
  });
});

describe('parseTargetConfig', () => {
  it('parses zone, targets (including @ apex), and DDNS_INTERVAL without requiring VULTR_API_KEY_FILE', () => {
    const config = parseTargetConfig({
      DOMAIN: 'example.com',
      IPV4_SUBDOMAIN: '@',
      IPV6_SUBDOMAIN: 'ipv6.ddns',
      DDNS_INTERVAL: '45',
    });

    assert.deepEqual(config, {
      zone: 'example.com',
      syncIntervalSeconds: 45,
      targets: [
        {type: 'A', wireName: '', displayName: 'example.com'},
        {
          type: 'AAAA',
          wireName: 'ipv6.ddns',
          displayName: 'ipv6.ddns.example.com',
        },
      ],
    });
    assert.deepEqual(config.targets.map(getTargetRecordKey), [
      'A:example.com',
      'AAAA:ipv6.ddns.example.com',
    ]);
  });
});
