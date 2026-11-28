#!/usr/bin/env bash
set -euo pipefail

: "${ARCH:?required}" "${LOCAL_REGISTRY:?required}"
[[ $(docker info --format '{{.Architecture}}') == "$(case "$ARCH" in amd64) echo x86_64;; arm64) echo aarch64;; *) exit 1;; esac)" ]]
mkdir -p artifacts
day=$(date -u +%F)
for image in mcp-hub mcp-hub-docker-proxy; do
  dockerfile=Dockerfile
  if [[ "$image" == mcp-hub-docker-proxy ]]; then dockerfile=Dockerfile.docker-proxy; fi
  archive="artifacts/$image.oci.tar"
  target="$LOCAL_REGISTRY/$image"
  docker buildx build --platform "linux/$ARCH" --file "$dockerfile" \
    --build-arg "APT_SECURITY_EPOCH=$day" --tag "$target:checked" \
    --label "org.opencontainers.image.revision=$GITHUB_SHA" \
    --sbom=true --provenance=mode=max \
    --output "type=oci,dest=$archive,oci-mediatypes=true" \
    --cache-from "type=gha,scope=$image-$ARCH" --cache-to "type=gha,scope=$image-$ARCH,mode=max" .
  raw=$(skopeo inspect --raw "oci-archive:$archive")
  digest=$(jq -er --arg arch "$ARCH" '[.manifests[] | select(.platform.os == "linux" and .platform.architecture == $arch)] | if length == 1 then .[0].digest else error("expected one platform manifest") end' <<< "$raw")
  printf '%s\n' "$digest" > "artifacts/$image.digest"
  skopeo copy --all --preserve-digests --dest-tls-verify=false "oci-archive:$archive" "docker://$target:artifact"
  docker pull "$target@$digest"
  docker tag "$target@$digest" "$target:checked"
  docker run --rm --entrypoint sh "$target:checked" -ec 'test "$(id -u):$(id -g)" = 1000:1000; bun --version; ! command -v node'
done
