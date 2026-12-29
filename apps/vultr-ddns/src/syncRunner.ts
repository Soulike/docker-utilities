import {Logger} from 'logger';

import type {DdnsConfig, TargetRecord} from './config.ts';
import {DEFAULT_REQUEST_TIMEOUT_MS} from './http.ts';
import {canonicalizeIpAddress} from './ipAddress.ts';
import {fetchObservedIp} from './observedIp.ts';
import {createVultrDnsClient, type VultrDnsRecord} from './vultrDnsClient.ts';

export interface SyncLogger {
  info(message: string): void;
  error(message: string, error?: unknown): void;
}

export interface DdnsSyncRunnerDependencies {
  readonly fetch?: typeof globalThis.fetch;
  readonly logger?: SyncLogger;
  readonly requestTimeoutMs?: number;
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

type DiscoveryStep =
  | {
      readonly status: 'discovered';
      readonly target: TargetRecord;
      readonly address: string;
      readonly canonicalAddress: string;
    }
  | {
      readonly status: 'failed';
      readonly target: TargetRecord;
      readonly error: unknown;
    };

type ZoneListingState =
  | {readonly status: 'skipped'}
  | {readonly status: 'loaded'; readonly records: readonly VultrDnsRecord[]}
  | {readonly status: 'failed'; readonly error: unknown};

export function createDdnsSyncRunner(
  config: DdnsConfig,
  dependencies: DdnsSyncRunnerDependencies = {},
): DdnsSyncRunner {
  const fetchFn = dependencies.fetch ?? globalThis.fetch;
  const logger = dependencies.logger ?? Logger;
  const requestTimeoutMs =
    dependencies.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const vultrClient = createVultrDnsClient({
    apiKey: config.apiKey,
    fetch: fetchFn,
    requestTimeoutMs,
  });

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

  async function reconcileTarget(
    target: TargetRecord,
    address: string,
    canonicalAddress: string,
    zoneRecords: readonly VultrDnsRecord[],
    signal: AbortSignal | undefined,
  ): Promise<TargetSyncOutcome> {
    const matches = zoneRecords.filter(
      (record) =>
        record.name === target.wireName && record.type === target.type,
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

    const steps: DiscoveryStep[] = [];
    for (const target of config.targets) {
      signal?.throwIfAborted();
      try {
        const observed = await fetchObservedIp(target.type, {
          fetch: fetchFn,
          requestTimeoutMs,
          ...(signal !== undefined ? {signal} : {}),
        });
        steps.push({
          status: 'discovered',
          target,
          address: observed.address,
          canonicalAddress: observed.canonicalAddress,
        });
      } catch (error: unknown) {
        if (signal?.aborted) {
          throw signal.reason ?? error;
        }
        steps.push({status: 'failed', target, error});
      }
    }

    let zoneListing: ZoneListingState = {status: 'skipped'};
    if (steps.some((step) => step.status === 'discovered')) {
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
        case 'discovered':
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
                  step.target,
                  step.address,
                  step.canonicalAddress,
                  zoneListing.records,
                  signal,
                );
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
      outcomes.push(outcome);
    }

    return outcomes;
  }

  return {syncOnce};
}
