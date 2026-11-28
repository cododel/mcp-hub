# MCP Hub

Self-hosted OAuth gateway for HTTP MCP servers, with a web console and per-tool approvals.

## Run on Dokploy

1. Connect `cododel/mcp-hub` on `main` and select `deploy/dokploy/production/compose.yaml`.
2. Set the gateway hostname and configure the ingress routes and private MCP network in the [Dokploy deployment guide](deploy/dokploy/README.md).
3. On a new installation, open `/setup` with the one-time code from the container logs and set the operator password and TOTP.
4. Open `/admin/` and add an HTTP MCP server. Set its upstream authentication, test the connection, choose which tools to expose and publish it.
5. Point your OAuth client to the published `/mcp/<slug>` URL. Use the console to review tool approvals and revoke access.

The production Compose file mounts persistent state at `/data`. Keep the same volume across deployments and include it in backups.

## Development

See [Contributing](CONTRIBUTING.md) for local checks and [Security](SECURITY.md) for the trust model.

Based on [ni-c/mcp-hub](https://github.com/ni-c/mcp-hub) by Willi Thiel. Distributed under the [MIT License](LICENSE).
