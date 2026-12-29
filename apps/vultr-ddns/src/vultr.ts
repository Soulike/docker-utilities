import {z} from 'zod';

import {
  composeTimeoutSignal,
  DEFAULT_TIMEOUT_MS,
  type RecordType,
} from './ip.ts';

// Thin native-fetch adapter for Vultr DNS API v2 (GET/POST/PATCH zone records).
// `@vultr/vultr-node` (2.8.0, Nov 2023) is unmaintained, pulls `node-fetch@2`
// and `typescript@4` as runtime deps, swallows rejections, and lacks AbortSignal,
// timeout, redirect control, and pagination.

const VULTR_API_BASE = 'https://api.vultr.com/v2/domains';

const VultrRecordSchema = z.object({
  id: z
    .string()
    .min(1)
    .refine((id) => id !== '.' && id !== '..'),
  type: z.string(),
  name: z.string(),
  data: z.string(),
  ttl: z.number(),
});

const VultrRecordsPageSchema = z.object({
  records: z.array(VultrRecordSchema),
  meta: z.object({
    total: z.number(),
    links: z.object({next: z.string(), prev: z.string()}),
  }),
});

export type VultrRecord = Readonly<z.infer<typeof VultrRecordSchema>>;

export interface VultrRequestOptions {
  readonly fetch?: typeof globalThis.fetch;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

function encodeSegment(label: string, value: string): string {
  if (value.length === 0 || value === '.' || value === '..') {
    throw new Error(`Invalid Vultr ${label} path segment: "${value}".`);
  }
  return encodeURIComponent(value);
}

function recordsUrl(zone: string, recordId?: string): URL {
  const base = `${VULTR_API_BASE}/${encodeSegment('zone', zone)}/records`;
  return new URL(
    recordId === undefined
      ? base
      : `${base}/${encodeSegment('record ID', recordId)}`,
  );
}

function authHeaders(apiKey: string, json = false): Headers {
  const headers = new Headers({Authorization: `Bearer ${apiKey}`});
  if (json) headers.set('Content-Type', 'application/json');
  return headers;
}

async function assertOk(response: Response, action: string): Promise<void> {
  if (response.ok) return;
  const body = (await response.text().catch(() => '')).trim();
  const status = response.statusText
    ? `${response.status} ${response.statusText}`
    : String(response.status);
  throw new Error(
    `Failed to ${action}: HTTP ${status}${body ? ` - ${body}` : ''}`,
  );
}

export async function listRecords(
  apiKey: string,
  zone: string,
  options: VultrRequestOptions = {},
): Promise<readonly VultrRecord[]> {
  const fetchFn = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const records: VultrRecord[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;

  while (true) {
    options.signal?.throwIfAborted();
    const url = recordsUrl(zone);
    url.searchParams.set('per_page', '500');
    if (cursor !== undefined) url.searchParams.set('cursor', cursor);

    const response = await fetchFn(url, {
      method: 'GET',
      headers: authHeaders(apiKey),
      redirect: 'error',
      signal: composeTimeoutSignal(timeoutMs, options.signal),
    });
    await assertOk(response, `list DNS records for ${zone}`);

    const page = VultrRecordsPageSchema.parse(await response.json());
    records.push(...page.records);

    const next = page.meta.links.next;
    if (!next) return records;
    if (seenCursors.has(next)) {
      throw new Error(`Repeated pagination cursor "${next}" from Vultr API.`);
    }
    seenCursors.add(next);
    cursor = next;
  }
}

export async function createRecord(
  apiKey: string,
  zone: string,
  record: {
    readonly type: RecordType;
    readonly name: string;
    readonly data: string;
    readonly ttl: number;
  },
  options: VultrRequestOptions = {},
): Promise<void> {
  options.signal?.throwIfAborted();
  const fetchFn = options.fetch ?? globalThis.fetch;
  const response = await fetchFn(recordsUrl(zone), {
    method: 'POST',
    headers: authHeaders(apiKey, true),
    body: JSON.stringify(record),
    redirect: 'error',
    signal: composeTimeoutSignal(
      options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      options.signal,
    ),
  });
  await assertOk(response, `create ${record.type} record in ${zone}`);
  await response.text();
}

export async function updateRecord(
  apiKey: string,
  zone: string,
  recordId: string,
  record: {readonly name: string; readonly data: string; readonly ttl: number},
  options: VultrRequestOptions = {},
): Promise<void> {
  options.signal?.throwIfAborted();
  const fetchFn = options.fetch ?? globalThis.fetch;
  const response = await fetchFn(recordsUrl(zone, recordId), {
    method: 'PATCH',
    headers: authHeaders(apiKey, true),
    body: JSON.stringify(record),
    redirect: 'error',
    signal: composeTimeoutSignal(
      options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      options.signal,
    ),
  });
  await assertOk(response, `update record ${recordId} in ${zone}`);
  await response.text();
}
