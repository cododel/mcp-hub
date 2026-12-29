# Getting started

Use the web console to publish an HTTP MCP server at `https://<host>/mcp/<slug>`.
You need a hostname with HTTPS, an authenticator app and an MCP server you trust.

## 1. Choose a deployment

**Dokploy.** Select `cododel/mcp-hub`, branch `deploy/production`, path
`./deploy/dokploy/production/compose.yaml`. The branch contains the verified
image digest. For a different domain set `GATEWAY_HOST` to the hostname alone.
Create the external `mcp-private` network and map the allowed HTTPS paths to
`gateway` on port 80. Follow the [Dokploy guide](https://github.com/cododel/mcp-hub/blob/main/deploy/dokploy/README.md)
for the route list, backup and updates. Keep the project and volume on upgrades.

**Standalone Docker Compose.** In a fresh checkout use the
[standalone instructions](/guide/deployment#docker-compose). This builds
locally and binds port 7690 on loopback. Point your TLS proxy at that port
before setup. Use a public HTTPS upstream with this example. Private Docker
services over HTTP require the `mcpprivate` interface and a service name,
as in the Dokploy template. Both examples allow ChatGPT client metadata by default.

## 2. Enrol the operator

Read the one-time setup code in the private gateway logs. Open `/setup` on
the configured HTTPS origin within 15 minutes. Set the password, scan the QR
code and confirm a code from your authenticator. Wait for the next code
before logging in to `/admin/`. Setup closes once credentials are saved.
If the first code expired, restart the unconfigured gateway to issue another.

Keep one replica and back up the whole private `/data` volume. It contains
the operator credentials, signing keys, registrations and upstream tokens.
An existing installation with an operator already configured skips setup.

## 3. Publish a server

1. Open **Servers → Add server**. Choose a name, path identifier, transport,
   upstream URL and authentication method.
2. Select **Test connection**. For interactive OAuth, follow **Sign in with
   provider** and return to **Check authorization** in the original tab.
3. Review tool permissions, publish the server and copy its public URL.
4. In the client use that exact URL, complete the hub login and approve the
   resource. Verify a permitted read. Review grants under **Clients**.

The inbound client policy is independent of the provider login. See
[client registration](/guide/client-registration) before adding other clients.

## Other configurations

The [local demo](/guide/demo) uses synthetic data. For stdio, Docker sandbox
servers or a manually maintained `mcp.json`, see the
[file-based example](/guide/deployment#file-based-configuration).
Those examples use different routes and operator settings.
