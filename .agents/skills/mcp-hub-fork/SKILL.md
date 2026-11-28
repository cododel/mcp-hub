---
name: mcp-hub-fork
description: Use for Git operations in cododel/mcp-hub, including local changes, merging into main, authorized pushes and selective upstream fixes.
---

# Git workflow for cododel/mcp-hub

1. Check the checkout, active branch, working tree and remote before acting. `origin` is `cododel/mcp-hub`, and its `main` is the release branch.
2. Start a dedicated branch at `main`. Review the diff and run checks relevant to the change.
3. When the operator authorizes integration or publication, verify the exact source commit and destination, then follow the corresponding Git procedure.

## Repository identity

The production remote is the standalone `cododel/mcp-hub`. Before changing a remote or importing the archive, verify both GitHub repository IDs, check that the new repository has no parent or branches, and compare the imported refs with the archive. Push and merge require explicit operator authorization.

## Selective upstream changes

Follow the upstream access boundary in `AGENTS.md`. When the operator asks to incorporate a fix, identify the exact upstream commit, inspect its dependencies and apply it on a dedicated branch from `main`. Verify both the upstream fix and affected fork behavior before integration.
