# Personal MCP gateway on Dokploy

Dokploy builds this checkout with its pinned Dockerfile. The image built by Dokploy is a new artifact and needs its own scan and acceptance before promotion. The first two connectors are Umami analytics and a synthetic writer. The writer prints one counter line per effect and keeps the count in memory until its process restarts.

## Deploy the read-only production profile

1. In a separate Dokploy Compose project, select `deploy/dokploy/production/compose.yaml` from this repository. Copy the [production environment template](production/.env.example) to Dokploy Environment and enter the production secrets there. Supply the registry repository and `sha256:…` digest of the image accepted for the server's architecture. Configure registry access in Dokploy if the image is private.
2. Set the Traefik network, certificate resolver and trusted proxy addresses to the values used on the production host. Give the gateway access to the Umami HTTP frontend through its dedicated private network. Use a separate Umami key with viewer access only to the intended websites. See [the image review](image-review.md) for the prerequisite on the Node compression dependency.
3. Before starting production, stop the staging router or move it to `mcp-stage.cododel.dev` if it currently serves `mcp-hub.cododel.dev`. Keep one Traefik router for the public hostname. Production keeps its own volume and OAuth signing key. Reauthorize connectors created against staging.
4. Check that public discovery advertises `https://mcp-hub.cododel.dev` and use `https://mcp-hub.cododel.dev/umami/mcp` in ChatGPT Web. Verify an authorized statistics read and access denial for a website outside the key owner's scope. Check that the test writer, aggregate hub and administrative paths return 404 through the public proxy.
5. Keep the same Dokploy project and `production-state` volume across updates. Use the backup and rollback procedure below for that volume.

## Set up a staging instance

1. Use the gateway hostname `mcp-hub.cododel.dev` and its own state volume. Dokploy builds for the host architecture. Set `APT_SECURITY_EPOCH` to the current UTC date for each security rebuild. The earlier image scan covers linux/amd64 at commit `c99fe0d`. Review the compression finding before exposing the service publicly. See [the image review](image-review.md).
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

Back up the whole gateway state volume, which contains OAuth authorizations and private keys. Use a quiescent volume snapshot or stop the single staging gateway for a consistent copy. From a private mounted snapshot, encrypt the archive directly with an operator-controlled age recipient:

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

Verify ownership for UID 1000 and private key permissions. Compare the restored clients, API tokens and unlock grants against revocations recorded since the snapshot. Use `mcp-hub-admin clients revoke <id>`, `tokens revoke <id>` and `unlock revoke <server>` as applicable before reconnecting ingress. Verify a retained test authorization works and a withdrawn one fails. For rollback use the previous accepted digest and matching configuration. If the previous version cannot enforce the current write policy, disable the writer connector before restoring traffic. The gateway volume excludes Umami's database and the deployment secret store.
