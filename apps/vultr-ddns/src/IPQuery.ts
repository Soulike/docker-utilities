import assert from 'node:assert/strict';

import {Address4, Address6} from 'ip-address';

const REQUEST_TIMEOUT_MS = 10_000;

export class IPQuery {
  private static async getIPFromRemote(url: string) {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const text = (await response.text()).trim();
    if (!response.ok) {
      throw new Error(
        `Failed to query IP from ${url}: HTTP ${response.status} ${response.statusText}${text ? ` - ${text}` : ''}`,
      );
    }
    return text;
  }

  static async getIPv4() {
    const ipv4 = await IPQuery.getIPFromRemote('https://api.ipify.org');
    assert.ok(
      Address4.isValid(ipv4),
      `Remote returns an invalid IPv4 address: ${ipv4}.`,
    );
    return ipv4;
  }

  static async getIPv6() {
    const ipv6 = await IPQuery.getIPFromRemote('https://api6.ipify.org');
    assert.ok(
      Address6.isValid(ipv6),
      `Remote returns an invalid IPv6 address: ${ipv6}.`,
    );
    return ipv6;
  }
}
