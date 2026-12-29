import {Address4, Address6} from 'ip-address';

export type RecordType = 'A' | 'AAAA';

export const DEFAULT_TIMEOUT_MS = 10_000;

const IP_ENDPOINTS: Readonly<Record<RecordType, readonly string[]>> = {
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

export function composeTimeoutSignal(
  timeoutMs: number,
  signal?: AbortSignal,
): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export interface IpDiscoveryOptions {
  readonly fetch?: typeof globalThis.fetch;
  readonly timeoutMs?: number;
}

export class IpDiscovery {
  private readonly fetchFn: typeof globalThis.fetch;
  private readonly timeoutMs: number;

  public constructor(options: IpDiscoveryOptions = {}) {
    this.fetchFn = options.fetch ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  public static canonicalize(
    type: RecordType,
    value: string,
  ): string | undefined {
    if (type === 'A') {
      if (!Address4.isValid(value)) return undefined;
      const addr = new Address4(value);
      return addr.parsedSubnet === '' ? addr.correctForm() : undefined;
    }
    if (!Address6.isValid(value)) return undefined;
    const addr = new Address6(value);
    return addr.parsedSubnet === '' && addr.zone === ''
      ? addr.canonicalForm()
      : undefined;
  }

  public async discover(
    type: RecordType,
    signal?: AbortSignal,
  ): Promise<{readonly address: string; readonly canonical: string}> {
    const failures: Error[] = [];

    for (const url of IP_ENDPOINTS[type]) {
      signal?.throwIfAborted();
      try {
        return await this.queryEndpoint(url, type, signal);
      } catch (error: unknown) {
        if (signal?.aborted) {
          throw signal.reason ?? error;
        }
        const detail = error instanceof Error ? error.message : String(error);
        failures.push(new Error(`${url}: ${detail}`, {cause: error}));
      }
    }

    throw new AggregateError(
      failures,
      `Failed to discover ${type === 'A' ? 'IPv4' : 'IPv6'} address: ${failures.map((e) => e.message).join('; ')}`,
    );
  }

  private async queryEndpoint(
    url: string,
    type: RecordType,
    signal?: AbortSignal,
  ): Promise<{readonly address: string; readonly canonical: string}> {
    const response = await this.fetchFn(url, {
      redirect: 'error',
      signal: composeTimeoutSignal(this.timeoutMs, signal),
    });
    const text = (await response.text()).trim();
    if (!response.ok) {
      const status = response.statusText
        ? `${response.status} ${response.statusText}`
        : String(response.status);
      throw new Error(`HTTP ${status}${text ? ` - ${text}` : ''}`);
    }
    const canonical = IpDiscovery.canonicalize(type, text);
    if (canonical === undefined) {
      throw new Error(`invalid ${type === 'A' ? 'IPv4' : 'IPv6'} "${text}"`);
    }
    return {address: text, canonical};
  }
}

export const ipDiscovery = new IpDiscovery();
