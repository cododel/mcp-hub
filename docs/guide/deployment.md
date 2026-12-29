# Deployment

For Dokploy use the [production instructions](https://github.com/cododel/mcp-hub/blob/main/deploy/dokploy/README.md).
The CI job publishes `linux/amd64` and `linux/arm64` images with
`sha-<full-commit>` tags and writes the gateway digest to `deploy/production`.
The Compose file on `main` builds from source. To pull a particular release
directly, use the digest from the release manifest.

```sh
docker pull ghcr.io/cododel/mcp-hub@sha256:<digest>
```

## Docker Compose

For a new standalone installation build the [web console example](https://github.com/cododel/mcp-hub/blob/main/docker-compose.example.yml)
from the repository root. Use an empty private directory owned by UID 1000.
On an existing file-based installation keep using the [file-based example](#file-based-configuration) with its original config mount.

```sh
git clone https://github.com/cododel/mcp-hub.git
cd mcp-hub
sudo install -d -m 700 -o 1000 -g 1000 data
export GATEWAY_HOST=mcp.example.net
docker compose -f docker-compose.example.yml up -d --build
```

Replace the hostname with your own. Configure the [reverse proxy](#reverse-proxy)
for `127.0.0.1:7690` and finish [operator setup](/guide/getting-started).
The standalone example uses `./data` for all state. The Dokploy deployment
uses the project volume `production-state`.

## File-based configuration

The [file-based Compose example](https://github.com/cododel/mcp-hub/blob/main/docker-compose.file.example.yml)
retains the read-only `./config` mount, environment expansion and optional
Docker proxy. Prepare `./data` as above. This example expects the external
Docker network `mcp-net`. Create it once with `docker network create mcp-net`
if it does not exist. Configure the public URL, trusted proxies and
[login environment](/reference/environment#environment-based-login).

For a new installation, start with `{"mcpServers":{}}` in `config/mcp.json`.
Use `mcp.json.example` as a catalog. Its command names, image digests and
service addresses are placeholders. Enable only installed and trusted servers.
The Docker entries require a configured policy proxy, disabled in the example.
Use `docker compose -f docker-compose.file.example.yml up -d --build`.
Keep existing configurations and volumes when updating this mode.

To run the file-based gateway without a container, use the Bun version
in `.bun-version`. Set the login environment before starting the process.

```sh
bun install --frozen-lockfile --ignore-scripts
bun --bun run build
CONFIG_PATH=./config/mcp.json DATA_PATH=./data EXTERNAL_URL=https://mcp.example.net bun dist/index.js
```

Outside a container the default port is `3000`. The sections below cover
file-based deployments. Dokploy exposes only the paths in its production guide.

## Reverse proxy

mcp-hub speaks plain HTTP and expects a proxy in front of it. Requirements:

| Requirement | Why |
|---|---|
| TLS termination for `EXTERNAL_URL`'s host | the hub builds OAuth metadata and redirects from that origin |
| Pass `Host` and `X-Forwarded-Proto` | otherwise generated URLs are wrong |
| **Overwrite** `X-Forwarded-For` | an appended header lets clients forge their address — see [Security](/guide/security#trusted-proxies) |
| Response buffering **off** | MCP responses stream |
| Read timeout above 310 s | a tool call may take up to `MCP_CALL_TIMEOUT_MS` (300 s) to answer; a proxy that cuts it sooner cancels it at the child |
| Body limit at or below `MCP_BODY_LIMIT` | reject oversized payloads before they reach the gateway |

### nginx

```nginx
server {
    listen 443 ssl;
    http2 on;
    server_name mcp.example.net;

    # ssl_certificate / ssl_certificate_key …

    client_max_body_size 1m;

    location / {
        proxy_pass http://127.0.0.1:7690;
        proxy_http_version 1.1;

        proxy_set_header Host              $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        # $remote_addr overwrites; $proxy_add_x_forwarded_for would append
        # whatever the client sent.
        proxy_set_header X-Forwarded-For   $remote_addr;
        proxy_set_header Connection        "";

        proxy_buffering    off;
        proxy_cache        off;
        proxy_read_timeout 330s;
        proxy_send_timeout 330s;
    }
}
```

### Caddy

```txt [Caddyfile]
mcp.example.net {
	request_body {
		max_size 1MB
	}
	reverse_proxy 127.0.0.1:7690 {
		flush_interval -1
		transport http {
			read_timeout 330s
		}
	}
}
```

Caddy *appends* to `X-Forwarded-For` by default. Configure
[`trusted_proxies`](https://caddyserver.com/docs/caddyfile/options#trusted-proxies)
in the global options so client-supplied values are discarded, then set
`TRUSTED_PROXIES` to Caddy's address.

## Custom image {#custom-image}

The image includes Bun, `uv`/`uvx`, Python 3 and Git. To run a Bun-compatible stdio MCP in the gateway container, install the reviewed, pinned package at image build time. For a package that requires a different runtime, run it in a separate container and connect to it over private Streamable HTTP.

```dockerfile
FROM ghcr.io/cododel/mcp-hub@sha256:<digest>
USER root
WORKDIR /opt/servers
RUN bun add --exact paperless-mcp@1.2.3
WORKDIR /app
USER 1000:1000
```

Use `bun --bun /opt/servers/node_modules/.bin/paperless-mcp` as the stdio command, after verifying the package on Bun. For a Python MCP, install the pinned tool with `uv tool install` and set `UV_TOOL_DIR` and `UV_TOOL_BIN_DIR` to directories readable by UID 1000.

## Monitoring

| Endpoint | Auth | Use |
|---|---|---|
| `/livez` | none | process liveness — this is what the image `HEALTHCHECK` calls |
| `/health` | Bearer | per-server state; `200` when all are up, `503` when any is not |

`/health` returns each server's `state`, its `restarts` counter, its tool count,
the calls it has in flight and whether it is part of `/hub`:

```json
{
  "status": "degraded",
  "servers": {
    "paperless":     { "state": "up",           "kind": "stdio",  "restarts": 0, "tools": 14, "inFlight": 1, "hub": true },
    "homeassistant": { "state": "down",         "kind": "remote", "restarts": 3, "tools": 0,  "inFlight": 0, "hub": true },
    "some-saas":     { "state": "unauthorized", "kind": "remote", "restarts": 0, "tools": 0,  "inFlight": 0, "hub": true }
  }
}
```

`unauthorized` is the one state a restart cannot clear: that upstream needs
`mcp-hub-admin upstream login <name>`. See the
[admin CLI reference](/reference/admin-cli#upstream).

A degraded child deliberately does **not** mark the container unhealthy —
restarting the whole hub would not fix one broken upstream.

::: tip Point external monitoring at /livez
`/health` needs a bearer token. An external monitor that polls it without one
gets a constant stream of 401s and, worse, tells you nothing.
:::

## Logging to a file {#fail2ban}

`LOG_FILE=/data/mcp-hub.log` mirrors every hub log line into that file with an
ISO-8601 UTC prefix, leaving console output untouched — `docker logs` keeps
working.

Only the hub's own lines are mirrored. The stdio children inherit `stderr`
directly, so their output stays in the container log and the file stays small.

::: details Why not read the container log instead
Two dead ends, both worth knowing about:

The Docker **`json-file`** path contains the container ID and changes on every
recreate, so a fail2ban jail pointed at it silently stops matching after the
next `docker compose up`.

The **`journald`** driver maps *all* stderr to priority `err`. An MCP server
must keep stdout free for the protocol and therefore logs everything —
including routine informational lines — to stderr. Every one of them then shows
up as a system error and drowns host-level error monitoring.
:::

Rotate the file with logrotate. `copytruncate` is required: the hub holds the
file open, so a renamed file would keep receiving writes.

```
/path/to/data/mcp-hub.log {
    weekly
    rotate 8
    compress
    missingok
    notifempty
    copytruncate
}
```

### fail2ban jail

```ini
# /etc/fail2ban/filter.d/mcp-hub-auth.conf
[Definition]
failregex = mcp-hub: authentication failure from <HOST>\s*$
            mcp-hub: login rate limit exceeded from <HOST>\s*$
            mcp-hub: consent with an invalid CSRF token from <HOST>\s*$
ignoreregex =
```

With [two-factor login](/guide/two-factor) on, a wrong password still logs
`authentication failure`. A wrong or reused code after a correct password logs
`second-factor failure from <ip>` or
`second-factor code reused, attempt from <ip>` instead, and those are left out
of the filter on purpose. Only someone who
knows the password can produce them, the hub already pauses such attempts on
its own, and banning on them would lock you out for a typo on your phone.

```ini
# /etc/fail2ban/jail.d/mcp-hub.conf
[mcp-hub-auth]
enabled  = true
filter   = mcp-hub-auth
logpath  = /path/to/data/mcp-hub.log
maxretry = 5
findtime = 1h
bantime  = 24h
banaction = iptables-allports
```

::: warning Bans have to land in DOCKER-USER
When the hub is published through a container-based reverse proxy, that traffic
arrives via DNAT and traverses `FORWARD` — it never passes `INPUT`. A jail
writing to `INPUT` bans nothing. Use the `DOCKER-USER` chain.

Also check any *generic* 401 jail you run against the proxy's access log:
the MCP authorization flow produces legitimate 401 responses on every new
connection, and such a jail will happily ban your own clients. Exclude the
hub's vhost.
:::

## Managing clients

The CLI shares `/data` with the running hub. Each side re-reads the state file
before it reads or writes, so the hub does not need to be stopped and a change
is visible to it on the next request:

```sh
docker exec mcp-hub bun /app/dist/admin.js clients list
docker exec mcp-hub bun /app/dist/admin.js clients revoke CLIENT_ID
docker exec mcp-hub bun /app/dist/admin.js clients delete CLIENT_ID
docker exec mcp-hub bun /app/dist/admin.js clients prune --dry-run
docker exec mcp-hub bun /app/dist/admin.js clients add --name "Legacy app" --redirect-uri https://app.example/cb
```

`revoke` removes the approval and every refresh token, and rejects
already-issued access tokens immediately; the registration itself stays, so the
client can be approved again. `delete` removes the registration too. `prune`
applies the [lifecycle rules](/guide/client-registration#registrations-do-not-accumulate)
on demand. `add` issues a `client_id` and secret by hand, for a client that can
do neither dynamic registration nor a metadata document — it is approved on
creation and is never touched by the lifecycle rules.

## Authorizing an upstream

A remote server with an [`oauth` block](/guide/configuration#upstreams-that-speak-oauth)
that uses the `authorization_code` grant needs one browser visit before it can
connect. Until then it sits in `unauthorized` and says so in `/health`:

```sh
docker exec mcp-hub bun /app/dist/admin.js upstream list
docker exec mcp-hub bun /app/dist/admin.js upstream login some-saas
```

`login` prints a URL. Open it in a browser **that is signed in to this hub** —
the callback requires both a signed, single-use `state` and a valid hub session
— and the server comes up on its own. `status`, `register`, `refresh` and
`logout` round it out; the full list is in the
[admin CLI reference](/reference/admin-cli).

`upstream` commands read `CONFIG_PATH` as well as `DATA_PATH`, so run them
inside the hub container where both are already set.

When the CLI executables are on PATH, the same commands are `mcp-hub-admin clients list`,
`mcp-hub-admin upstream login <server>` and so on, with `DATA_PATH` — and, for
`upstream`, `CONFIG_PATH` — pointing at the same files the hub uses.

## API tokens

Use this section for file-based routing. Managed MCP routes require an OAuth access token.

The same CLI mints, lists and revokes the long-lived tokens used by
[API clients that cannot do OAuth](/guide/client-compatibility#camp-2-api-clients-use-an-api-token):

```sh
docker exec mcp-hub bun /app/dist/admin.js tokens create --resource hub --days 90 --label "openai"
docker exec mcp-hub bun /app/dist/admin.js tokens list
docker exec mcp-hub bun /app/dist/admin.js tokens revoke TOKEN_ID
```

`tokens create` needs `EXTERNAL_URL` in the environment (compose provides it)
and prints the token exactly once — only its metadata record is stored, which
is what makes it listable and revocable. Revocation takes effect immediately:
the record is gone, so verification refuses the JWT even before it expires.

Hub and CLI mutations are serialized by a cross-process lock and reload the
latest `state.json` while holding it. Tokens created or revoked while the hub
runs therefore take effect without restarting it, and concurrent mutations do
not lose tokens or resurrect revocations.
