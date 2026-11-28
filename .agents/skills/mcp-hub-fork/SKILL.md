---
name: mcp-hub-fork
description: Use for Git operations in cododel/mcp-hub, including local changes, merging into main, authorized pushes and selective upstream fixes.
---

# Git workflow for cododel/mcp-hub

1. Check the checkout, active branch, working tree and remote before acting. `origin` is `cododel/mcp-hub`, and its `main` is the release branch.
2. Start a dedicated branch at the fork's `main`. Review the diff and run checks relevant to the change.
3. When the operator authorizes integration or publication, verify the exact source commit and destination, then follow the corresponding Git procedure.

## Selective upstream changes

Follow the upstream access boundary in `AGENTS.md`. When the operator asks to incorporate a fix, identify the exact upstream commit, inspect its dependencies and apply it on a dedicated branch from the fork's `main`. Verify both the upstream fix and affected fork behavior before integration.
