import type {DnsRecordType} from './config.ts';
import {composeAbortSignal, DEFAULT_REQUEST_TIMEOUT_MS} from './http.ts';
import {canonicalizeIpAddress} from './ipAddress.ts';

const OBSERVED_IP_ENDPOINTS: Readonly<Record<DnsRecordType, string>> = {
  A: 'https://api.ipify.org',
  AAAA: 'https://api6.ipify.org',
};

export interface FetchObservedIpOptions {
  readonly fetch: typeof globalThis.fetch;
  readonly requestTimeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface ObservedIpResult {
  readonly address: string;
  readonly canonicalAddress: string;
}

export async function fetchObservedIp(
  type: DnsRecordType,
  options: FetchObservedIpOptions,
): Promise<ObservedIpResult> {
  options.signal?.throwIfAborted();
  const url = OBSERVED_IP_ENDPOINTS[type];
  const timeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const response = await options.fetch(url, {
    method: 'GET',
    redirect: 'error',
    signal: composeAbortSignal(timeoutMs, options.signal),
  });
  let text: string;
  try {
    text = (await response.text()).trim();
  } catch (error: unknown) {
    await response.body?.cancel().catch(() => undefined);
    throw error;
  }
  if (!response.ok) {
    throw new Error(
      `Failed to query observed ${type === 'A' ? 'IPv4' : 'IPv6'} address from ${url}: HTTP ${response.status} ${response.statusText}${text ? ` - ${text}` : ''}`,
    );
  }
  const canonicalAddress = canonicalizeIpAddress(type, text);
  if (canonicalAddress === undefined) {
    throw new Error(
      `Observed IP endpoint ${url} returned an invalid ${type === 'A' ? 'IPv4' : 'IPv6'} address: "${text}".`,
    );
  }
  return {address: text, canonicalAddress};
}
