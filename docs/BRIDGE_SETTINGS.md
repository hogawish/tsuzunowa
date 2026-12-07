# Bridge integration settings

Open **Settings → App settings → Integrations** to find the Bridge administration
entry point, MCP/REST URLs, API documentation and a setup checklist.

The server operator configures only a public base URL in the server's CONFIG JSON:

```json
{
  "integrations": {
    "bridge": { "baseUrl": "https://bridge.example.com/" }
  }
}
```

Use the address reachable by users, including any reverse-proxy prefix. For a
local installation it may be `http://localhost:18786/`; localhost refers to the
device running the browser/client, not automatically the Tsuzunowa server.
Restart the API after changing CONFIG. Existing clients receive the setting
through normal server configuration sync. Omit `integrations` when not using
Bridge; older servers still work and the settings page explains what's missing.

Only HTTP(S) base URLs without user information, query parameters or fragments
are accepted. The configuration is public metadata from `/config`, not a place
for credentials. The UI defensively validates URLs even when connected to an
older/untrusted server. Proxy deployments must serve `admin`, `docs`, `v1` and
`mcp/` beneath the configured prefix.

The page does not probe Bridge, receive or store API keys, proxy administration,
forward the Tsuzunowa login, or grant Bridge administration rights. “Connection
address configured” is not an authenticated health check. Administration opens
separately with `noopener noreferrer`. Keys remain managed by the Bridge
operator, account permissions by Tsuzunowa, and client secrets by each client.
The copyable MCP example contains `YOUR_BRIDGE_API_KEY`, never a real key.

No schema migration, account creation or permission changes are required.
