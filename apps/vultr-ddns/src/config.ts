import {readFile} from 'node:fs/promises';
import process from 'node:process';

import {parseDDNSInterval} from './scheduler.ts';

// RFC 2181 §8 defines DNS TTL as a positive 31-bit integer (max 2^31 - 1).
const MAX_RECORD_TTL_SECONDS = 2_147_483_647;
const POSITIVE_INTEGER_PATTERN = /^\d+$/;
const WHITESPACE_PATTERN = /\s/;

export type DnsRecordType = 'A' | 'AAAA';

export interface TargetRecord {
  readonly type: DnsRecordType;
  /** Vultr wire name: empty string for the zone apex ("@"), otherwise the relative name. */
  readonly wireName: string;
  /** Human-readable FQDN: bare zone for apex, "<name>.<zone>" otherwise. */
  readonly displayName: string;
}

export interface DdnsTargetConfig {
  readonly zone: string;
  readonly syncIntervalSeconds: number;
  readonly targets: readonly TargetRecord[];
}

export interface DdnsConfig extends DdnsTargetConfig {
  readonly apiKey: string;
  readonly recordTtlSeconds: number;
}

export function getTargetRecordKey(target: TargetRecord): string {
  return `${target.type}:${target.displayName}`;
}

function parseZone(rawZone: string | undefined): string {
  if (
    rawZone === undefined ||
    rawZone.length === 0 ||
    WHITESPACE_PATTERN.test(rawZone)
  ) {
    throw new Error(
      `Environment variable DOMAIN must be a non-empty DNS zone without whitespace, received ${rawZone === undefined ? 'undefined' : `"${rawZone}"`}.`,
    );
  }
  return rawZone;
}

function parseRecordTtl(
  rawTtl: string | undefined,
  fallbackSeconds: number,
): number {
  if (rawTtl === undefined) {
    return fallbackSeconds;
  }

  if (!POSITIVE_INTEGER_PATTERN.test(rawTtl)) {
    throw new Error(
      `Environment variable DNS_TTL must be a positive integer, received "${rawTtl}".`,
    );
  }

  const seconds = Number(rawTtl);
  if (
    !Number.isSafeInteger(seconds) ||
    seconds <= 0 ||
    seconds > MAX_RECORD_TTL_SECONDS
  ) {
    throw new Error(
      `Environment variable DNS_TTL must be between 1 and ${MAX_RECORD_TTL_SECONDS} seconds, received "${rawTtl}".`,
    );
  }

  return seconds;
}

function parseTargetRecord(
  envVarName: 'IPV4_SUBDOMAIN' | 'IPV6_SUBDOMAIN',
  rawName: string | undefined,
  type: DnsRecordType,
  zone: string,
): TargetRecord | undefined {
  if (rawName === undefined || rawName.length === 0) {
    return undefined;
  }

  if (WHITESPACE_PATTERN.test(rawName)) {
    throw new Error(
      `Environment variable ${envVarName} must not contain whitespace, received "${rawName}".`,
    );
  }

  if (rawName === '@') {
    return {
      type,
      wireName: '',
      displayName: zone,
    };
  }

  return {
    type,
    wireName: rawName,
    displayName: `${rawName}.${zone}`,
  };
}

async function readApiKey(rawFilePath: string | undefined): Promise<string> {
  if (rawFilePath === undefined || rawFilePath.trim().length === 0) {
    throw new Error(
      'Environment variable VULTR_API_KEY_FILE is not set properly.',
    );
  }

  let rawKey: string;
  try {
    rawKey = await readFile(rawFilePath, {encoding: 'utf-8'});
  } catch (error: unknown) {
    throw new Error(
      `Failed to read API key from VULTR_API_KEY_FILE ("${rawFilePath}").`,
      {cause: error},
    );
  }

  const apiKey = rawKey.trim();
  if (apiKey.length === 0) {
    throw new Error(
      `API key file specified by VULTR_API_KEY_FILE ("${rawFilePath}") is empty.`,
    );
  }

  return apiKey;
}

export function parseTargetConfig(
  env: NodeJS.ProcessEnv = process.env,
): DdnsTargetConfig {
  const zone = parseZone(env['DOMAIN']);
  const syncIntervalSeconds = parseDDNSInterval(env['DDNS_INTERVAL']);

  const targets: TargetRecord[] = [];
  const ipv4Target = parseTargetRecord(
    'IPV4_SUBDOMAIN',
    env['IPV4_SUBDOMAIN'],
    'A',
    zone,
  );
  if (ipv4Target !== undefined) {
    targets.push(ipv4Target);
  }

  const ipv6Target = parseTargetRecord(
    'IPV6_SUBDOMAIN',
    env['IPV6_SUBDOMAIN'],
    'AAAA',
    zone,
  );
  if (ipv6Target !== undefined) {
    targets.push(ipv6Target);
  }

  if (targets.length === 0) {
    throw new Error(
      'At least one of environment variables IPV4_SUBDOMAIN or IPV6_SUBDOMAIN must be set.',
    );
  }

  return {
    zone,
    syncIntervalSeconds,
    targets,
  };
}

export async function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
): Promise<DdnsConfig> {
  const targetConfig = parseTargetConfig(env);
  const recordTtlSeconds = parseRecordTtl(
    env['DNS_TTL'],
    targetConfig.syncIntervalSeconds,
  );
  const apiKey = await readApiKey(env['VULTR_API_KEY_FILE']);

  return {
    ...targetConfig,
    apiKey,
    recordTtlSeconds,
  };
}
