# Publish outbound observed IPv6 addresses via external HTTP

`vultr-ddns` discovers the host's IPv6 address by querying external HTTPS IP-echo endpoints from the host network rather than inspecting local network interfaces or combining a prefix with a fixed interface suffix. This intentionally publishes the host's outbound RFC 4941 temporary IPv6 address when privacy extensions are enabled.

## Considered Options

- **Local interface inspection (`os.networkInterfaces()`)**: Rejected because we specifically want the externally observed outbound temporary IPv6 address published, not a permanent interface identifier.
- **Prefix + fixed `ipv6_suffix`**: Rejected for the same reason—avoiding a fixed permanent IPv6 host identifier in DNS is deliberate.

## Consequences

- `compose.yaml` retains `network_mode: "host"` so outbound IPv6 source selection matches the host.
- Future contributors should not replace external IPv6 discovery with permanent local-interface address selection.
