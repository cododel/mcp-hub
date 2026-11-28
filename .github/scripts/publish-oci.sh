#!/usr/bin/env bash
set -euo pipefail

: "${GITHUB_SHA:?required}" "${GITHUB_RUN_ID:?required}" "${GITHUB_RUN_ATTEMPT:?required}"
for image in mcp-hub mcp-hub-docker-proxy; do
  target="ghcr.io/cododel/$image"
  sources=()
  for arch in amd64 arm64; do
    folder="artifacts/checked-images-$arch"
    archive="$folder/$image.oci.tar"
    tag="staging-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT-$arch"
    digest=$(cat "$folder/$image.digest")
    [[ "$digest" =~ ^sha256:[a-f0-9]{64}$ ]]
    skopeo copy --all --preserve-digests "oci-archive:$archive" "docker://$target:$tag"
    sources+=("$target:$tag")
  done

  release="$target:sha-$GITHUB_SHA"
  verify_index() {
    jq -e --arg amd "$(cat "artifacts/checked-images-amd64/$image.digest")" \
      --arg arm "$(cat "artifacts/checked-images-arm64/$image.digest")" '
      .mediaType == "application/vnd.oci.image.index.v1+json"
      and ([.manifests[] | select(.platform.os == "linux") | [.platform.architecture,.digest]] | sort)
        == [["amd64",$amd],["arm64",$arm]]
      and ([.manifests[] | select(.annotations["vnd.docker.reference.type"] == "attestation-manifest")
        | .annotations["vnd.docker.reference.digest"]] | sort) == ([$amd,$arm] | sort)
    ' > /dev/null
  }
  docker buildx imagetools create --dry-run "${sources[@]}" | verify_index
  docker buildx imagetools create --tag "$release" "${sources[@]}"
  index=$(skopeo inspect --raw "docker://$release")
  verify_index <<< "$index"
  while read -r attestation; do
    skopeo inspect --raw "docker://$target@$attestation" | jq -e '
      [.layers[].annotations["in-toto.io/predicate-type"]] as $types
      | ($types | index("https://spdx.dev/Document")) != null
        and any($types[]; startswith("https://slsa.dev/provenance/"))
    ' > /dev/null
  done < <(jq -r '.manifests[] | select(.annotations["vnd.docker.reference.type"] == "attestation-manifest") | .digest' <<< "$index")
  digest=$(skopeo manifest-digest <(skopeo inspect --raw "docker://$release"))
  if [[ $image == mcp-hub ]]; then
    printf 'gateway_digest=%s\n' "$digest" >> "$GITHUB_OUTPUT"
  fi
  printf '`%s@%s`\n\n' "$target" "$digest" >> "$GITHUB_STEP_SUMMARY"
done
