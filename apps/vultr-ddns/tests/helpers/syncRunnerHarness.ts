import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

import {type DdnsConfig, loadConfig} from '../../src/config.ts';
import type {DnsResolver, SyncLogger} from '../../src/syncRunner.ts';

export const IPV4_PROVIDER_URLS: readonly string[] = [
  'https://api.ipify.org',
  'https://ipv4.icanhazip.com',
  'https://v4.ident.me',
];

export const IPV6_PROVIDER_URLS: readonly string[] = [
  'https://api6.ipify.org',
  'https://ipv6.icanhazip.com',
  'https://v6.ident.me',
];

export interface RecordedRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: Headers;
  readonly redirect: RequestInit['redirect'];
  readonly signal: AbortSignal | null | undefined;
  readonly bodyText: string | undefined;
}

export interface RecordedDnsQuery {
  readonly type: 'A' | 'AAAA';
  readonly hostname: string;
  readonly signal: AbortSignal;
}

export interface RecordedLogs {
  readonly infos: string[];
  readonly errors: Array<{readonly message: string; readonly error: unknown}>;
}

export interface BodySettlementTracker {
  readonly label: string;
  settled: boolean;
}

export interface VultrRecordFixture {
  readonly id: string;
  readonly type: string;
  readonly name: string;
  readonly data: string;
  readonly ttl: number;
  readonly priority?: number;
}

export type FetchRouteHandler = (
  request: RecordedRequest,
) => Promise<Response> | Response;

export interface SyncFetchRoutes {
  /** Literal URL path segment for the zone (not re-encoded by the helper). Defaults to 'example.com'. */
  readonly encodedZone?: string;
  /** Matches GET https://api.ipify.org only. */
  readonly ipv4?: string | FetchRouteHandler;
  /** Matches GET against any built-in IPv4 Observed IP provider URL. */
  readonly ipv4Providers?: FetchRouteHandler;
  /** Matches GET https://api6.ipify.org only. */
  readonly ipv6?: string | FetchRouteHandler;
  /** Matches GET against any built-in IPv6 Observed IP provider URL. */
  readonly ipv6Providers?: FetchRouteHandler;
  /** Matches GET /v2/domains/{encodedZone}/records?per_page=500 (or paginated cursor when a function). */
  readonly vultrList?:
    | readonly VultrRecordFixture[]
    | ((
        request: RecordedRequest,
        cursor: string | null,
      ) => Promise<Response> | Response);
  /** Matches POST /v2/domains/{encodedZone}/records. */
  readonly vultrCreate?: true | FetchRouteHandler;
  /** Matches PATCH /v2/domains/{encodedZone}/records/{recordId} for explicit literal record IDs. */
  readonly vultrUpdate?:
    readonly string[] | Readonly<Record<string, FetchRouteHandler>>;
}

export function isVultrRequest(request: RecordedRequest): boolean {
  return request.url.startsWith('https://api.vultr.com/');
}

export function createDnsError(
  code: string,
  hostname: string,
): NodeJS.ErrnoException {
  return Object.assign(new Error(`query ${code} ${hostname}`), {
    code,
    hostname,
  });
}

export function createRecordingLogger(): {
  readonly logger: SyncLogger;
  readonly logs: RecordedLogs;
} {
  const logs: RecordedLogs = {infos: [], errors: []};
  return {
    logger: {
      info(message) {
        logs.infos.push(message);
      },
      error(message, error) {
        logs.errors.push({message, error});
      },
    },
    logs,
  };
}

export function createFakeDnsResolver(
  handlers: {
    readonly resolve4?: (
      hostname: string,
      signal: AbortSignal,
    ) => Promise<readonly string[]> | readonly string[];
    readonly resolve6?: (
      hostname: string,
      signal: AbortSignal,
    ) => Promise<readonly string[]> | readonly string[];
  } = {},
): {
  readonly dnsResolver: DnsResolver;
  readonly queries: RecordedDnsQuery[];
} {
  const queries: RecordedDnsQuery[] = [];
  return {
    dnsResolver: {
      async resolve4(hostname, signal) {
        queries.push({type: 'A', hostname, signal});
        if (handlers.resolve4 === undefined) {
          throw new Error(`Unexpected resolve4 query for ${hostname}`);
        }
        return handlers.resolve4(hostname, signal);
      },
      async resolve6(hostname, signal) {
        queries.push({type: 'AAAA', hostname, signal});
        if (handlers.resolve6 === undefined) {
          throw new Error(`Unexpected resolve6 query for ${hostname}`);
        }
        return handlers.resolve6(hostname, signal);
      },
    },
    queries,
  };
}

export async function loadTestConfig(
  t: {after(fn: () => Promise<void> | void): void},
  overrides: NodeJS.ProcessEnv = {},
  apiKeyContents = 'test-vultr-secret-key\n',
): Promise<{readonly config: DdnsConfig; readonly heartbeatFilePath: string}> {
  const dir = await mkdtemp(join(tmpdir(), 'vultr-ddns-sync-'));
  t.after(async () => {
    await rm(dir, {recursive: true, force: true});
  });
  const apiKeyFile = join(dir, 'vultr-api-key');
  await writeFile(apiKeyFile, apiKeyContents, 'utf-8');
  const heartbeatFilePath = join(dir, 'heartbeat.json');

  const config = await loadConfig({
    DOMAIN: 'example.com',
    IPV4_SUBDOMAIN: 'home',
    VULTR_API_KEY_FILE: apiKeyFile,
    DDNS_INTERVAL: '60',
    DNS_TTL: '300',
    ...overrides,
  });
  return {config, heartbeatFilePath};
}

export function createFakeFetch(handler: FetchRouteHandler): {
  readonly fetch: typeof globalThis.fetch;
  readonly requests: RecordedRequest[];
} {
  const requests: RecordedRequest[] = [];
  const fakeFetch: typeof globalThis.fetch = async (input, init) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const method = init?.method ?? 'GET';
    const headers = new Headers(init?.headers);
    const bodyText = typeof init?.body === 'string' ? init.body : undefined;
    const recorded: RecordedRequest = {
      url,
      method,
      headers,
      redirect: init?.redirect,
      signal: init?.signal,
      bodyText,
    };
    requests.push(recorded);
    return handler(recorded);
  };
  return {fetch: fakeFetch, requests};
}

export function vultrPageResponse(
  records: readonly VultrRecordFixture[],
  options: {next?: string; prev?: string; total?: number} = {},
): Response {
  return new Response(
    JSON.stringify({
      records: records.map((record) => ({
        priority: 0,
        ...record,
      })),
      meta: {
        total: options.total ?? records.length,
        links: {
          next: options.next ?? '',
          prev: options.prev ?? '',
        },
      },
    }),
    {status: 200, headers: {'Content-Type': 'application/json'}},
  );
}

export function createTrackedBodyResponse(
  trackers: BodySettlementTracker[],
  label: string,
  payload: string,
  status: number,
  statusText = '',
): Response {
  const tracker: BodySettlementTracker = {label, settled: false};
  trackers.push(tracker);
  const bytes = new TextEncoder().encode(payload);
  let sent = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!sent) {
        sent = true;
        controller.enqueue(bytes);
        return;
      }
      tracker.settled = true;
      controller.close();
    },
    cancel() {
      tracker.settled = true;
    },
  });
  return new Response(stream, {status, statusText});
}

export function stallUntilAborted(
  signal: AbortSignal | null | undefined,
  hooks: {readonly onAbort?: () => void} = {},
): Promise<Response> {
  assert.ok(signal, 'Expected composed AbortSignal on request');
  return new Promise<Response>((_resolve, reject) => {
    const onAbort = () => {
      hooks.onAbort?.();
      reject(signal.reason);
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, {once: true});
  });
}

function isReadonlyStringArray(
  value: readonly string[] | Readonly<Record<string, FetchRouteHandler>>,
): value is readonly string[] {
  return Array.isArray(value);
}

export function createSyncFetch(routes: SyncFetchRoutes): {
  readonly fetch: typeof globalThis.fetch;
  readonly requests: RecordedRequest[];
} {
  const encodedZone = routes.encodedZone ?? 'example.com';
  const recordsBaseUrl = `https://api.vultr.com/v2/domains/${encodedZone}/records`;
  const listFirstPageUrl = `${recordsBaseUrl}?per_page=500`;
  const listCursorPrefix = `${recordsBaseUrl}?per_page=500&cursor=`;

  return createFakeFetch((request) => {
    if (request.method === 'GET') {
      if (
        routes.ipv4Providers !== undefined &&
        IPV4_PROVIDER_URLS.includes(request.url)
      ) {
        return routes.ipv4Providers(request);
      }
      if (routes.ipv4 !== undefined && request.url === IPV4_PROVIDER_URLS[0]) {
        return typeof routes.ipv4 === 'string'
          ? new Response(routes.ipv4, {status: 200})
          : routes.ipv4(request);
      }
      if (
        routes.ipv6Providers !== undefined &&
        IPV6_PROVIDER_URLS.includes(request.url)
      ) {
        return routes.ipv6Providers(request);
      }
      if (routes.ipv6 !== undefined && request.url === IPV6_PROVIDER_URLS[0]) {
        return typeof routes.ipv6 === 'string'
          ? new Response(routes.ipv6, {status: 200})
          : routes.ipv6(request);
      }
      if (routes.vultrList !== undefined) {
        if (typeof routes.vultrList === 'function') {
          if (request.url === listFirstPageUrl) {
            return routes.vultrList(request, null);
          }
          if (request.url.startsWith(listCursorPrefix)) {
            const rawCursor = request.url.slice(listCursorPrefix.length);
            if (!rawCursor.includes('&')) {
              return routes.vultrList(request, decodeURIComponent(rawCursor));
            }
          }
        } else if (request.url === listFirstPageUrl) {
          return vultrPageResponse(routes.vultrList);
        }
      }
    }

    if (
      request.method === 'POST' &&
      routes.vultrCreate !== undefined &&
      request.url === recordsBaseUrl
    ) {
      if (routes.vultrCreate === true) {
        return new Response(JSON.stringify({record: {id: 'rec-created'}}), {
          status: 201,
          headers: {'Content-Type': 'application/json'},
        });
      }
      return routes.vultrCreate(request);
    }

    if (request.method === 'PATCH' && routes.vultrUpdate !== undefined) {
      const updatePrefix = `${recordsBaseUrl}/`;
      if (request.url.startsWith(updatePrefix)) {
        const recordIdSegment = request.url.slice(updatePrefix.length);
        if (isReadonlyStringArray(routes.vultrUpdate)) {
          if (routes.vultrUpdate.includes(recordIdSegment)) {
            return new Response(null, {status: 204});
          }
        } else {
          const handler = routes.vultrUpdate[recordIdSegment];
          if (handler !== undefined) {
            return handler(request);
          }
        }
      }
    }

    throw new Error(`Unexpected request: ${request.method} ${request.url}`);
  });
}
