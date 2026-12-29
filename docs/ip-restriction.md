# IP restriction

Server operators can limit the whole server to a list of IP addresses and ranges
in **Server administration → Security → IP restriction**. It is off by default,
and a server that leaves it off behaves as before.

While it is on, every request from another address is refused: sign-in, sync,
attachments, Agent keys, management keys and open WebSocket connections. There
are no exceptions for Agents, bridges or import tools. Add the address of the
machine that runs them.

It does not cover:

- The files of the web app itself, which the web server delivers
- Data that is already stored on a device. Pages saved there stay readable
- An upload or download that already started. The next request is refused

## Before turning it on

1. Set [`trustedProxies`](trusted-proxies.md). List only the addresses of your
   own proxies, or use `"direct"` when there is none. Without it the switch stays
   disabled, because the server cannot rely on the addresses it sees.
2. Open **IP restriction** and compare "Your address" with the public address of
   your network. If it shows the address of a proxy or a container, fix the
   configuration first. The screen reports what it can detect, but it cannot
   detect every chain of proxies.
3. Update desktop apps. Older versions show a refusal as an ordinary error.

In Docker, visitors who reach a published port through `localhost`, or through
IPv6 on an IPv4 network, can all appear as the gateway of the container network.
The server refuses such an address in the list when it is on that network
itself. It cannot recognize the gateway of a network that only the proxy is on.
The screen therefore warns about every private address. Continue with one only
if people reach the server over a local network or a VPN.

## Turning it on

Add the ranges, for example `192.0.2.0/24` or `2001:db8::/32`, and review them.
The review lists the devices of the last 30 days and the keys that would be
refused. The address of a key is known only once the key is used after the
update that added this feature. Then confirm that it is you, with your password
or with Google.

The server does not save a list without your own address. Turning the
restriction on or removing addresses applies for 10 minutes. Select **Keep** in
that time; otherwise the previous settings apply again, even if the server
restarted in between. Turning it off and only adding addresses need no
confirmation.

People who are refused stay signed in, and what they wrote stays on their device
until they connect from an allowed address. The app shows them their address so
that they can pass it on, but never the list.

## If nobody can get in

Add this to the server configuration and restart the server:

```json
{ "administration": { "ipRestriction": "off" } }
```

This overrides the settings on the screen without changing them. The screen
shows that it is in use, and the history records it. Remove it and restart to
return to the saved settings.

## Operating notes

- `GET /config` from inside the server's own container keeps working, for the
  health check of the Compose files. A health check from anywhere else needs its
  address in the list.
- A server that cannot read the settings answers 503 for as long as that lasts:
  at startup, and after 30 seconds while the restriction is on. It recovers
  within a few seconds after the database returns.
- Before switching between the built-in gateway and an external proxy, turn off
  IP restriction or update `trustedProxies` at the same time. With an incorrect
  proxy setting the server can refuse everyone. Verify access from an allowed
  address before turning the restriction back on.
- With several servers, the screen shows when some have not applied the current
  settings yet.
- Refusals are logged once a minute per address.
