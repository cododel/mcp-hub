#!/usr/bin/env bash
set -euo pipefail

[[ ${GATEWAY_DIGEST:?} =~ ^sha256:[a-f0-9]{64}$ ]]
branch=deploy/production
manifest=deploy/dokploy/production/compose.yaml
refs=$(git ls-remote --heads origin refs/heads/main "refs/heads/$branch")
if [[ $(awk '$2 == "refs/heads/main" {print $1}' <<< "$refs") != "${GITHUB_SHA:?}" ]]; then
  echo "Skipping superseded main revision."
  exit 0
fi

rendered="$RUNNER_TEMP/dokploy-compose.yaml"
ruby -ryaml -e '
  compose = YAML.safe_load(File.read(ARGV.fetch(0)))
  gateway = compose.fetch("services").fetch("gateway")
  gateway.delete("build")
  gateway["image"] = "ghcr.io/cododel/mcp-hub@" + ENV.fetch("GATEWAY_DIGEST")
  gateway["pull_policy"] = "always"
  puts YAML.dump(compose)
' "$manifest" > "$rendered"

if [[ -n $(awk -v ref="refs/heads/$branch" '$2 == ref {print $1}' <<< "$refs") ]]; then
  git fetch --depth=1 origin "refs/heads/$branch"
  git switch --detach FETCH_HEAD
else
  git switch --orphan dokploy-release
fi
mkdir -p "$(dirname "$manifest")"
cp "$rendered" "$manifest"
git add -- "$manifest"
if ! git diff --cached --quiet; then
  git -c user.name='github-actions[bot]' -c user.email='41898282+github-actions[bot]@users.noreply.github.com' \
    commit -m "deploy: pin gateway for $GITHUB_SHA"
fi
git push origin "HEAD:refs/heads/$branch"
printf 'commit=%s\n' "$(git rev-parse HEAD)" >> "$GITHUB_OUTPUT"
