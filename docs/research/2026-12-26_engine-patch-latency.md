# How fast an engine fix can reach a user — measured for Electron, read for CEF

- Status: EVIDENCE for ADR-006, no decision
- Date: 2026-12-26
- Relates to: [ADR-006](../adr/ADR-006-runtime-evaluation-protocol.md), issue #23
- Method: measured with
  [`scripts/engine-patch-latency.mjs`](../../scripts/engine-patch-latency.mjs), read in the
  primary source, or marked as *reported* (seen only in search results)

ADR-006 rejects a runtime without a shippable engine patch path and asks not to invent a
number. This note replaces the figure "one to two weeks", which had no source.

## Measured: Electron after Chrome

For every version that Chrome served on Extended Stable (Windows) since the first stable
release of an Electron major: days until the first Electron release built from at least
that version.

| Electron | Chromium | Versions | Median | Longest | Last Chromium change |
|---|---:|---:|---:|---:|---|
| 42 | 148 | 8 | 7.0 | 14.1 | 42.6.0, 2026-07-03 |
| 43 | 150 | 10 | 9.5 | 19.2 | 43.5.0, 2026-08-31 |
| 44 | 152 | 12 | 10.6 | 26.0 | 44.10.0, 2026-10-27 |
| 45 | 156 | 11 | 3.2 | 8.4 | 45.8.2, 2026-12-18 |

- **Only the newest major moves with Chromium.** Electron supports the latest three majors,
  but 42, 43 and 44 changed their Chromium version for the last time three to six days
  after the next major came out. Since then they get single fixes. Electron says the second newest gets most of them "as time and bandwidth
  warrants" and the oldest only security fixes.
- **The days are an upper bound.** Electron picks single fixes without raising the version.
  Example: Chrome served 152.0.7977.83, the release against the exploited flaw
  CVE-2026-85046 (*reported*), on 2026-09-03 at 18:49 UTC. By version, Electron 44 followed
  after 14.3 days. But 44.2.0 came out 8.4 hours after Chrome with two V8 fixes picked from
  that branch. Whether one of them closes this CVE was not checked.
- **A fix is public before it ships.** One of these two was written on 7 August, almost four
  weeks before Chrome served it. Whoever reads the source can use that time. No embedder
  can close this gap; it can only avoid adding to it.
- **A measurement is not a promise.** Electron names no deadline.

## Read: CEF

Source: [Branches and Building](https://github.com/chromiumembedded/cef/blob/master/docs/branches_and_building.md),
read on 2026-12-26.

- Extended branches get broad security fixes for about 8 weeks, LTS branches
  "platform-agnostic" ones for about 9 months. On that day: 156 Extended until 2027-01-04,
  150 LTS until 2027-04-13.
- "Updating CEF branches is currently a manual process so there will likely be a delay." No
  deadline is named.
- **Not measured.** The build index with the release dates (`cef-builds.spotifycdn.com`)
  was not reachable from here.

## What follows for a policy

- Pin the newest major. An older supported major is not "stable", it is further behind.
- A waiting time for updates, as Dependabot has it here (three days for a patch, seven for a
  minor release), must not apply to the engine. Electron raises Chromium in both.
- The second half of the way, from an Electron release to a user, is the project's own and
  has no measurement yet, because nothing is released.
- Chrome gives the 8-week channel, which Electron follows, "important" fixes only. Its own
  advice for security is the two-week channel (*reported*).
