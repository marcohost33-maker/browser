# Egress, consent and CI evidence — what was checked and what it changed

- Status: RESEARCH NOTE, no decision
- Date: 2026-12-25
- Method: every statement was measured here or read in the primary source; statements that
  could not be checked are listed at the end

## Browser

| Question | Finding | Used in |
|---|---|---|
| Does the served CSP stop `<a ping>` and prefetch? | Yes (`connect-src`, `default-src`). The threat model said no. | threat model |
| Does it stop WebRTC and preconnect? | No, and the threat model did not mention them. | threat model, ADR-011 |
| Does `webrtc 'block'` in CSP help? | No, Chromium 159 ignores it. | ADR-011 |
| Is there one control for all of them? | `Connection-Allowlist`, on by default from Chromium 152. | baseline 0.5.0, ADR-011 |
| Do workers and documents without headers of their own inherit it? | Yes (measured: blank, `srcdoc` and `blob:` documents, all kinds of workers). | ADR-011 |
| Does a refused request stay unnoticed? | No. CSP refuses a frame and a form post, but Chromium looks the name up first. | threat model |
| Is an empty or malformed value safe? | A value that is not a list blocks everything; an **empty** value blocks nothing. | validators |

## CI

| Question | Finding | Used in |
|---|---|---|
| Does exit code 0 of `node --test` mean that all tests ran? | No, in five measured cases. | `scripts/run-tests.js` |
| Is a skipped required job a failure? | No, GitHub reports it as success. | `scripts/check-required-checks.js` |
| Is a required job in a workflow with a path filter skipped? | No, it stays pending and blocks. | same |
| Does `main` require checks? | Yes, four, by ruleset. They accept a result from any source, so anyone with write access could set one. | `.github/required-checks.json` |

## Consent

| Question | Finding | Used in |
|---|---|---|
| How do browsers stop a click that was meant for something else? | Chromium ignores input for the double-click interval, Firefox restarts the delay when someone clicks early. | consent gate |
| Can the delay run out unseen? | It could in Firefox (CVE-2024-2609): without focus. | gate counts only visible and focused time |
| Is one clock enough? | No. A monotonic clock may stand still during sleep, a wall clock can be set. | gate reads both |
| Do two validators agree on a text rule? | Not by themselves: some trim before they count, and engines differ in lookahead, `\p{…}` and `$`. | label contract with plain ranges |

## Outer boundary (Linux)

| Question | Finding | Used in |
|---|---|---|
| Can an outer box keep the browser's own sandbox? | Yes, if user namespaces stay available inside. | `spike/outer-sandbox` |
| Does a network namespace separate every address family? | No. AF_VSOCK is shared by default (kernel source, not measured). | system call filter |
| Does a system call filter on `socket` suffice? | No, io_uring opens sockets without that call, and `socketpair` reaches other families. | filter covers all three |
| Is a list of address families enough? | No, `AF_INET` with `SOCK_PACKET` is `AF_PACKET` (kernel source), and netlink leads to the packet filter. | filter lists type and protocol |
| Are keyrings separate in the box? | No, the session keyring is inherited (measured). | filter refuses the calls |
| Does the size of a tmpfs limit the program? | Only while it cannot mount another one (measured). | filter refuses mounts |
| Does a core limit of 0 keep memory in the box? | No, not when the machine hands dumps to a program (kernel source; seen on the CI runner). Only 1 does. | limit 1, locked by the filter |
| Is the bubblewrap of Ubuntu 24.04 affected by CVE-2026-87766? | Its version is; the flaw needs a mount point below foreign content, which the box never creates. | `planBox` refuses nested folders |
| Does Electron need a display? | No, with `--ozone-platform=headless`. | `runtime-eval-ci` |
| When does Chromium report a hung page? | Only after input, in Electron 45 after about 16 s. | ADR-006 harness |
| Does bubblewrap's `--block-fd` hold when the supervisor dies? | No, the end of the file opens it. | the filter is the gate |
| Can Ubuntu 24.04 build the box without the superuser? | Only with an AppArmor profile for `bwrap`. | CI step |

## Usable later

- **Runtime engine (ADR-006):** Chromium 152 is a floor if the runtime relies on
  `Connection-Allowlist`; Electron reaches it with version 44.
- **Merge gate:** a single required job that needs all others must run with `always()` and
  look at every result. `checkRequired` already tests that shape.
- **Installer:** the grant is bound to the package digest, so the check at activation can
  refuse a package that changed after consent.

## Not checked

- Behaviour in Firefox and Safari: only the support data was read.
- Whether 500 ms is enough for people, and whether they understand the request.
- Whether prerendering can name another site: Chromium prerenders within one site only.

## Sources

- [GitHub: troubleshooting required status checks](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/collaborating-on-repositories-with-code-quality-features/troubleshooting-required-status-checks)
- [GitHub: available rules for rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets)
- [Node.js 22: test runner](https://nodejs.org/docs/latest-v22.x/api/test.html)
- [WICG: Connection Allowlists](https://github.com/WICG/connection-allowlists)
- [MDN browser-compat-data](https://github.com/mdn/browser-compat-data)
- [RFC 9839](https://datatracker.ietf.org/doc/html/rfc9839)
- Chromium `input_event_activation_protector.cc`; Firefox `PopupNotifications.sys.mjs`
