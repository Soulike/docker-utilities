import {z} from 'zod';

import type {DnsRecordType} from './config.ts';
import {
  composeAbortSignal,
  consumeResponseBody,
  DEFAULT_REQUEST_TIMEOUT_MS,
  readErrorBody,
} from './http.ts';

/**
 * Thin native-`fetch` + `zod` adapter for the three Vultr DNS API v2 endpoints
 * needed by vultr-ddns (`GET`, `POST`, `PATCH` on zone records).
 *
 * `@vultr/vultr-node` is intentionally not adopted: its last release (2.8.0,
 * Nov 2023) is unmaintained, pulls `node-fetch@^2` and `typescript@^4` as
 * runtime dependencies into production images, swallows rejections via
 * `.catch((err) => return err)`, lacks timeout/`AbortSignal`/`redirect: 'error'`/
 * path-encoding/pagination support, and mistypes `updateRecord` numeric fields
 * (`ttl`, `priority`) as strings.
 */

const VULTR_API_BASE_URL = 'https://api.vultr.com/v2/domains';
const VULTR_RECORDS_PER_PAGE = 500;

const VultrDnsRecordSchema = z.object({
  id: z.string().min(1),
  type: z.string(),
  name: z.string(),
  data: z.string(),
  ttl: z.number(),
});

const VultrDnsRecordsPageSchema = z.object({
  records: z.array(VultrDnsRecordSchema),
  meta: z.object({
    total: z.number(),
    links: z.object({
      next: z.string(),
      prev: z.string(),
    }),
  }),
});

export type VultrDnsRecord = Readonly<z.infer<typeof VultrDnsRecordSchema>>;

export interface CreateVultrRecordInput {
  readonly type: DnsRecordType;
  readonly name: string;
  readonly data: string;
  readonly ttl: number;
}

export interface UpdateVultrRecordInput {
  readonly name: string;
  readonly data: string;
  readonly ttl: number;
}

export interface VultrDnsClientOptions {
  readonly apiKey: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly requestTimeoutMs?: number;
}

export interface VultrDnsClient {
  listRecords(
    zone: string,
    signal?: AbortSignal,
  ): Promise<readonly VultrDnsRecord[]>;
  createRecord(
    zone: string,
    record: CreateVultrRecordInput,
    signal?: AbortSignal,
  ): Promise<void>;
  updateRecord(
    zone: string,
    recordId: string,
    record: UpdateVultrRecordInput,
    signal?: AbortSignal,
  ): Promise<void>;
}

export function createVultrDnsClient(
  options: VultrDnsClientOptions,
): VultrDnsClient {
  const fetchFn = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

  function buildAuthHeaders(includeJsonContentType: boolean): Headers {
    const headers = new Headers();
    headers.set('Authorization', `Bearer ${options.apiKey}`);
    if (includeJsonContentType) {
      headers.set('Content-Type', 'application/json');
    }
    return headers;
  }

  function buildZoneRecordsUrl(zone: string, recordId?: string): URL {
    const encodedZone = encodeURIComponent(zone);
    if (recordId === undefined) {
      return new URL(`${VULTR_API_BASE_URL}/${encodedZone}/records`);
    }
    return new URL(
      `${VULTR_API_BASE_URL}/${encodedZone}/records/${encodeURIComponent(recordId)}`,
    );
  }

  async function listRecords(
    zone: string,
    signal?: AbortSignal,
  ): Promise<readonly VultrDnsRecord[]> {
    const records: VultrDnsRecord[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;

    while (true) {
      signal?.throwIfAborted();
      const url = buildZoneRecordsUrl(zone);
      url.searchParams.set('per_page', String(VULTR_RECORDS_PER_PAGE));
      if (cursor !== undefined) {
        url.searchParams.set('cursor', cursor);
      }

      const response = await fetchFn(url, {
        method: 'GET',
        headers: buildAuthHeaders(false),
        redirect: 'error',
        signal: composeAbortSignal(timeoutMs, signal),
      });
      if (!response.ok) {
        const errorBody = await readErrorBody(response, signal);
        throw new Error(
          `Failed to list DNS records for zone ${zone}: HTTP ${response.status} ${response.statusText}${errorBody ? ` - ${errorBody}` : ''}`,
        );
      }

      let rawJson: unknown;
      try {
        rawJson = await response.json();
      } catch (error: unknown) {
        if (!response.bodyUsed) {
          await response.body?.cancel().catch(() => undefined);
        }
        throw error;
      }

      const page = VultrDnsRecordsPageSchema.parse(rawJson);
      records.push(...page.records);

      const nextCursor = page.meta.links.next;
      if (!nextCursor) {
        return records;
      }
      if (seenCursors.has(nextCursor)) {
        throw new Error(
          `Repeated pagination cursor "${nextCursor}" returned by Vultr API for zone ${zone}.`,
        );
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }
  }

  function formatRecordDisplayName(zone: string, wireName: string): string {
    return wireName === '' ? zone : `${wireName}.${zone}`;
  }

  async function createRecord(
    zone: string,
    record: CreateVultrRecordInput,
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted();
    const url = buildZoneRecordsUrl(zone);
    const response = await fetchFn(url, {
      method: 'POST',
      headers: buildAuthHeaders(true),
      body: JSON.stringify({
        type: record.type,
        name: record.name,
        data: record.data,
        ttl: record.ttl,
      }),
      redirect: 'error',
      signal: composeAbortSignal(timeoutMs, signal),
    });
    if (!response.ok) {
      const errorBody = await readErrorBody(response, signal);
      const displayName = formatRecordDisplayName(zone, record.name);
      throw new Error(
        `Failed to create DNS ${record.type} record for ${displayName}: HTTP ${response.status} ${response.statusText}${errorBody ? ` - ${errorBody}` : ''}`,
      );
    }
    await consumeResponseBody(response);
  }

  async function updateRecord(
    zone: string,
    recordId: string,
    record: UpdateVultrRecordInput,
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted();
    const url = buildZoneRecordsUrl(zone, recordId);
    const response = await fetchFn(url, {
      method: 'PATCH',
      headers: buildAuthHeaders(true),
      body: JSON.stringify({
        name: record.name,
        data: record.data,
        ttl: record.ttl,
      }),
      redirect: 'error',
      signal: composeAbortSignal(timeoutMs, signal),
    });
    if (!response.ok) {
      const errorBody = await readErrorBody(response, signal);
      const displayName = formatRecordDisplayName(zone, record.name);
      throw new Error(
        `Failed to update DNS record for ${displayName} (id: ${recordId}): HTTP ${response.status} ${response.statusText}${errorBody ? ` - ${errorBody}` : ''}`,
      );
    }
    await consumeResponseBody(response);
  }

  return {
    listRecords,
    createRecord,
    updateRecord,
  };
}
