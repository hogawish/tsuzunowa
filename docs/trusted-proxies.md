# Trusted proxies

The server counts sign-in attempts per client address. Behind a reverse proxy,
it learns that address from the `X-Forwarded-For` header the proxy adds.
`trustedProxies` names the proxies whose header is accepted.

```json
{
  "trustedProxies": ["192.0.2.10", "198.51.100.0/28"]
}
```

- Each entry is an IP address or a CIDR range, or an `env://` or `file://`
  reference to one. Host names are not accepted, and an invalid entry stops the
  server at startup.
- List every proxy between the visitor and the server, as the server sees it. In
  Docker this is usually the proxy container's address or its network's range.
  Keep the ranges as narrow as possible.
- The proxy must add the visitor's address to `X-Forwarded-For`. When
  `trustedProxies` is set, `CF-Connecting-IP` is not read.
- `"trustedProxies": "direct"` means that no proxy is in front of the server.
  `[]` means the same.

[Restricting the server to some IP addresses](ip-restriction.md) needs this
setting.

With the gateway in `hosting/docker/release.yaml`, the address is always the same:
see [the visitor's address](gateway.md#the-visitors-address).

## Updating

Nothing changes until the setting is added. Without it, forwarded addresses are
accepted as before and the server logs a warning at startup.

A list that leaves out the real proxy makes everyone behind it share one
address, and so one sign-in limit. Check it right after the change:

1. Open `/config` on the server's address from two devices on different networks,
   for example a computer and a phone on mobile data.
2. The `ip` values must differ, and each must be that device's public address.
3. If both show the proxy's address, add that address to the list, or remove the
   setting to return to the previous behaviour, and restart the server.
