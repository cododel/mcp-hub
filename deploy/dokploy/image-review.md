# Historical staging image review

The staging stack has been retired. This record applies only to the image below. Use the CI scan for each production digest.

This assessment applies to the single-operator HTTP configuration in this directory and the synthetic Node writer. The reviewed gateway commit is `c99fe0d`, linux/amd64 manifest `sha256:f22a0ce26a0d882c91a8e5d1751320d6b9fe7b0ae13e3f4035ba8416e7bc9dc8`. The November 27, 2026 Trivy database reported 2 Critical and 119 High Debian package matches, covering 43 distinct High advisories. None of these package rows included a fixed Bookworm version. The scanned Node package and uv binary results contained zero Critical/High matches.

| Package or component | Applicability to this configuration |
|---|---|
| zlib1g, Critical CVE-2023-45853 | Debian excludes the affected MiniZip component from the Bookworm zlib build. A package inventory in the actual image also found no separate MiniZip package. [Debian tracker](https://security-tracker.debian.org/tracker/CVE-2023-45853) |
| libsqlite3-0, Critical CVE-2025-7458, and SQLite High findings | The system library is installed. The gateway uses file-backed state, the synthetic writer uses an in-memory counter, and Umami runs in a different service. No SQLite query interface is part of these routes. Adding a local SQLite-backed tool changes the assessment. [Debian tracker](https://security-tracker.debian.org/tracker/CVE-2025-7458) |
| Git, Python/Expat, Perl, gzip, ncurses | The two configured routes use HTTP and JSON. The writer runs a fixed Node module. The profiles do not install packages or invoke these tools on caller input. Keep arbitrary commands and runtime package installation outside this profile. |
| Kerberos, LDAP, libcurl | No Kerberos/LDAP service or libcurl client is configured. The gateway uses Node HTTP clients and CIMD. The Node executable in this image has no direct dynamic dependency on the flagged Debian libraries. Reassess if authentication or transport changes. |
| util-linux, mount, ACL, systemd | The container runs as UID 1000 with all capabilities dropped and no Docker socket. It runs under tini. The profiles expose no mount, partition, home-directory or filesystem management operations. |
| System zstd and zlib High findings | Compression is relevant to HTTP. The system libraries were not listed by ldd for Node. The exact image reports Node v26.13.0, bundled zlib 1.3.2.1-motley-456ae73 and bundled zstd 1.5.7. The zstd version is in the range listed for CVE-2026-124851. Verify a vendor fix or use a verified fixed Node image before public use. The Debian zlib finding concerns the gzip file API. The HTTP profile uses HTTP content decoding. [Debian zstd advisory](https://security-tracker.debian.org/tracker/CVE-2026-124851) · [Debian zlib advisory](https://security-tracker.debian.org/tracker/CVE-2026-85091) |

## Gateway image update

The official Node 26.13.1 Bookworm image still reports bundled zstd 1.5.7. The gateway Dockerfile builds that Node LTS release against zstd 1.6.0 from checksum-pinned upstream archives. It copies the rebuilt Node executable and shared libzstd into the runtime image and fails the build if Node reports a different zstd version. The system Debian package remains installed for the base distribution's dependency accounting. The package scan can continue to flag it. Check the actual loaded library with `ldd /usr/local/bin/node` and recheck the reviewed digest for the deployment architecture. The Docker-proxy image uses the same official Node base pin and is outside this gateway runtime change.

Local linux/arm64 verification confirmed that both Node and the system apt executable load libzstd from `/usr/local/lib`. Node reported 1.6.0, decoded an ordinary zstd-encoded HTTP response, and started the gateway. Trivy still reported the installed Debian `libzstd1` 1.5.4 package for CVE-2026-124851. The linux/amd64 Dockerfile passed the build check and still needs a runtime build and scan.

Public promotion also requires checking actual egress and ingress and passing the connector and restore tests. Repeat the scan on the deployed digest whenever the platform, image or enabled MCPs change.
