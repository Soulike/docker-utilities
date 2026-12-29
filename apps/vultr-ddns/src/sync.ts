import {Resolver} from 'node:dns/promises';
import {readFile} from 'node:fs/promises';
import process from 'node:process';

import {Logger} from 'logger';

import {IpDiscovery, ipDiscovery, type RecordType} from './ip.ts';
import {parseDDNSInterval, parsePositiveIntSeconds} from './scheduler.ts';
import {VultrDnsClient, type VultrRecord} from './vultr.ts';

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

export type DnsLookup = (
  type: RecordType,
  hostname: string,
  signal?: AbortSignal,
) => Promise<readonly string[]>;

export interface DdnsUpdaterOptions {
  readonly fetch?: typeof globalThis.fetch;
  readonly timeoutMs?: number;
  readonly resolveDns?: DnsLookup;
  readonly logger?: Pick<typeof Logger, 'info' | 'error'>;
  readonly ipDiscovery?: IpDiscovery;
  readonly vultrClient?: VultrDnsClient;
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

  const keyFile = env['VULTR_API_KEY_FILE'];
  if (!keyFile || keyFile.trim().length === 0) {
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

export class DdnsUpdater {
  private readonly config: DdnsConfig;
  private readonly ipDiscovery: IpDiscovery;
  private readonly vultrClient: VultrDnsClient;
  private readonly resolveDns: DnsLookup;
  private readonly logger: Pick<typeof Logger, 'info' | 'error'>;
  private readonly reconciledTargets = new Set<string>();

  public constructor(config: DdnsConfig, options: DdnsUpdaterOptions = {}) {
    const clientOpts = {
      ...(options.fetch ? {fetch: options.fetch} : {}),
      ...(options.timeoutMs !== undefined
        ? {timeoutMs: options.timeoutMs}
        : {}),
    };
    this.config = config;
    this.ipDiscovery =
      options.ipDiscovery ??
      (options.fetch || options.timeoutMs !== undefined
        ? new IpDiscovery(clientOpts)
        : ipDiscovery);
    this.vultrClient =
      options.vultrClient ?? new VultrDnsClient(config.apiKey, clientOpts);
    this.resolveDns = options.resolveDns ?? DdnsUpdater.defaultResolveDns;
    this.logger = options.logger ?? Logger;
  }

  public async syncOnce(
    signal?: AbortSignal,
  ): Promise<readonly TargetSyncResult[]> {
    type Pending = {
      readonly target: TargetRecord;
      readonly address: string;
      readonly canonical: string;
    };

    const results = new Map<TargetRecord, TargetSyncResult>();
    const pending: Pending[] = [];

    for (const target of this.config.targets) {
      signal?.throwIfAborted();
      try {
        const {address, canonical} = await this.ipDiscovery.discover(
          target.type,
          signal,
        );

        const targetKey = `${target.type}:${target.displayName}`;
        if (
          this.reconciledTargets.has(targetKey) &&
          (await this.isDnsUpToDate(target, canonical, signal))
        ) {
          results.set(target, {status: 'unchanged', target});
          continue;
        }

        pending.push({target, address, canonical});
      } catch (error: unknown) {
        if (signal?.aborted) throw signal.reason ?? error;
        this.logger.error(
          `Failed to sync DNS ${target.type} record for ${target.displayName}.`,
          error,
        );
        results.set(target, {status: 'failed', target});
      }
    }

    if (pending.length > 0) {
      let zoneRecords: readonly VultrRecord[] | undefined;
      try {
        zoneRecords = await this.vultrClient.listRecords(
          this.config.zone,
          signal,
        );
      } catch (error: unknown) {
        if (signal?.aborted) throw signal.reason ?? error;
        for (const {target} of pending) {
          this.logger.error(
            `Failed to sync DNS ${target.type} record for ${target.displayName}.`,
            error,
          );
          results.set(target, {status: 'failed', target});
        }
      }

      if (zoneRecords !== undefined) {
        for (const item of pending) {
          signal?.throwIfAborted();
          try {
            const status = await this.reconcileTarget(
              item.target,
              item.address,
              item.canonical,
              zoneRecords,
              signal,
            );
            this.reconciledTargets.add(
              `${item.target.type}:${item.target.displayName}`,
            );
            results.set(item.target, {status, target: item.target});
          } catch (error: unknown) {
            if (signal?.aborted) throw signal.reason ?? error;
            this.logger.error(
              `Failed to sync DNS ${item.target.type} record for ${item.target.displayName}.`,
              error,
            );
            results.set(item.target, {status: 'failed', target: item.target});
          }
        }
      }
    }

    return this.config.targets.map(
      (target) => results.get(target) ?? {status: 'failed', target},
    );
  }

  private async isDnsUpToDate(
    target: TargetRecord,
    canonical: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    try {
      const dnsIps = await this.resolveDns(
        target.type,
        target.displayName,
        signal,
      );
      return (
        dnsIps.length === 1 &&
        dnsIps[0] !== undefined &&
        IpDiscovery.canonicalize(target.type, dnsIps[0]) === canonical
      );
    } catch (error: unknown) {
      if (signal?.aborted) throw signal.reason ?? error;
      return false;
    }
  }

  private async reconcileTarget(
    target: TargetRecord,
    address: string,
    canonical: string,
    zoneRecords: readonly VultrRecord[],
    signal?: AbortSignal,
  ): Promise<'created' | 'updated' | 'unchanged'> {
    const matches = zoneRecords.filter(
      (r) =>
        r.name.toLowerCase() === target.wireName.toLowerCase() &&
        r.type.toUpperCase() === target.type,
    );

    if (matches.length === 0) {
      await this.vultrClient.createRecord(
        this.config.zone,
        {
          type: target.type,
          name: target.wireName,
          data: address,
          ttl: this.config.recordTtlSeconds,
        },
        signal,
      );
      this.logger.info(
        `Created DNS ${target.type} record for ${target.displayName} with ${address} (TTL ${this.config.recordTtlSeconds}s).`,
      );
      return 'created';
    }

    if (matches.length > 1) {
      throw new Error(
        `Found ${matches.length} duplicate DNS ${target.type} records for ${target.displayName}.`,
      );
    }

    const [existing] = matches;
    if (existing === undefined) {
      throw new Error(
        `Missing DNS ${target.type} record for ${target.displayName}.`,
      );
    }
    if (
      IpDiscovery.canonicalize(target.type, existing.data) === canonical &&
      existing.ttl === this.config.recordTtlSeconds
    ) {
      return 'unchanged';
    }

    await this.vultrClient.updateRecord(
      this.config.zone,
      existing.id,
      {
        name: target.wireName,
        data: address,
        ttl: this.config.recordTtlSeconds,
      },
      signal,
    );
    this.logger.info(
      `Updated DNS ${target.type} record for ${target.displayName} to ${address} (TTL ${this.config.recordTtlSeconds}s).`,
    );
    return 'updated';
  }

  private static async defaultResolveDns(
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
}
