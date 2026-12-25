# `browser` Threat Model — M1

- Status: GOOD-DRAFT
- Date: 2026-07-10, egress section measured and corrected 2026-12-25
- Applies to: `browser` network/egress and rendering security surface

> **Framing note (2026-07-14, revised 2026-07-16).** `browser` is reframed into a
> native, offline-capable runtime (ADR-005/006/007, PR #22). The **M1 core of this
> threat model still applies**: the egress origin allowlist, exact-origin
> `connect-src`, untrusted-content rendering and deny-by-default posture hold
> whether the target is a remote MCP endpoint or the network egress of a locally
> hosted app. Read "MCP endpoint/server" below as "an approved network egress
> target". **But the reframed product is not merely a framing change of the same
> surface.** Hosting *arbitrary foreign web apps* locally is a categorically larger
> attack surface than a single human-in-the-loop MCP client; calling this
> "framing-neutral" understates it. The runtime adds trust-class (T1/T2/T3)
> boundaries and new attacker-reachable sub-surfaces governed by ADR-005/006/007 —
> see "Runtime threat surface" below. The M1 core is retained and valid; the runtime
> surface is genuinely larger and remains **open**.

## Assets

User intent and consent; endpoint configuration; authorization material; MCP session identifiers; capability metadata; prompts, resources and tool results; local preferences; audit evidence; software supply chain.

## Trust boundaries

Browser UI ↔ application state ↔ security-policy layer ↔ MCP adapter ↔ remote ENG-01/MCP endpoint. Browser storage, service workers, third-party dependencies, rendered MCP content and OAuth metadata are separate untrusted boundaries.

## Security invariants

1. Deny by default. A discovered capability is not automatically trusted or enabled.
2. Every operation is bound to visible user intent and an explicit endpoint identity.
3. Tool descriptions, annotations, prompts, resources and result content are untrusted data.
4. Session identifiers are never treated as authentication.
5. Tokens must be audience-bound; token passthrough is forbidden.
6. Production OAuth and MCP metadata URLs require HTTPS and validated redirects.
7. Sensitive values are memory-only unless a later reviewed design explicitly permits secure persistence.
8. Responses are size-, time- and render-bounded and can always be cancelled.
9. Contract or protocol-version mismatch fails closed.
10. Logs are structured, minimal and redacted.
11. CSP `connect-src` is pinned to the approved-endpoint set (`'self'` plus
    explicitly approved origins); no `*`/`https:` wildcard. It is the
    *fetch-class* exfiltration boundary even if script execution is achieved —
    it constrains fetch/XHR/WebSocket/EventSource/`sendBeacon`/`<a ping>`, **not**
    navigation, preconnect or WebRTC (see residual risk below).
12. The contract artifact is trusted only after signature + provenance +
    transparency-log verification (ADR-002); a bare hash is not a trust anchor.

### Residual risk — egress that CSP does not stop

CSP governs requests, not every connection. If script execution is achieved, these
channels leave the page although the served CSP is in force (measured in Chromium
by `tests/e2e/browser-egress.e2e.test.js`, one listener per channel):

| Channel | What gets out |
|---|---|
| `location = …`, `window.open`, `<meta refresh>`, `<a download>`, also from a blank frame or window | arbitrary data in the URL |
| WebRTC (`RTCPeerConnection` with a STUN server), also from a blank or `blob:` document | UDP packets to any address |
| `<link rel=preconnect>` | a connection, and with it the fact and the time |
| `<link rel=dns-prefetch>`, and a frame or form post that CSP **refuses** | a name, and with it data for whoever runs its zone (`data.attacker.example`) |

Refused by the served CSP, contrary to an earlier version of this section, are
`<a ping>` (`connect-src`) and `<link rel=prefetch>` (`default-src`). A frame and a
form post are refused too, but the browser has looked their name up and may have opened
a connection without data. Speculation rules, workers and `embed` are refused by Trusted
Types; media, WebTransport and `fetchLater()` by their directives.

CSP has no working directive for the open channels: `navigate-to` was never shipped
and was removed from the specification and from browser support data
(mdn/browser-compat-data PR #17902), Chromium ignores `webrtc 'block'`, and
`frame-src`/`frame-ancestors` do not cover top-level or popup navigation.

`Connection-Allowlist` (ADR-011) closes all of them, in Chrome and Chromium from
version 152 only. The residual therefore stays **open** in Firefox, Safari and older
engines, and for navigation that the user or the shell starts. The reframed
runtime's **navigation allowlist** (ADR-005: navigation, popup, download and
external-protocol actions default-deny, granted per app) remains required. Until it
exists, treat "script execution achieved" as implying an exfiltration path wherever
that header is not in force.

## Priority threats and mandatory controls

| Threat | Required control | M1 verification |
|---|---|---|
| Malicious/compromised MCP server | endpoint identity display, two-tier allowlist (curated baseline + consented user-added, deny-by-default), explicit consent, capability deny-by-default | negative integration tests |
| Credential/content exfiltration via injected script | CSP `connect-src` pinned to approved-endpoint set (no `*`/`https:`); UI approval and served policy kept in sync; un-permitted origin fails closed | CSP negative test + exfil E2E |
| Prompt/tool injection in MCP content | treat all remote text as data; no instruction execution from rendered content; safe text rendering | malicious fixture suite |
| Capability spoofing/change | snapshot negotiated capabilities, highlight changes, require renewed consent | capability-change test |
| Credential/session theft | no localStorage/URL/log persistence; short-lived memory state; clear disconnect | storage and log scan |
| SSRF through discovery metadata | HTTPS production policy; reject private/link-local targets where server-side fetch exists; validate every redirect | URL-policy tests |
| OAuth confused deputy/redirect abuse | exact redirect matching, state/PKCE, per-client consent, no wildcard redirect | authorization tests when OAuth lands |
| Token passthrough | validate audience and issuer; never forward arbitrary upstream tokens | adapter unit tests |
| Session hijacking/event injection | authorization on every request; unpredictable session IDs from server; bind events to endpoint and user context | replay/cross-session tests |
| XSS/unsafe rich content | restrictive CSP, no unsafe HTML, sanitized/escaped rendering, no `unsafe-eval` | CSP and injection E2E tests |
| Supply-chain compromise (deps + ENG-01 contract) | lockfile, minimal dependencies, SBOM, dependency review, secret scan; **contract artifact verified by Sigstore signature + SLSA provenance + Rekor inclusion before trust (ADR-002)** | CI gates + contract-verify step |
| Oversized/slow response | maximum bytes/items, timeout, AbortController, backpressure | boundary tests |
| Clickjacking | `frame-ancestors 'none'` unless explicitly changed | header test |
| Data remanence | explicit clear-session action; no sensitive service-worker cache | browser storage inspection |

## Runtime threat surface (T1/T2/T3) — OPEN, tracked in ADR-005/006/007

The M1 table above covers the network-egress and rendering surface of a single
approved target. Running arbitrary foreign web apps locally (T1 → T2 → T3) opens
additional attacker-reachable sub-surfaces that the M1 controls do **not** address.
These are **open** and tracked in the runtime and package spikes (ADR-005/006/007);
they are listed here so the spikes test the right questions, not because a control
exists yet.

- **Navigation-based egress** — as in the residual-risk note above: default-deny
  navigation/popup/download/external-protocol allowlist per app (ADR-005) is the
  control, not CSP; `Connection-Allowlist` (ADR-011) backs it up on engines from
  Chromium 152.
- **Cross-app process/site isolation** — one hosted app must not read another
  app's memory, storage or renderer state. This requires process-level site
  isolation from the engine (ADR-006), not application-layer checks.
- **Per-app data-domain separation** — cookies, IndexedDB, CacheStorage,
  permissions and download areas must be partitioned by app identity.
- **Custom-scheme secure-context escalation** — serving app content from a custom
  scheme such as `app://` or `isolated-app://` makes it a **secure context**,
  which *unlocks* powerful web features, service-worker registration and
  persistent storage for that content. A custom scheme is therefore not a neutral
  packaging detail; it changes which capabilities foreign content can reach and
  must be gated as such (ADR-007; note that `app://` does not reproduce the
  browser-enforced `isolated-app://` guarantees — see ADR-007 boundaries).
- **Service-worker cross-app leak / SW partitioning per app identity** — a
  service worker registered by one hosted app can persist, intercept requests and
  cache responses; without strict partitioning keyed to app identity, a SW
  becomes a cross-app read/persistence and data-remanence channel. Service-worker
  registration, scope, cache and emergency-removal per app identity must be part
  of the runtime design (ADR-006/007), not assumed benign.
- **Boundary around the engine** — a taken-over browser process ignores every header and
  every browser policy. `spike/outer-sandbox` measures an outer Linux box: no network,
  nothing of the host writable, limits, checked from outside before the start. It shares
  the kernel, runs headless only and has had no independent review, so T3 stays closed.
  Whatever reads from the box is part of the boundary: it needs limits of its own.
- **Engine security-patch SLA** — a T3 runtime carries the engine's full CVE
  surface; the ability to ship an upstream engine fix on the project's own cadence
  is a hard cut criterion (ADR-006), not a convenience.

None of the above is closed by the M1 static header/CSP work. Adding any T2/T3
capability requires a fresh threat-model review against these classes.

## Update-metadata trusted state (ADR-009 spike)

The TUF client spike keeps its rollback floors in local files. Its boundary is:

- **Other local accounts:** in scope and enforced (POSIX). A metadata directory or
  trusted file that is a link, belongs to another account or is writable by
  group/others is refused (`INSECURE_LOCAL_STATE`) before it is read, and so is any
  directory above it that another account owns or can rename entries in (SEI CERT
  FIO15-C "secure directory"; group/other write only with the sticky bit). All IO
  then goes through the checked canonical path.
- **The running account and administrators:** out of scope. They can delete the
  floor files or write a reset marker; the spike proves both have the same effect,
  and TUF itself has no defence here (specification issue #107). A claim against
  this attacker needs an externally anchored monotonic backstop (signed image, TPM
  NV counter or OS-protected store).
- **Windows:** ACLs are not inspected yet; only the link/type rule applies.

Evidence and details: `spike/tuf-offline-metadata/client/README.md`.

## OWASP Top 10 for Agentic Applications (2026) mapping

APP-01 is an MCP **client** for human-in-the-loop use, so agentic risk is
bounded, but the relevant items are tracked explicitly
([OWASP Gen AI Security Project, 2026](https://genai.owasp.org/resource/owasp-top-10-for-agentic-applications-for-2026/),
confidence: high):

| ASI | Title | APP-01 control |
|---|---|---|
| ASI01 | Agent Goal Hijack | result content is untrusted, human-review-only; any future path feeding it to an agent/LLM triggers a fresh injection re-review (see below) |
| ASI02 | Tool Misuse and Exploitation | two-tier endpoint allowlist (curated + consented user-added), deny-by-default, `connect-src` enforcement |
| ASI03 | Identity and Privilege Abuse | audience-bound tokens, no token passthrough, session IDs are not authentication |
| ASI04 | Agentic Supply Chain | signed + provenanced contract artifact (ADR-002), SBOM, dependency review |
| ASI05 | Unexpected Code Execution | no `unsafe-eval`, Trusted Types (**Chromium-only**; not enforced in Firefox/Safari, so it is defence-in-depth, not a cross-browser guarantee — same caveat as `CSP_AND_SECURITY_HEADERS.md` Permissions-Policy note), no local server exec in M1 |

### ASI01 downstream re-review rule

All MCP result content is untrusted data rendered for **humans only** in M1.
The instant any result content is routed into an agent, an LLM prompt, or an
automated decision instead of a human, the threat is re-classified as ASI01
(Agent Goal Hijack, the EchoLeak-class indirect-injection pattern) and a fresh
injection/threat re-review is **mandatory before** that path ships. M1 enables
no such downstream automated consumption.

## Out of scope for M1

Local command execution, one-click installation of local MCP servers, write-capability automation, autonomous tool loops and server-side proxying. Adding any of these requires a new threat-model review.

## Release blockers

Any unbounded HTML rendering, secret persistence, wildcard production endpoint policy, `*`/`https:` in `connect-src`, missing cancellation, missing consent, unpinned or unverified (unsigned/unprovenanced) contract input, or bypassable CSP blocks release.
