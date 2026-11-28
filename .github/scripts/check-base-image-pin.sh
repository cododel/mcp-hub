#!/usr/bin/env bash
set -euo pipefail

version=$(cat .bun-version)
image=$(jq -er .image deploy/bun-base.json)
[[ "$image" =~ ^oven/bun:[0-9]+\.[0-9]+\.[0-9]+-debian@sha256:[a-f0-9]{64}$ ]]
[[ "$image" == oven/bun:"$version"-debian@* ]]
for dockerfile in Dockerfile Dockerfile.docker-proxy; do
  awk -v image="$image" '
    $1 == "FROM" && $2 != "deps" { count++; if ($2 != image) bad = 1 }
    END { exit !(count == 2 && !bad) }
  ' "$dockerfile"
done

if [[ ${1:-} == --release ]]; then
  jq -e --arg image "$image" '.approvedImage == $image and (.evidence | type == "string" and length > 0)' \
    deploy/bun-base.json > /dev/null || {
      echo 'Bun release blocked: reviewed Zstandard evidence for this exact image is required.' >&2
      exit 1
    }
fi
