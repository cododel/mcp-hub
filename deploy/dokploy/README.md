# Personal MCP gateway on Dokploy

Dokploy builds this checkout with its pinned Dockerfile. The image built by Dokploy is a new artifact and needs its own scan and acceptance before promotion. The staging fixtures are Umami analytics and a synthetic writer. The writer prints one counter line per effect and keeps the count in memory until its process restarts.

## Deploy the production gateway

1. Select `deploy/dokploy/production/compose.yaml` in a separate Dokploy **Docker Compose** project. Use the [production environment template](production/.env.example) in **Environment**. Dokploy builds the repository Dockerfile from the selected Git revision for the host architecture. The Dockerfile uses a digest-pinned Bun image.
2. Create the shared Docker network once with `docker network create --internal mcp-private` and attach only the gateway and the intended MCP services. Declare the network as external in those Compose projects. Dokploy supplies the ingress network. The gateway ignores forwarded client IPs and uses a shared login rate limit, so changing the Traefik address needs no configuration change. Keep the same Dokploy project and `production-state` volume across updates.
3. The default hostname is `mcp-hub.cododel.dev`. The gateway starts with an empty registry. After operator setup, open `/admin/` to register an HTTP MCP, configure its upstream authentication, test its connection, choose the published tools and publish. Production settings and upstream credentials live in the private `production-state` volume. Back up that volume with its credentials. Each published server has a separate `/mcp/<slug>` OAuth resource. Changes apply without a redeploy.
4. In **Domains**, point each of the paths below to service `gateway` on container port `80`. Use host `mcp-hub.cododel.dev`, enable HTTPS, choose the certificate provider configured on the host and leave **Strip Path** disabled and **Internal Path** empty. Keep the list scoped to setup, OAuth and the MCP routes you intend to publish. [Dokploy Domains](https://docs.dokploy.com/docs/core/docker-compose/domains)
5. Check **Preview Compose** for the injected Traefik routing and network. If staging currently uses the same host, switch it to `mcp-stage.cododel.dev` or stop its router before cutover. Reauthorize staging connectors on production. Check public discovery and a permitted read, then verify `/hub`, `/health` and the staging writer are unavailable through the production proxy.

When upgrading from the file-configured gateway, keep a backup of the existing state volume and configuration. The console starts with its own registry. Add each previous MCP in **Servers**, test it, review its tool policies and publish. Reconnect clients using the new resource URL and approve access for that resource. Existing operator credentials on the same volume continue to work.

On first start, read the one-time setup code in **Logs**, then open `https://mcp-hub.cododel.dev/setup`. Enter the code, set a password, scan the QR code in an authenticator app and confirm its current code. The setup code is valid for 15 minutes. Restart an unconfigured gateway to refresh it. Keep bootstrap logs private and confirm the logs are excluded from external shippers. After saving, `/setup` returns 404. Wait for the next authenticator code before signing in. Use a single gateway replica. If both factors are lost, run `bun dist/admin.js operator recover --confirm` in the gateway container, restart the gateway, then repeat setup with its new code. This preserves the existing client authorizations.

The deployment records the Git revision. The local image is produced at deploy time, and changes to the package sources can affect a rebuild. Set the optional `APT_SECURITY_EPOCH` to the current UTC date when you need to refresh the Debian package layer.

Create one domain entry per path for the same host:

| Purpose | Paths |
| --- | --- |
| First-time setup and console | `/setup`, `/admin` |
| Tool approval links | `/unlock/r/` |
| Upstream OAuth | `/upstream/callback`, `/.well-known/mcp-hub-client` |
| OAuth | `/authorize`, `/interaction`, `/token`, `/revoke`, `/jwks` |
| Discovery | `/.well-known/openid-configuration`, `/.well-known/oauth-authorization-server`, `/.well-known/oauth-protected-resource` |
| Published MCPs | `/mcp/` covers each published slug, for example `/mcp/umami` |

The discovery prefix needs to include the resource-specific suffix. The authorization and interaction prefixes need to include their browser redirect paths. Verify that Preview Compose generates these prefix matches.

## Set up a staging instance

1. Use the gateway hostname `mcp-hub.cododel.dev` and its own state volume. Dokploy builds for the host architecture. Set `APT_SECURITY_EPOCH` to the current UTC date for each security rebuild. The earlier image scan covers linux/amd64 at commit `c99fe0d`. Review the runtime approval before exposing the service publicly. See [the image review](image-review.md).
2. Select the branch containing the approval fix and this deployment directory. Point Dokploy Compose at `deploy/dokploy/compose.yaml` in a checkout containing the sibling config directory and writer module. Use the explicit Traefik labels in Compose. Set a distinct `TRAEFIK_RESOURCE_NAME` for each instance sharing a Traefik provider, such as `cododel-mcp-hub`. This name identifies both the router and its service. A second host-wide router created by the Domains UI would also route paths that the allowlist omits. Confirm the configured entrypoint and TLS resolver exist.
3. Supply the values listed in `.env.example` using deployment secrets. Use a bcrypt operator password hash, a newly provisioned TOTP secret and a separate high-entropy writer credential. Protect access to the Docker daemon and Dokploy secret settings. Limit trusted proxy addresses to the Traefik instance. Disable access-log headers, redact query strings and check gateway and proxy logs using synthetic credentials before admitting real data.
4. Connect the gateway to a private network shared only with the intended Umami HTTP frontend. Set `MCP_ENABLED=1` on the staging Umami installation. Create an API key owned by an account with viewer access to the test website. Use its complete key and the internal URL ending in `/mcp`. Allowlist only `list_websites` and `get_website_stats`. If Umami's web interface already has a public hostname, block its native /mcp path on that public router and verify it from outside. The gateway reaches /mcp over the private network. Verify website membership with a second, inaccessible test site. [Umami tools and setup](https://github.com/umami-software/umami/blob/v3.5.0/packages/mcp/README.md)
5. Configure outbound filtering at the host/network boundary. Permit DNS through the designated resolver, the private MCP endpoints and HTTPS access to the allowed ChatGPT CIMD origin. Docker network membership alone does not implement an outbound allowlist. Verify the effective policy from staging. The writer has only an internal network.

## Accept the two connectors

Use ChatGPT Web to add two OAuth connectors at `https://HOST/umami/mcp` and `https://HOST/test-write/mcp`. Check discovery advertises the public origin, then complete password, TOTP and consent for each. From outside the proxy verify that the management overview, upstream management, aggregate hub and internal service ports are inaccessible. Check resources, prompts and completions in addition to listed tools.

- Read statistics for the allowed website. Confirm the viewer cannot read the second site and the read token cannot call the writer.
- Watch the writer's service logs for a single uninterrupted test session. Before confirmation its counter must remain unchanged. Approve the displayed operation and arguments. Expect one increment. Deny another request, let another expire and retry the completed call. Expect no additional effect without fresh approval.
- Verify refresh on a test authorization and revoke it with the admin CLI. Retry with that authorization and confirm refusal. Restart with the same volume and verify both the surviving connector and the revoked connector.
- Record the built image ID and commit before acceptance. Record the immutable digest when the accepted image is published privately to a registry for promotion. For a new MCP, record its credential owner, endpoint, network destinations, readable data and exact tool names. Accept real sensitive writes separately with the service's own confirmation and duplicate-effect handling.

## Back up, restore and roll back

Back up the whole gateway state volume, which contains OAuth authorizations, private keys and the operator credential file. Restore this file from the same trusted backup if the gateway reports invalid credentials. Use a quiescent volume snapshot or stop the single staging gateway for a consistent copy. From a private mounted snapshot, encrypt the archive directly with an operator-controlled age recipient:

```sh
set -o pipefail
umask 077
tar -C "$SNAPSHOT_DIR" -cf - . | age -r "$BACKUP_RECIPIENT" -o "$BACKUP_FILE"
```

Keep the decryption identity separate from the backup. Preserve the matching image digest, configuration revision and secret references. Restore to a fresh private volume while ingress is disabled:

```sh
set -o pipefail
age -d -i "$BACKUP_IDENTITY" "$BACKUP_FILE" | tar -C "$EMPTY_RESTORE_DIR" -xf -
```

Verify ownership for UID 1000 and private key permissions. Compare the restored clients, API tokens and unlock grants against revocations recorded since the snapshot. Use `mcp-hub-admin clients revoke <id>`, `tokens revoke <id>` and `unlock revoke <server>` as applicable before reconnecting ingress. Verify a retained test authorization works and a withdrawn one fails. For production rollback redeploy the previous accepted Git revision with its matching configuration. If the previous version cannot enforce the current write policy, disable the writer connector before restoring traffic. The gateway volume excludes Umami's database and the deployment secret store.

## Deploy a CI-built release

After publication on `main`, CI writes the verified GHCR gateway digest into `deploy/dokploy/production/compose.yaml` on the generated `deploy/production` branch. The Compose service on that branch pulls the image. The first successful publication creates the branch even if the webhook secret is absent.

In the existing Dokploy Compose service, select Git as the source with the repository URL, branch `deploy/production`, the same Compose path and Auto Deploy enabled. Keep the project, volume, domain and networks. Configure GHCR read access if the package is private. Use the workflow as the sole webhook sender to avoid duplicate deployments from a repository push integration.

Copy the service's Deployments webhook URL into the GitHub Actions repository secret `DOKPLOY_WEBHOOK_URL`. CI sends the release branch and manifest path after publication. A successful webhook acknowledges the deployment request. Check Deployments in Dokploy for the final result. For an initial setup after the branch has been generated, use Deploy once or run CI on the current main revision.

Before switching, record the current image reference and back up `/data` with gateway writes stopped. After switching check the healthcheck, operator login and a permitted MCP call. To roll back, restore the previous image reference and restore the saved volume if the newer version changed state that the previous version cannot read.

Release CI uses the official Bun image pinned in `deploy/bun-base.json`. For CVE-2026-124851, the gateway rejects Zstandard-encoded incoming HTTP requests and upstream HTTP responses before decompression. Each native container job must verify that behavior against the built gateway before CI publishes the checked artifacts. This mitigation covers HTTP handled by the gateway. A hosted stdio server that makes its own HTTP calls controls its own decoder.
