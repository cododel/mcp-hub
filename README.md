# ![MCP Hub by Cododel — Self-hosted OAuth gateway](.github/assets/mcp-hub.svg)

[![CI](https://github.com/cododel/mcp-hub/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/cododel/mcp-hub/actions/workflows/ci.yml)
[**Quick start**](#quick-start) · [Dokploy](deploy/dokploy/README.md) · [Docker Compose](docs/guide/deployment.md#docker-compose) · [Security](SECURITY.md) · [MIT license](LICENSE)

Publish multiple [Model Context Protocol](https://modelcontextprotocol.io/) servers under one HTTPS domain. **MCP Hub** gives each server its own URL protected by OAuth. Use the web console to manage client access and choose which tools require approval.

For example, connect a task tracker at `https://mcp.example.net/mcp/tasks` and an analytics server at `https://mcp.example.net/mcp/analytics`. Give ChatGPT access to tasks, allow searches, require confirmation before creating a task and hide deletion entirely. Analytics stays separate until you grant access.

## What you control

| In the console | What you can do |
| --- | --- |
| **Servers** | Connect an HTTP MCP server using OAuth, a bearer token, Basic auth or custom headers. Test the connection and publish selected tools without restarting the gateway. |
| **Tool permissions** | Choose **Hidden**, **Allow**, **Confirm each call** or **Timed approval** for each tool. |
| **Approvals** | Inspect the requesting client, tool and arguments before approving a call. |
| **Clients** | Pause or revoke access to one server while keeping the client's other connections active. |

The client signs in to MCP Hub. The hub authenticates separately with each upstream server. The managed examples accept ChatGPT client metadata by default. For other clients, review [client registration](docs/guide/client-registration.md).

## Quick start

You need an HTTPS hostname, an authenticator app and an HTTP MCP server you trust.

### 1. Deploy the gateway

**[Dokploy](deploy/dokploy/README.md)** · Select `cododel/mcp-hub`, branch `deploy/production` and Compose path `./deploy/dokploy/production/compose.yaml`. Set `GATEWAY_HOST` to your hostname without the scheme. Configure the private network and HTTPS routes in the guide. CI pins the verified image digest on this branch. Dokploy can deploy each update through the GitHub App.

**[Standalone Docker Compose](docs/guide/deployment.md#docker-compose)** · For a new installation on Linux, replace the example hostname and build from source.

```sh
git clone https://github.com/cododel/mcp-hub.git
cd mcp-hub
sudo install -d -m 700 -o 1000 -g 1000 data
export GATEWAY_HOST=mcp.example.net
docker compose -f docker-compose.example.yml up -d --build
```

Point your [HTTPS reverse proxy](docs/guide/deployment.md#reverse-proxy) at `127.0.0.1:7690`. The standalone example expects a public HTTPS upstream.

### 2. Set up your account

Open `/setup` on your gateway within 15 minutes of first start. Enter the one-time code from the private container logs, set a password and enrol your authenticator. Wait for the next TOTP code before signing in at `/admin/`.

### 3. Publish your first server

1. Open **Servers → Add server**. Enter the upstream URL, choose a public path such as `tasks` and select an authentication method.
2. Click **Test connection**. For interactive OAuth, follow **Sign in with provider**, then return to the original tab and click **Check authorization**.
3. Review tool permissions and click **Publish server**. Copy the published `/mcp/<slug>` URL into your MCP client.
4. Authorize the client and try a permitted read. Check its server grants under **Clients**.

## Operations

- **State and recovery.** Run one gateway replica. Keep the same `/data` volume across upgrades and back it up privately. It holds operator credentials, signing keys, client grants and upstream tokens. See [backup and recovery](deploy/dokploy/README.md#back-up-restore-and-roll-back).
- **Existing file-based installations.** Keep your `/config` mount and use the [file-based Compose example](docker-compose.file.example.yml). The gateway and Docker proxy run on Bun. Check any stdio command that expects Node.js before upgrading.
- **Isolation.** Only run trusted stdio programs inside the gateway. For servers that need a different runtime, use separate containers connected over private Streamable HTTP. Read the [trust model](SECURITY.md#trust-model) and [sandboxing guide](docs/guide/sandboxing.md).

[Local demo](docs/guide/demo.md) · [Configuration](docs/guide/configuration.md) · [Admin CLI](docs/reference/admin-cli.md) · [Contributing](CONTRIBUTING.md)

Maintained by [Cododel](https://github.com/cododel). Based on [ni-c/mcp-hub](https://github.com/ni-c/mcp-hub) by Willi Thiel. Distributed under the [MIT License](LICENSE).
