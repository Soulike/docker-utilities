import {Resolver} from 'node:dns/promises';

import {Logger} from 'logger';

import {
  type DdnsConfig,
  getTargetRecordKey,
  type TargetRecord,
} from './config.ts';
import {
  createHeartbeatWriter,
  DEFAULT_HEARTBEAT_FILE_PATH,
} from './heartbeat.ts';
import {composeAbortSignal, DEFAULT_REQUEST_TIMEOUT_MS} from './http.ts';
import {canonicalizeIpAddress} from './ipAddress.ts';
import {fetchObservedIp, type ObservedIpResult} from './observedIp.ts';
import {createVultrDnsClient, type VultrDnsRecord} from './vultrDnsClient.ts';

export interface SyncLogger {
  info(message: string): void;
  error(message: string, error?: unknown): void;
}

export interface DnsResolver {
  resolve4(hostname: string, signal: AbortSignal): Promise<readonly string[]>;
  resolve6(hostname: string, signal: AbortSignal): Promise<readonly string[]>;
}

export function createCancellableDnsResolver(
  servers?: readonly string[],
): DnsResolver {
  async function runLookup(
    lookup: (resolver: Resolver) => Promise<readonly string[]>,
    signal: AbortSignal,
  ): Promise<readonly string[]> {
    signal.throwIfAborted();
    const resolver = new Resolver();
    if (servers !== undefined) {
      resolver.setServers([...servers]);
    }
    const onAbort = () => {
      resolver.cancel();
    };
    signal.addEventListener('abort', onAbort, {once: true});
    try {
      return await lookup(resolver);
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  return {
    resolve4(hostname, signal) {
      return runLookup((resolver) => resolver.resolve4(hostname), signal);
    },
    resolve6(hostname, signal) {
      return runLookup((resolver) => resolver.resolve6(hostname), signal);
    },
  };
}

const defaultDnsResolver: DnsResolver = createCancellableDnsResolver();

export interface DdnsSyncRunnerDependencies {
  readonly fetch?: typeof globalThis.fetch;
  readonly dnsResolver?: DnsResolver;
  readonly logger?: SyncLogger;
  readonly requestTimeoutMs?: number;
  readonly heartbeatFilePath?: string;
  readonly now?: () => number;
}

export type TargetSyncOutcome =
  | {
      readonly status: 'created' | 'updated' | 'unchanged';
      readonly target: TargetRecord;
      readonly address: string;
      readonly ttl: number;
    }
  | {
      readonly status: 'failed';
      readonly target: TargetRecord;
      readonly error: unknown;
    };

export interface SyncOnceOptions {
  readonly signal?: AbortSignal;
}

export interface DdnsSyncRunner {
  syncOnce(options?: SyncOnceOptions): Promise<readonly TargetSyncOutcome[]>;
}

type NeedsVultrStep = {
  readonly status: 'needs-vultr';
  readonly target: TargetRecord;
  readonly address: string;
  readonly canonicalAddress: string;
};

type TargetSyncStep =
  | {
      readonly status: 'dns-matched';
      readonly target: TargetRecord;
      readonly address: string;
    }
  | NeedsVultrStep
  | {
      readonly status: 'failed';
      readonly target: TargetRecord;
      readonly error: unknown;
    };

type ZoneListingState =
  | {readonly status: 'skipped'}
  | {readonly status: 'loaded'; readonly records: readonly VultrDnsRecord[]}
  | {readonly status: 'failed'; readonly error: unknown};

function lookupDnsRecords(
  resolver: DnsResolver,
  target: TargetRecord,
  signal: AbortSignal,
): Promise<readonly string[]> {
  switch (target.type) {
    case 'A':
      return resolver.resolve4(target.displayName, signal);
    case 'AAAA':
      return resolver.resolve6(target.displayName, signal);
  }
}

async function resolveTargetDns(
  resolver: DnsResolver,
  target: TargetRecord,
  timeoutMs: number,
  callerSignal: AbortSignal | undefined,
): Promise<readonly string[]> {
  callerSignal?.throwIfAborted();
  const lookupSignal = composeAbortSignal(timeoutMs, callerSignal);
  const lookupPromise = lookupDnsRecords(resolver, target, lookupSignal);

  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      reject(
        lookupSignal.reason ??
          new DOMException('The operation was aborted.', 'AbortError'),
      );
    };
    if (lookupSignal.aborted) {
      onAbort();
      return;
    }
    lookupSignal.addEventListener('abort', onAbort, {once: true});
  });

  try {
    const result = await Promise.race([lookupPromise, abortPromise]);
    lookupSignal.throwIfAborted();
    return result;
  } catch (error: unknown) {
    if (lookupSignal.aborted) {
      void lookupPromise.catch(() => undefined);
      if (callerSignal?.aborted) {
        throw callerSignal.reason ?? error;
      }
      throw lookupSignal.reason ?? error;
    }
    throw error;
  } finally {
    if (onAbort !== undefined) {
      lookupSignal.removeEventListener('abort', onAbort);
    }
  }
}

export function createDdnsSyncRunner(
  config: DdnsConfig,
  dependencies: DdnsSyncRunnerDependencies = {},
): DdnsSyncRunner {
  const fetchFn = dependencies.fetch ?? globalThis.fetch;
  const dnsResolver = dependencies.dnsResolver ?? defaultDnsResolver;
  const logger = dependencies.logger ?? Logger;
  const requestTimeoutMs =
    dependencies.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const heartbeatFilePath =
    dependencies.heartbeatFilePath ?? DEFAULT_HEARTBEAT_FILE_PATH;
  const heartbeatWriter = createHeartbeatWriter({
    filePath: heartbeatFilePath,
    ...(dependencies.now !== undefined ? {now: dependencies.now} : {}),
  });
  const vultrClient = createVultrDnsClient({
    apiKey: config.apiKey,
    fetch: fetchFn,
    requestTimeoutMs,
  });
  const startupReconciledTargets = new Set<string>();

  function logOutcome(outcome: TargetSyncOutcome): void {
    switch (outcome.status) {
      case 'created':
        logger.info(
          `Created DNS ${outcome.target.type} record for ${outcome.target.displayName} with ${outcome.address} (TTL ${outcome.ttl}s).`,
        );
        break;
      case 'updated':
        logger.info(
          `Updated DNS ${outcome.target.type} record for ${outcome.target.displayName} to ${outcome.address} (TTL ${outcome.ttl}s).`,
        );
        break;
      case 'unchanged':
        break;
      case 'failed':
        logger.error(
          `Failed to synchronize DNS ${outcome.target.type} record for ${outcome.target.displayName}.`,
          outcome.error,
        );
        break;
    }
  }

  async function doesDnsMatchObservedIp(
    target: TargetRecord,
    canonicalAddress: string,
    signal: AbortSignal | undefined,
  ): Promise<boolean> {
    let addresses: readonly string[];
    try {
      addresses = await resolveTargetDns(
        dnsResolver,
        target,
        requestTimeoutMs,
        signal,
      );
    } catch (error: unknown) {
      if (signal?.aborted) {
        throw signal.reason ?? error;
      }
      return false;
    }

    if (addresses.length !== 1) {
      return false;
    }

    const [dnsAddress] = addresses;
    if (dnsAddress === undefined) {
      return false;
    }

    return canonicalizeIpAddress(target.type, dnsAddress) === canonicalAddress;
  }

  async function prepareTarget(
    target: TargetRecord,
    signal: AbortSignal | undefined,
  ): Promise<TargetSyncStep> {
    let observed: ObservedIpResult;
    try {
      observed = await fetchObservedIp(target.type, {
        fetch: fetchFn,
        requestTimeoutMs,
        ...(signal !== undefined ? {signal} : {}),
      });
    } catch (error: unknown) {
      if (signal?.aborted) {
        throw signal.reason ?? error;
      }
      return {status: 'failed', target, error};
    }

    if (!startupReconciledTargets.has(getTargetRecordKey(target))) {
      return {
        status: 'needs-vultr',
        target,
        address: observed.address,
        canonicalAddress: observed.canonicalAddress,
      };
    }

    const matchesDns = await doesDnsMatchObservedIp(
      target,
      observed.canonicalAddress,
      signal,
    );
    if (matchesDns) {
      return {
        status: 'dns-matched',
        target,
        address: observed.address,
      };
    }

    return {
      status: 'needs-vultr',
      target,
      address: observed.address,
      canonicalAddress: observed.canonicalAddress,
    };
  }

  async function reconcileTarget(
    step: NeedsVultrStep,
    zoneRecords: readonly VultrDnsRecord[],
    signal: AbortSignal | undefined,
  ): Promise<TargetSyncOutcome> {
    const {target, address, canonicalAddress} = step;
    const expectedWireName = target.wireName.toLowerCase();
    const matches = zoneRecords.filter(
      (record) =>
        record.name.toLowerCase() === expectedWireName &&
        record.type.toUpperCase() === target.type,
    );

    if (matches.length === 0) {
      await vultrClient.createRecord(
        config.zone,
        {
          type: target.type,
          name: target.wireName,
          data: address,
          ttl: config.recordTtlSeconds,
        },
        signal,
      );
      return {
        status: 'created',
        target,
        address,
        ttl: config.recordTtlSeconds,
      };
    }

    if (matches.length > 1) {
      throw new Error(
        `Found ${matches.length} duplicate DNS ${target.type} records for ${target.displayName} in zone ${config.zone}; refusing to mutate any record.`,
      );
    }

    const [existing] = matches;
    if (existing === undefined) {
      throw new Error(
        `Expected matching DNS ${target.type} record for ${target.displayName}.`,
      );
    }

    const canonicalServerAddress = canonicalizeIpAddress(
      target.type,
      existing.data,
    );
    if (
      canonicalServerAddress === canonicalAddress &&
      existing.ttl === config.recordTtlSeconds
    ) {
      return {
        status: 'unchanged',
        target,
        address,
        ttl: config.recordTtlSeconds,
      };
    }

    await vultrClient.updateRecord(
      config.zone,
      existing.id,
      {
        name: target.wireName,
        data: address,
        ttl: config.recordTtlSeconds,
      },
      signal,
    );
    return {
      status: 'updated',
      target,
      address,
      ttl: config.recordTtlSeconds,
    };
  }

  async function syncOnce(
    options: SyncOnceOptions = {},
  ): Promise<readonly TargetSyncOutcome[]> {
    const signal = options.signal;
    signal?.throwIfAborted();

    const steps: TargetSyncStep[] = [];
    for (const target of config.targets) {
      signal?.throwIfAborted();
      steps.push(await prepareTarget(target, signal));
    }

    let zoneListing: ZoneListingState = {status: 'skipped'};
    if (steps.some((step) => step.status === 'needs-vultr')) {
      signal?.throwIfAborted();
      try {
        const records = await vultrClient.listRecords(config.zone, signal);
        zoneListing = {status: 'loaded', records};
      } catch (error: unknown) {
        if (signal?.aborted) {
          throw signal.reason ?? error;
        }
        zoneListing = {status: 'failed', error};
      }
    }

    const outcomes: TargetSyncOutcome[] = [];
    for (const step of steps) {
      signal?.throwIfAborted();
      let outcome: TargetSyncOutcome;
      switch (step.status) {
        case 'failed':
          outcome = step;
          break;
        case 'dns-matched':
          outcome = {
            status: 'unchanged',
            target: step.target,
            address: step.address,
            ttl: config.recordTtlSeconds,
          };
          break;
        case 'needs-vultr':
          switch (zoneListing.status) {
            case 'failed':
              outcome = {
                status: 'failed',
                target: step.target,
                error: zoneListing.error,
              };
              break;
            case 'loaded':
              try {
                outcome = await reconcileTarget(
                  step,
                  zoneListing.records,
                  signal,
                );
                startupReconciledTargets.add(getTargetRecordKey(step.target));
              } catch (error: unknown) {
                if (signal?.aborted) {
                  throw signal.reason ?? error;
                }
                outcome = {
                  status: 'failed',
                  target: step.target,
                  error,
                };
              }
              break;
            case 'skipped':
              throw new Error(
                `Zone listing was unexpectedly skipped for ${step.target.displayName}.`,
              );
          }
          break;
      }
      logOutcome(outcome);
      if (outcome.status !== 'failed') {
        try {
          await heartbeatWriter.recordTargetSuccess(outcome.target);
        } catch (error: unknown) {
          logger.error(
            `Failed to update heartbeat file "${heartbeatFilePath}".`,
            error,
          );
        }
      }
      outcomes.push(outcome);
    }

    return outcomes;
  }

  return {syncOnce};
}
