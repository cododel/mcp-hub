import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitepress";

// The nav version comes from the root package.json — it was a hand-maintained
// string once and promptly went stale on the next release.
const { version } = JSON.parse(
  readFileSync(
    fileURLToPath(new URL("../../package.json", import.meta.url)),
    "utf8",
  ),
) as {
  version: string;
};

const description =
  "Self-hosted MCP gateway with a web console, per-server OAuth access and per-tool approvals.";

export default defineConfig({
  title: "mcp-hub",
  description,
  lang: "en-US",
  cleanUrls: true,
  lastUpdated: true,

  // The "try it locally" page links into the reader's own machine — the demo
  // hub on :7690 and an inspector on :6274. The dead-link check cannot follow
  // those and should not try; they are the point of the page.
  ignoreDeadLinks: [/^https?:\/\/localhost(:\d+)?(\/|$)/],

  head: [
    ["link", { rel: "icon", type: "image/svg+xml", href: "/favicon.svg" }],
    ["meta", { name: "theme-color", content: "#6366f1" }],
    ["meta", { property: "og:type", content: "website" }],
    ["meta", { property: "og:site_name", content: "mcp-hub" }],
    [
      "meta",
      {
        property: "og:title",
        content: "mcp-hub — one container for all your MCP servers",
      },
    ],
    ["meta", { property: "og:description", content: description }],
  ],

  themeConfig: {
    logo: "/logo.svg",
    siteTitle: "mcp-hub",

    nav: [
      { text: "Guide", link: "/guide/", activeMatch: "/guide/" },
      {
        text: "Reference",
        link: "/reference/endpoints",
        activeMatch: "/reference/",
      },
      {
        text: `v${version}`,
        items: [
          { text: "Changelog", link: "/reference/changelog" },
          {
            text: "Release manifests",
            link: "https://github.com/cododel/mcp-hub/commits/deploy/production/",
          },
          {
            text: "Container image",
            link: "https://github.com/cododel/mcp-hub/pkgs/container/mcp-hub",
          },
        ],
      },
    ],

    sidebar: {
      "/guide/": [
        {
          text: "Introduction",
          items: [
            { text: "What is mcp-hub?", link: "/guide/" },
            { text: "Try it locally", link: "/guide/demo" },
            { text: "Getting started", link: "/guide/getting-started" },
            { text: "Connecting clients", link: "/guide/clients" },
            { text: "Servers to run behind it", link: "/guide/servers" },
            {
              text: "Client compatibility",
              link: "/guide/client-compatibility",
            },
          ],
        },
        {
          text: "Operating it",
          items: [
            { text: "Configuration", link: "/guide/configuration" },
            { text: "Deployment", link: "/guide/deployment" },
            { text: "Sandboxing servers", link: "/guide/sandboxing" },
            { text: "On-demand servers", link: "/guide/on-demand" },
            { text: "Elicitation", link: "/guide/elicitation" },
            { text: "Subscriptions", link: "/guide/subscriptions" },
            { text: "Client registration", link: "/guide/client-registration" },
            { text: "Two-factor login", link: "/guide/two-factor" },
            { text: "Locked servers", link: "/guide/unlock" },
            { text: "Security", link: "/guide/security" },
            { text: "FAQ & troubleshooting", link: "/guide/faq" },
          ],
        },
        {
          text: "Background",
          items: [
            { text: "Architecture", link: "/guide/architecture" },
            { text: "Comparison", link: "/guide/comparison" },
          ],
        },
      ],
      "/reference/": [
        {
          text: "Reference",
          items: [
            { text: "HTTP endpoints", link: "/reference/endpoints" },
            { text: "Hub meta-tools", link: "/reference/hub-tools" },
            { text: "Environment variables", link: "/reference/environment" },
            { text: "Admin CLI", link: "/reference/admin-cli" },
            { text: "Standards", link: "/reference/standards" },
            { text: "Changelog", link: "/reference/changelog" },
          ],
        },
      ],
    },

    socialLinks: [
      { icon: "github", link: "https://github.com/cododel/mcp-hub" },
    ],

    search: { provider: "local" },

    editLink: {
      pattern: "https://github.com/cododel/mcp-hub/edit/main/docs/:path",
      text: "Edit this page on GitHub",
    },

    outline: { level: [2, 3] },

    footer: {
      message:
        "Released under the MIT License. Not affiliated with Anthropic; “Claude” is a trademark of Anthropic PBC.",
      copyright: "Copyright © 2026 Willi Thiel",
    },
  },

  markdown: {
    // The *-default variants darken comments enough to clear 4.5:1 against the
    // code background; plain github-light lands just under it.
    theme: { light: "github-light-default", dark: "github-dark-default" },
  },
});
