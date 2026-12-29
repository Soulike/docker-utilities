# Vultr DDNS

Keeps configured Vultr DNS records synchronized with the host's externally visible IPv4 and IPv6 addresses.

## Language

**Zone**:
The root DNS domain managed on Vultr that owns all **Target Records**.
_Avoid_: Domain, host

**Target Record**:
A configured `(record name, record type)` entry within a **Zone**—either an IPv4 `A` record or an IPv6 `AAAA` record, including the zone apex—kept pointing at the host's **Observed IP**.
_Avoid_: Subdomain, entry

**Observed IP**:
The host's current externally visible outbound IPv4 or IPv6 address, intentionally including rotating temporary IPv6 addresses when the host uses them for outbound traffic.
_Avoid_: Local IP, interface address

**Sync Interval**:
The cadence at which `vultr-ddns` checks the **Observed IP** for changes.
_Avoid_: TTL, cache lifetime

**Record TTL**:
The DNS cache lifetime in seconds stored on a **Target Record** for downstream resolvers, independent of the **Sync Interval**.
_Avoid_: Interval, poll period
