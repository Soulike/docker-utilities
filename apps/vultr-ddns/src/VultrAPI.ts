import assert from 'node:assert';
import fs from 'node:fs';
import {env} from 'node:process';

import {z} from 'zod';

export const VultrDNSRecordSchema = z.object({
  id: z.string(),
  data: z.string(),
  name: z.string(),
  priority: z.number(),
  ttl: z.number(),
  type: z.string(),
});

export const VultrDNSRecordsMetaSchema = z.object({
  total: z.number(),
  links: z.object({
    next: z.string(),
    prev: z.string(),
  }),
});

export const VultrDNSRecordsSchema = z.object({
  records: z.array(VultrDNSRecordSchema),
  meta: VultrDNSRecordsMetaSchema,
});

export type VultrDNSRecord = Readonly<z.infer<typeof VultrDNSRecordSchema>>;
export type VultrDNSRecordsMeta = Readonly<
  z.infer<typeof VultrDNSRecordsMetaSchema>
>;
export type VultrDNSRecords = Readonly<{
  records: readonly VultrDNSRecord[];
  meta: VultrDNSRecordsMeta;
}>;

export class VultrAPI {
  public static getAPIKey() {
    const API_KEY_FILE = env['VULTR_API_KEY_FILE'];
    assert.ok(
      API_KEY_FILE,
      'Environment variable VULTR_API_KEY_FILE is not set properly.',
    );
    const apiKey = fs.readFileSync(API_KEY_FILE, {encoding: 'utf-8'});
    return apiKey.trim();
  }
}
