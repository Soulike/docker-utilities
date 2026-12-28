import assert from 'node:assert/strict';

import {Address4, Address6} from 'ip-address';

import {DNSRecord, IPv4DNSRecord, IPv6DNSRecord} from './DNSRecord.ts';
import {type VultrDNSRecord, VultrDNSRecordsSchema} from './VultrAPI.ts';

const REQUEST_TIMEOUT_MS = 10_000;

export class DNSConfigurator {
  private readonly apiKey: string;
  private readonly domain: string;
  private readonly subdomain: string;

  /**
   * @param apiKey - Vultr API key.
   * @param domain - The domain used for DNS.
   * @param subdomain - The subdomain used for DNS. No trailing dot.
   *
   * For `foo.example.com`, `domain` is `example.com`, `subdomain` is `foo`
   */
  constructor(apiKey: string, domain: string, subdomain: string) {
    this.apiKey = apiKey;
    this.domain = domain;
    this.subdomain = subdomain;
  }

  public async getIPv4() {
    const record = await this.getDnsRecordFromServer('A');
    return record.data;
  }

  public async setIPv4(
    address: IPv4DNSRecord['data'],
    ttl: IPv4DNSRecord['ttl'],
  ) {
    assert.ok(
      Address4.isValid(address),
      `Trying to set an invalid address ${address}`,
    );
    const record = new IPv4DNSRecord(address, this.subdomain, 0, ttl);
    return this.setDNSRecord(record);
  }

  public async getIPv6() {
    const record = await this.getDnsRecordFromServer('AAAA');
    return record.data;
  }

  public async setIPv6(
    address: IPv6DNSRecord['data'],
    ttl: IPv6DNSRecord['ttl'],
  ) {
    assert.ok(
      Address6.isValid(address),
      `Trying to set an invalid address ${address}`,
    );
    const record = new IPv6DNSRecord(address, this.subdomain, 0, ttl);
    return this.setDNSRecord(record);
  }

  private async setDNSRecord(record: DNSRecord) {
    const serverRecord = await this.getDnsRecordFromServer(record.type);
    if (serverRecord.data === record.data && serverRecord.ttl === record.ttl) {
      return;
    }

    const url = new URL(
      `https://api.vultr.com/v2/domains/${this.domain}/records/${serverRecord.id}`,
    );
    const headers = this.getRequestHeadersWithAPIKey();
    headers.set('Content-Type', 'application/json');
    const body = JSON.stringify(record);
    const response = await fetch(url, {
      method: 'PATCH',
      headers,
      body,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      const errorBody = await response.text().catch(() => '');
      throw new Error(
        `Failed to update DNS record ${record.name}.${this.domain} (${record.type}): HTTP ${response.status} ${response.statusText}${errorBody ? ` - ${errorBody}` : ''}`,
      );
    }
    await response.body?.cancel();
  }

  private async getAllDnsRecordsFromServer(): Promise<
    readonly VultrDNSRecord[]
  > {
    const headers = this.getRequestHeadersWithAPIKey();
    const records: VultrDNSRecord[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;

    while (true) {
      const url = new URL(
        `https://api.vultr.com/v2/domains/${this.domain}/records`,
      );
      if (cursor !== undefined) {
        url.searchParams.set('cursor', cursor);
      }

      const response = await fetch(url, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) {
        const errorBody = await response.text().catch(() => '');
        throw new Error(
          `Failed to list DNS records for ${this.domain}: HTTP ${response.status} ${response.statusText}${errorBody ? ` - ${errorBody}` : ''}`,
        );
      }

      const page = VultrDNSRecordsSchema.parse(await response.json());
      records.push(...page.records);

      const nextCursor = page.meta.links.next;
      if (!nextCursor) {
        return records;
      }
      if (seenCursors.has(nextCursor)) {
        throw new Error(
          `Repeated pagination cursor "${nextCursor}" returned by Vultr API.`,
        );
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }
  }

  private async getDnsRecordFromServer(
    dnsType: DNSRecord['type'],
  ): Promise<VultrDNSRecord> {
    const records = await this.getAllDnsRecordsFromServer();
    const record = records.find(
      (record) => record.name === this.subdomain && record.type === dnsType,
    );
    assert.ok(
      record,
      `DNS record for ${this.subdomain}.${this.domain} in type ${dnsType} not found.`,
    );
    return record;
  }

  private getRequestHeadersWithAPIKey() {
    const headers = new Headers();
    headers.set('Authorization', `Bearer ${this.apiKey}`);
    return headers;
  }
}
