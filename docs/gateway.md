# The built-in gateway

`hosting/docker/release.yaml` publishes one service, `web`. It runs
[Caddy](https://caddyserver.com/), which handles HTTPS, renews certificates,
serves the app, and passes the API and its WebSockets on to the server. The
server, PostgreSQL and Valkey have no ports on the host.

Without any settings it answers on `http://localhost:4000`, for this computer
only. In **Add a server**, enter `http://localhost:4000/config`.

If browsers already use this server at another address, follow
[the steps for changing it](container-images.md#change-the-servers-address), so
that no edits are lost.

## Choose a certificate

Put the settings in an `.env` file next to `release.yaml`, or pass a file with
`--env-file`. Then run `docker compose -p <project> -f release.yaml up -d --wait`.

**A public certificate**, issued and renewed automatically. The name must be in
public DNS, and port 80 or 443 must be reachable from the internet.

```dotenv
TSUZUNOWA_SITE_ADDRESS=notes.example.com
TSUZUNOWA_BIND_ADDRESS=0.0.0.0
TSUZUNOWA_HTTP_PORT=80
TSUZUNOWA_HTTPS_PORT=443
```

**A certificate from Caddy's own authority**, for a name that exists only in
your network. Add this line to the settings above:

```dotenv
TSUZUNOWA_CERTIFICATE=internal
```

Every device must trust the authority's root certificate. Until it does, the
browser refuses the app's service worker and pages stay empty. Copy the root
certificate out and install it on the devices:

```sh
docker compose -p <project> -f release.yaml cp \
  web:/data/caddy/pki/authorities/local/root.crt ./root.crt
```

**HTTPS handled in front of the gateway.** A load balancer that ends HTTPS can
send everything to the gateway's HTTP port. Leave `TSUZUNOWA_SITE_ADDRESS`
unset and name the load balancer, so that the visitor's address it reports is
accepted:

```dotenv
TSUZUNOWA_BIND_ADDRESS=192.0.2.20
TSUZUNOWA_HTTP_PORT=80
TSUZUNOWA_EXTERNAL_PROXIES=192.0.2.10
```

## Name the operator of a new server

By default anyone who can reach a new server can register. For an organization,
add this line before the first start. The server then waits until you open the
link in its log, and you become [its operator](first-operator.md):

```dotenv
TSUZUNOWA_SETUP_LINK=true
```

## Settings

| Setting                      | Default     | Meaning                                                                                                       |
| ---------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------- |
| `TSUZUNOWA_SITE_ADDRESS`     | `http://`   | The name people open. Separate several with a comma and a space. `http://` answers to any name, without HTTPS |
| `TSUZUNOWA_CERTIFICATE`      | `public`    | `public` or `internal`                                                                                        |
| `TSUZUNOWA_BIND_ADDRESS`     | `127.0.0.1` | The host address to listen on. `0.0.0.0` accepts other computers                                              |
| `TSUZUNOWA_HTTP_PORT`        | `4000`      | The host port for HTTP                                                                                        |
| `TSUZUNOWA_HTTPS_PORT`       | `4443`      | The host port for HTTPS                                                                                       |
| `TSUZUNOWA_API_PREFIX`       | empty       | Set to `/api` when the server's `config.json` sets `"pathPrefix": "api"`                                      |
| `TSUZUNOWA_EXTERNAL_PROXIES` | empty       | Addresses or ranges of proxies in front of the gateway, separated by spaces                                   |
| `TSUZUNOWA_GATEWAY_SUBNET`   | `10.213.77` | First three parts of the private network between the gateway and the server                                   |

Change `TSUZUNOWA_GATEWAY_SUBNET` if that range is in use in your network, or to
run a second stack on the same host.

HTTP requests are redirected to HTTPS on port 443. If you publish HTTPS on
another port, open the `https://` address with its port directly.

A change to the settings recreates the `web` container. Open pages reconnect by
themselves within about a minute.

## Keep the certificates

The `caddy` volume holds the certificates and their private keys. Keep it across
updates. If the internal authority is lost, every device needs the new root
certificate. A backup of this volume contains private keys, so store it as one.

### Move an internal authority from another Caddy

Devices that already trust the root certificate of another Caddy keep working
if the gateway uses the same root. Do this before the gateway starts for the
first time. `OLD` is the volume or directory mounted at `/data` in the other
Caddy, which can keep running.

```sh
PROJECT=tsuzunowa
OLD=other_caddy_data

docker volume create --label com.docker.compose.project=$PROJECT \
  --label com.docker.compose.volume=caddy ${PROJECT}_caddy

docker run --rm --network none --user 0 \
  -v "$OLD:/old:ro" -v "${PROJECT}_caddy:/new" --entrypoint sh \
  "$(docker compose -p $PROJECT -f release.yaml config --images web | grep web)" -ec '
    from=/old/caddy/pki/authorities/local to=/new/caddy/pki/authorities/local
    test -s $from/root.crt && test -s $from/root.key
    test ! -e /new/caddy/pki
    umask 077
    mkdir -p $to
    cp $from/root.crt $from/root.key $to/
    chown -R 1000:1000 /new/caddy
    cmp $from/root.crt $to/root.crt && echo "The root is in place."'
```

This prints no key. The gateway issues its own certificates from that root when
it starts. Anyone who can read the volume can issue certificates your devices
trust, so remove copies you no longer need.

## Use your own proxy instead

Add `external-proxy.yaml` when a reverse proxy or load balancer already handles
HTTPS and routing. The `web` service then serves the app's files only.

```sh
docker compose -p <project> -f release.yaml -f external-proxy.yaml up -d --wait
```

| Path                               | Send to          |
| ---------------------------------- | ---------------- |
| `/config`, `/client/*`, `/agent/*` | `127.0.0.1:3000` |
| Everything else                    | `127.0.0.1:4000` |

These are the ports without any settings. To change from the gateway to this
arrangement, see [going back](container-images.md#go-back-to-the-two-addresses).

The proxy must pass WebSocket upgrades, allow large request bodies, and replace
any `X-Forwarded-For` header sent by the visitor. `TSUZUNOWA_BIND_ADDRESS`,
`TSUZUNOWA_API_PORT` and `TSUZUNOWA_HTTP_PORT` change where the two services
listen.

The Kubernetes chart installs the server without the Web image, so nothing
changes there.

## The visitor's address

The gateway discards the address headers a visitor sends and reports the
address the connection came from. Requests reach the server from one fixed
address, `10.213.77.2` by default.

Forged headers therefore have no effect, even without `trustedProxies` in the
server's `config.json`. If you use that setting, name exactly this address, and
change it together with `TSUZUNOWA_GATEWAY_SUBNET`:

```json
{ "trustedProxies": ["10.213.77.2"] }
```

Leave out `TSUZUNOWA_EXTERNAL_PROXIES` here: the gateway already reports the
visitor behind them. With `external-proxy.yaml`, name your own proxy as the
server sees it instead. See [trusted proxies](trusted-proxies.md).

Open `/config` on two computers. The `ip` values must be the computers' own
addresses. If both show `10.213.77.1`, the network's own address, Docker
replaced them:

- **IPv6.** Docker replaces the address of an IPv6 visitor when the container has
  only IPv4. `TSUZUNOWA_BIND_ADDRESS=0.0.0.0` accepts IPv4 only. To accept both,
  add this file to the command with `-f`:

  ```yaml
  services:
    web:
      ports: !override
        - '0.0.0.0:80:8080'
        - '0.0.0.0:443:8443'
        - '[::]:80:8080'
        - '[::]:443:8443'
  networks:
    gateway:
      enable_ipv6: true
  ```

  An existing network keeps its old setting. Run `down` without `--volumes`
  once, then `up` again.

- **Requests from the Docker host itself** always show the Docker address.
- **Docker Desktop and rootless Docker** may replace every visitor's address.
  Use Docker Engine on Linux for a shared server.
