# Personal MCP gateway on Dokploy

Use the `deploy/production` branch and `./deploy/dokploy/production/compose.yaml`.
The same path on `main` is the source template. During publication CI replaces
the local build with the checked GHCR image pinned by digest. Editing the
generated branch directly would be overwritten on the next release.

## Deploy the production gateway

1. In Dokploy select the Git repository `cododel/mcp-hub`, branch `deploy/production` and Compose path above. Keep the existing project and volume on updates. If the package is private, configure GHCR read access. The only optional Compose input is `GATEWAY_HOST` (hostname without scheme or path). See the [environment example](production/.env.example).
2. Create the shared Docker network once with `docker network create --internal mcp-private` and attach only the gateway and the intended MCP services. Declare the network as external in those Compose projects. Dokploy supplies the ingress network. The gateway ignores forwarded client IPs and uses a shared login rate limit, so changing the Traefik address needs no configuration change. Keep the same Dokploy project and `production-state` volume across updates.
3. The default hostname is `mcp-hub.cododel.dev`. The gateway starts with an empty registry. After operator setup, open `/admin/` to register an HTTP MCP, configure its upstream authentication, test its connection, choose the published tools and publish. Production settings and upstream credentials live in the private `production-state` volume. Back up that volume with its credentials. Each published server has a separate `/mcp/<slug>` OAuth resource. Changes apply without a redeploy.
4. In **Domains**, point each of the paths below to service `gateway` on container port `80`. Use the configured hostname, enable HTTPS, choose the certificate provider configured on the host and leave **Strip Path** disabled and **Internal Path** empty. Keep the list scoped to setup, OAuth and the MCP routes you intend to publish. [Dokploy Domains](https://docs.dokploy.com/docs/core/docker-compose/domains)
5. Check **Preview Compose** for the injected Traefik routing and network. Verify public discovery, an authorized read and the absence of public routes to `/hub` and `/health`.

On first start, read the one-time setup code in **Logs**, then open `/setup` on the configured HTTPS origin. Enter the code, set a password, scan the QR code in an authenticator app and confirm its current code. The setup code is valid for 15 minutes. Restart an unconfigured gateway to refresh it. Keep bootstrap logs private and confirm the logs are excluded from external shippers. After saving, `/setup` returns 404. Wait for the next authenticator code before signing in. Use a single gateway replica. If both factors are lost, run `bun dist/admin.js operator recover --confirm` in the gateway container, restart the gateway, then repeat setup with its new code. This preserves the existing client authorizations.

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

## Back up, restore and roll back

Back up the whole gateway state volume, which contains OAuth authorizations, private keys and the operator credential file. Restore this file from the same trusted backup if the gateway reports invalid credentials. Use a quiescent volume snapshot or stop the gateway for a consistent copy. From a private mounted snapshot, encrypt the archive directly with an operator-controlled age recipient:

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

Verify ownership for UID 1000 and private key permissions. Compare the restored clients, API tokens and unlock grants against revocations recorded since the snapshot. Use `mcp-hub-admin clients revoke <id>`, `tokens revoke <id>` and `unlock revoke <server>` as applicable before reconnecting ingress. Verify a retained test authorization works and a withdrawn one fails. For production rollback redeploy the previous accepted release manifest with its matching configuration. If the previous version cannot enforce the current write policy, disable affected connectors before restoring traffic. The gateway volume excludes upstream databases and the deployment secret store.

## Deploy a CI-built release

After publication on `main`, CI writes the verified GHCR gateway digest into `deploy/dokploy/production/compose.yaml` on the generated `deploy/production` branch. The Compose service on that branch pulls the image. The first successful publication creates the branch even if the webhook secret is absent.

Enable Auto Deploy and use the workflow as the sole webhook sender to avoid duplicate deployments. If the hook returns HTTP 403, check the deployment history and running image digest before retrying. The branch update and the webhook are separate steps.

Copy the service's Deployments webhook URL into the GitHub Actions repository secret `DOKPLOY_WEBHOOK_URL`. CI sends the release branch and manifest path after publication. A successful webhook acknowledges the deployment request. Check Deployments in Dokploy for the final result. For an initial setup after the branch has been generated, use Deploy once or run CI on the current main revision.

Before switching, record the current image reference and back up `/data` with gateway writes stopped. After switching check the healthcheck, operator login and a permitted MCP call. To roll back, restore the previous image reference and restore the saved volume if the newer version changed state that the previous version cannot read.

Release CI uses the official Bun image pinned in `deploy/bun-base.json`. For CVE-2026-124851, the gateway rejects Zstandard-encoded incoming HTTP requests and upstream HTTP responses before decompression. Each native container job must verify that behavior against the built gateway before CI publishes the checked artifacts. This mitigation covers HTTP handled by the gateway. A hosted stdio server that makes its own HTTP calls controls its own decoder.
