import {Address4, Address6} from 'ip-address';

import type {DnsRecordType} from './config.ts';

export function canonicalizeIpAddress(
  type: DnsRecordType,
  value: string,
): string | undefined {
  switch (type) {
    case 'A': {
      if (!Address4.isValid(value)) {
        return undefined;
      }
      const address = new Address4(value);
      if (address.parsedSubnet !== '') {
        return undefined;
      }
      return address.correctForm();
    }
    case 'AAAA': {
      if (!Address6.isValid(value)) {
        return undefined;
      }
      const address = new Address6(value);
      if (address.parsedSubnet !== '' || address.zone !== '') {
        return undefined;
      }
      return address.canonicalForm();
    }
  }
}
