import type {DnsRecordType} from './config.ts';
import {composeAbortSignal, DEFAULT_REQUEST_TIMEOUT_MS} from './http.ts';
import {canonicalizeIpAddress} from './ipAddress.ts';

const FAMILY_LABELS: Readonly<Record<DnsRecordType, string>> = {
  A: 'IPv4',
  AAAA: 'IPv6',
};

const OBSERVED_IP_ENDPOINTS: Readonly<
  Record<DnsRecordType, readonly [string, ...string[]]>
> = {
  A: [
    'https://api.ipify.org',
    'https://ipv4.icanhazip.com',
    'https://v4.ident.me',
  ],
  AAAA: [
    'https://api6.ipify.org',
    'https://ipv6.icanhazip.com',
    'https://v6.ident.me',
  ],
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

function describeFailureReason(error: unknown): string {
  if (!(error instanceof Error)) {
    return String(error);
  }
  const cause = error.cause;
  if (cause instanceof Error && cause.message.length > 0) {
    return `${error.message} (${cause.message})`;
  }
  return error.message;
}

async function queryObservedIpEndpoint(
  url: string,
  type: DnsRecordType,
  fetchFn: typeof globalThis.fetch,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<ObservedIpResult> {
  const familyLabel = FAMILY_LABELS[type];
  const response = await fetchFn(url, {
    method: 'GET',
    redirect: 'error',
    signal: composeAbortSignal(timeoutMs, signal),
  });

  let text: string;
  try {
    text = (await response.text()).trim();
  } catch (error: unknown) {
    await response.body?.cancel().catch(() => undefined);
    throw error;
  }

  if (!response.ok) {
    const statusLabel = response.statusText
      ? `${response.status} ${response.statusText}`
      : String(response.status);
    throw new Error(`HTTP ${statusLabel}${text ? ` - ${text}` : ''}`);
  }

  const canonicalAddress = canonicalizeIpAddress(type, text);
  if (canonicalAddress === undefined) {
    throw new Error(`invalid ${familyLabel} address "${text}"`);
  }

  signal?.throwIfAborted();
  return {address: text, canonicalAddress};
}

export async function fetchObservedIp(
  type: DnsRecordType,
  options: FetchObservedIpOptions,
): Promise<ObservedIpResult> {
  const signal = options.signal;
  signal?.throwIfAborted();

  const endpoints = OBSERVED_IP_ENDPOINTS[type];
  const timeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const familyLabel = FAMILY_LABELS[type];
  const failures: Error[] = [];

  for (const url of endpoints) {
    signal?.throwIfAborted();
    try {
      return await queryObservedIpEndpoint(
        url,
        type,
        options.fetch,
        timeoutMs,
        signal,
      );
    } catch (error: unknown) {
      if (signal?.aborted) {
        throw signal.reason ?? error;
      }
      failures.push(
        new Error(`${url}: ${describeFailureReason(error)}`, {cause: error}),
      );
    }
  }

  const summary = failures.map((failure) => failure.message).join('; ');
  throw new AggregateError(
    failures,
    `Failed to discover observed ${familyLabel} address from all ${endpoints.length} providers: ${summary}`,
  );
}
