# The demo image is the published hub image plus three fake servers — the same
# "extend the image" pattern the README documents for real deployments.
#
# BASE_IMAGE defaults to a locally built gateway image.
# To demo the working tree instead, build the hub first and pass it in:
#   docker build -t mcp-hub:local ..
#   MCP_HUB_IMAGE=mcp-hub:local docker compose up -d --build
ARG BASE_IMAGE=mcp-hub:local
FROM ${BASE_IMAGE}

# Under /app so Bun resolves @modelcontextprotocol/server and zod from the hub's
# own /app/node_modules — the demo servers add no dependencies of their own.
COPY servers/ /app/demo-servers/
