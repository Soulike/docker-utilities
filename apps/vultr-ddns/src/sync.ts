import {Resolver} from 'node:dns/promises';
import {readFile} from 'node:fs/promises';
import process from 'node:process';

import {Logger} from 'logger';

import {canonicalizeIp, discoverIp, type RecordType} from './ip.ts';
import {parseDDNSInterval, parsePositiveIntSeconds} from './scheduler.ts';
import {
  createRecord,
  listRecords,
  updateRecord,
  type VultrRecord,
} from './vultr.ts';

const MAX_DNS_TTL_SECONDS = 2_147_483_647;

export interface TargetRecord {
  readonly type: RecordType;
  readonly wireName: string;
  readonly displayName: string;
}

export interface DdnsConfig {
  readonly zone: string;
  readonly apiKey: string;
  readonly syncIntervalSeconds: number;
  readonly recordTtlSeconds: number;
  readonly targets: readonly TargetRecord[];
}

export type SyncStatus = 'created' | 'updated' | 'unchanged' | 'failed';

export interface TargetSyncResult {
  readonly status: SyncStatus;
  readonly target: TargetRecord;
}

export interface SyncOptions {
  readonly fetch?: typeof globalThis.fetch;
  readonly resolveDns?: (
    type: RecordType,
    hostname: string,
    signal?: AbortSignal,
  ) => Promise<readonly string[]>;
  readonly logger?: Pick<typeof Logger, 'info' | 'error'>;
  readonly skipDnsCheck?: boolean;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

function parseTarget(
  envName: 'IPV4_SUBDOMAIN' | 'IPV6_SUBDOMAIN',
  raw: string | undefined,
  type: RecordType,
  zone: string,
): TargetRecord | undefined {
  if (!raw) return undefined;
  if (/\s/.test(raw)) {
    throw new Error(
      `Environment variable ${envName} must not contain whitespace, received "${raw}".`,
    );
  }
  return raw === '@'
    ? {type, wireName: '', displayName: zone}
    : {type, wireName: raw, displayName: `${raw}.${zone}`};
}

export async function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
): Promise<DdnsConfig> {
  const zone = env['DOMAIN'];
  if (!zone || /\s/.test(zone) || zone === '.' || zone === '..') {
    throw new Error(
      'Environment variable DOMAIN must be a valid DNS zone name.',
    );
  }

  const syncIntervalSeconds = parseDDNSInterval(env['DDNS_INTERVAL']);
  const recordTtlSeconds = parsePositiveIntSeconds(
    'DNS_TTL',
    env['DNS_TTL'],
    syncIntervalSeconds,
    MAX_DNS_TTL_SECONDS,
  );

  const targets = [
    parseTarget('IPV4_SUBDOMAIN', env['IPV4_SUBDOMAIN'], 'A', zone),
    parseTarget('IPV6_SUBDOMAIN', env['IPV6_SUBDOMAIN'], 'AAAA', zone),
  ].filter((t): t is TargetRecord => t !== undefined);

  if (targets.length === 0) {
    throw new Error(
      'At least one of IPV4_SUBDOMAIN or IPV6_SUBDOMAIN must be set.',
    );
  }

  const keyFile = env['VULTR_API_KEY_FILE']?.trim();
  if (!keyFile) {
    throw new Error(
      'Environment variable VULTR_API_KEY_FILE is not set properly.',
    );
  }

  const apiKey = (await readFile(keyFile, 'utf-8')).trim();
  if (!apiKey) {
    throw new Error(`API key file "${keyFile}" is empty.`);
  }

  return {zone, apiKey, syncIntervalSeconds, recordTtlSeconds, targets};
}

async function defaultResolveDns(
  type: RecordType,
  hostname: string,
  signal?: AbortSignal,
): Promise<readonly string[]> {
  signal?.throwIfAborted();
  const resolver = new Resolver({timeout: 5_000, tries: 2});
  const onAbort = () => resolver.cancel();
  signal?.addEventListener('abort', onAbort, {once: true});
  try {
    return type === 'A'
      ? await resolver.resolve4(hostname)
      : await resolver.resolve6(hostname);
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}

export async function syncOnce(
  config: DdnsConfig,
  options: SyncOptions = {},
): Promise<readonly TargetSyncResult[]> {
  const logger = options.logger ?? Logger;
  const resolveDns = options.resolveDns ?? defaultResolveDns;
  const {signal} = options;
  const reqOpts = {
    ...(options.fetch ? {fetch: options.fetch} : {}),
    ...(signal ? {signal} : {}),
    ...(options.timeoutMs !== undefined ? {timeoutMs: options.timeoutMs} : {}),
  };

  type Pending = {
    readonly target: TargetRecord;
    readonly address: string;
    readonly canonical: string;
  };

  const results = new Map<TargetRecord, TargetSyncResult>();
  const pending: Pending[] = [];

  for (const target of config.targets) {
    signal?.throwIfAborted();
    try {
      const {address, canonical} = await discoverIp(target.type, reqOpts);

      if (!options.skipDnsCheck) {
        try {
          const dnsIps = await resolveDns(
            target.type,
            target.displayName,
            signal,
          );
          if (
            dnsIps.length === 1 &&
            dnsIps[0] !== undefined &&
            canonicalizeIp(target.type, dnsIps[0]) === canonical
          ) {
            results.set(target, {status: 'unchanged', target});
            continue;
          }
        } catch (error: unknown) {
          if (signal?.aborted) throw signal.reason ?? error;
        }
      }

      pending.push({target, address, canonical});
    } catch (error: unknown) {
      if (signal?.aborted) throw signal.reason ?? error;
      logger.error(
        `Failed to sync DNS ${target.type} record for ${target.displayName}.`,
        error,
      );
      results.set(target, {status: 'failed', target});
    }
  }

  if (pending.length > 0) {
    let zoneRecords: readonly VultrRecord[] | undefined;
    try {
      zoneRecords = await listRecords(config.apiKey, config.zone, reqOpts);
    } catch (error: unknown) {
      if (signal?.aborted) throw signal.reason ?? error;
      for (const {target} of pending) {
        logger.error(
          `Failed to sync DNS ${target.type} record for ${target.displayName}.`,
          error,
        );
        results.set(target, {status: 'failed', target});
      }
    }

    if (zoneRecords !== undefined) {
      for (const {target, address, canonical} of pending) {
        signal?.throwIfAborted();
        try {
          const matches = zoneRecords.filter(
            (r) =>
              r.name.toLowerCase() === target.wireName.toLowerCase() &&
              r.type.toUpperCase() === target.type,
          );

          if (matches.length === 0) {
            await createRecord(
              config.apiKey,
              config.zone,
              {
                type: target.type,
                name: target.wireName,
                data: address,
                ttl: config.recordTtlSeconds,
              },
              reqOpts,
            );
            logger.info(
              `Created DNS ${target.type} record for ${target.displayName} with ${address} (TTL ${config.recordTtlSeconds}s).`,
            );
            results.set(target, {status: 'created', target});
          } else if (matches.length > 1) {
            throw new Error(
              `Found ${matches.length} duplicate DNS ${target.type} records for ${target.displayName}.`,
            );
          } else {
            const [existing] = matches;
            if (existing === undefined) continue;
            if (
              canonicalizeIp(target.type, existing.data) === canonical &&
              existing.ttl === config.recordTtlSeconds
            ) {
              results.set(target, {status: 'unchanged', target});
            } else {
              await updateRecord(
                config.apiKey,
                config.zone,
                existing.id,
                {
                  name: target.wireName,
                  data: address,
                  ttl: config.recordTtlSeconds,
                },
                reqOpts,
              );
              logger.info(
                `Updated DNS ${target.type} record for ${target.displayName} to ${address} (TTL ${config.recordTtlSeconds}s).`,
              );
              results.set(target, {status: 'updated', target});
            }
          }
        } catch (error: unknown) {
          if (signal?.aborted) throw signal.reason ?? error;
          logger.error(
            `Failed to sync DNS ${target.type} record for ${target.displayName}.`,
            error,
          );
          results.set(target, {status: 'failed', target});
        }
      }
    }
  }

  return config.targets.map(
    (target) => results.get(target) ?? {status: 'failed', target},
  );
}
