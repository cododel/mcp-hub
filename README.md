# MCP Hub

Self-hosted OAuth gateway for HTTP MCP servers, with a web console and per-tool approvals.

## Run on Dokploy

1. Connect `cododel/mcp-hub` on the CI-generated branch `deploy/production` and select `deploy/dokploy/production/compose.yaml`.
2. Set `GATEWAY_HOST` if the default hostname needs to change and configure the ingress routes and private MCP network in the [Dokploy deployment guide](deploy/dokploy/README.md).
3. On a new installation, open `/setup` with the one-time code from the container logs and set the operator password and TOTP.
4. Open `/admin/` and add an HTTP MCP server. Set its upstream authentication, test the connection, choose which tools to expose and publish it.
5. Point your OAuth client to the published `/mcp/<slug>` URL. Use the console to review tool approvals and revoke access.

The production Compose file mounts persistent state at `/data`. Keep the same volume across deployments and include it in backups.

## Runtime and upgrades

The gateway and Docker proxy run on Bun. A managed HTTP MCP keeps its connection settings, OAuth state and operator credentials in the existing `/data` volume. MCPs that require another runtime can run in their own containers and connect over private Streamable HTTP.

For a file-configured stdio MCP, review its `command` before deploying the Bun image. Update commands such as `node path/to/server.js` to `bun path/to/server.js` after verifying compatibility, or move the MCP to a separate container.

## Development

See [Contributing](CONTRIBUTING.md) for local checks and [Security](SECURITY.md) for the trust model.

Based on [ni-c/mcp-hub](https://github.com/ni-c/mcp-hub) by Willi Thiel. Distributed under the [MIT License](LICENSE).
