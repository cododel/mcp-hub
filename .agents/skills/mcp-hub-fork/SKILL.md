---
name: mcp-hub-fork
description: Use for Git work in the cododel/mcp-hub fork, including branch selection, commits, pulls, pushes, merges, pull requests, and upstream synchronization.
---

# Git workflow for the mcp-hub fork

Fetch from `ni-c/mcp-hub` or synchronize with it only on the operator's explicit request. Ordinary Git work, a pull from the fork, and questions about upstream do not authorize fetching upstream. This also applies to GitHub Sync fork and automated sync. Check the checkout, branch, and remote targets before acting.

## Branch roles

- `origin` is `cododel/mcp-hub`. Its `main` is the fork's release branch and contains the fork's own changes and reviewed upstream updates.
- `upstream` is `ni-c/mcp-hub`. Its `main` is the source of upstream updates. The local ref `upstream/main` is updated by a fetch. `upstream-main` is the fork's clean mirror of that source and accepts fast-forward updates only. Keep fork commits out of the mirror. Publishing a mirror update to `origin` requires separate push authorization.
- Follow the branch workflow in the repository root `AGENTS.md`. For an operator-requested upstream PR, use a separate contribution branch based on `ni-c/mcp-hub:main` and include only the intended commits.

## Updating from upstream

1. On an explicit request to update, fetch `upstream` and inspect the incoming changes. Keep `upstream-main` aligned by fast-forward when updating the mirror. If the mirror diverges, identify why before moving it.
2. For integration, create a temporary branch from the fork's current `main` and merge the fetched `upstream/main` there. Avoid using GitHub Sync fork on the fork's `main`, since it applies upstream changes directly to the release branch.
3. Resolve conflicts in the integration branch and verify that fork-specific behavior still works even if the merge is textually clean. If the approval fix is already part of the fork, check that write actions still require confirmation and that each approval is single-use. If the changes are incompatible, adapt the fork's changes within the agreed scope or defer the update.
4. After review and authorization, integrate the verified branch into the fork's `main` with a fast-forward or a merge commit so future updates retain the upstream ancestry. Use **Create a merge commit** for a GitHub PR that integrates upstream. Publishing and deploying follow their own authorization.
