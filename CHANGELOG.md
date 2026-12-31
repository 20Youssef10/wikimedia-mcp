# Changelog

All notable changes are grouped below by release tag, newest first. Dates are
the tag commit dates; the full history is in `git log`.

## [Unreleased]

- Security: the Streamable HTTP transport no longer parses the request URL
  against the untrusted `Host` header; a malformed `Host` used to crash the
  process before the Host allowlist ran and now yields HTTP 400.
- Write tools: the issuer check relies on the signed JWT `iss` claim (the
  production path never had an RFC 9207 value to compare, so every write failed
  with `invalid_issuer`); the transport now inspects the Action API body and
  no longer reports API-level rejections (`editconflict`, `error` objects,
  non-Success upload results) as executed; every gate rejection is audited as
  `denied`/`halted`; the genuine-signature check is wired into boot; two-person
  approvals are HMAC-signed tokens bound to the preview (`wmcp approve`, new
  `MCP_WRITE_APPROVER_SECRETS` / `MCP_WRITE_APPROVAL_TTL_SECONDS`), read from the
  request `_meta` extension namespace (the SDK's `envelope` never carried them,
  so approvals could not reach the handler over the real transport), and
  `MCP_WRITE_TWO_PERSON_APPROVAL=false` fails closed instead of being ignored;
  namespaces
  are verified against MediaWiki's `ns` instead of a hardcoded 0 (talk and
  destination namespaces included); `edit_page` sends `nocreate` and
  `basetimestamp`; uploads are sent as decoded multipart bytes with a
  magic-byte MIME check; the hourly write quota rolls; the deployment scope
  allowlist is enforced per tool; unknown audit sinks fail boot; WORM anchors
  are re-issued when the head moves and written before being recorded, with a
  daily schedule and a durable JSONL audit log bounding memory.
- Read tools: `get_feed` maps the live `feed/featured` (`tfa`, `mostread`,
  `image`, `news`, `onthisday`, `dyk`) and `feed/onthisday` shapes; every
  non-2xx upstream answer (and HTTP 200 `error` bodies) is now an error instead
  of an empty success, and failed answers are never cached; `get_related_pages`
  reports `upstream_unavailable` while Wikimedia's `page/related` answers 403.
- Recent changes: cursors are HMAC-signed (optional `MCP_CURSOR_SECRET`), `bot`
  and `minor` flags are read correctly (`formatversion=2`), future window ends
  are rejected.
- SPARQL: the injected `LIMIT` is placed before trailing comments; one deadline
  covers all endpoint attempts and retries; statements are filtered by their
  own property.
- Robustness: all in-process caches are bounded; non-503 5xx responses back off
  with jitter; politeness `retry_after` counters only count observed headers;
  cancellation over HTTP maps to `timeout`; pacing lanes are shared per client;
  upstream-returned URLs are allowlisted before being surfaced; the result byte
  cap trims every result array; one entity decoder replaces two.
- Tests and tooling: `npm run typecheck` now really type-checks the test files
  (`tsconfig.test.json` inherited `exclude: ["tests"]` and `rootDir: "src"`, so the
  second half of the command checked nothing); the 115 type errors that surfaced
  are fixed. The MSW option is `onUnhandledFrame` in MSW 3, so the 26
  `onUnhandledRequest` settings — including the "error on unexpected request"
  guard — were silently ignored and are corrected. Temp directories use
  `os.tmpdir()`; the suite passes under `READ_ONLY_PROFILE=1`; fixtures for the
  feeds and `page/related` match the live API; the nightly gate runs jobs
  concurrently; CI workflow added; `npm run smoke` exits non-zero on failure;
  `verify:read-only` checks the real gate.
- Tooling: `wmcp gate:status` measures the fixture suite instead of printing a
  frozen test count, and reports the external QA and nightly figures as "not
  evidenced in this repository" (`--skip-tests` for a fast report). The Group D
  demand watch was re-run on 2026-12-31 and its committed report now carries
  correct server identities.
- Documentation: README, `.env.example`, `handoff/` and `write-security/`
  updated for the signed-approval flow, the new keys and the current catalogue;
  developer-machine paths removed.
- Documentation: added `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, `SECURITY.md`,
  `SUPPORT.md`, this changelog and the GitHub issue/PR templates.
- Documentation: expanded `README.md` with Quick start, Status, Repository
  layout, Documentation index and Community sections, and corrected the paths
  to the contract reports after the repository restructure.

## [restructured-root] — 2026-11-22

- Made `wikimedia-mcp/` the repository root; `research/`, `handoff/` and
  `write-security/` now live at the root.

## [observability-complete] — 2026-11-22

- Closed the remaining observability gaps and recorded the Group D reversal
  watch.

## [enhancement-portfolio-complete] — 2026-11-22

- Completed the approved enhancement portfolio (WP1–WP18).

## [tranche-3-and-5-partial] — 2026-11-22

- Implemented WP9/WP11 and WP16–WP18: developer-experience tooling and cost
  sustainability.

## [tranche-1-gate-spine] — 2026-11-22

- Implemented the gate-first spine (WP1–WP5): `gate:status`, gate recording and
  rollback harness.

## [enhancement-plan-approved] — 2026-11-21

- Recorded the approved all-tranche implementation plan.

## [enhancement-design-approved] — 2026-11-21

- Recorded the approved enhancement design and decision log.

## [handoff-complete] — 2026-11-21

- Added the operational hand-off package and role-title sign-off owner map.

## [all-tools-enabled] — 2026-11-21

- Registered all five write tools per the recorded Product Owner instruction,
  with residual risks documented. Tools remain fail-closed; gates unsigned.

## [group-d-and-write-package] — 2026-11-21

- Added the Group D read-only `get_recent_changes` tool and the write-tool
  security package (writes remained gated on human sign-off).

## [read-only-signoff] — 2026-11-21

- Closed the G10/G5 gate gaps and signed off the read-only deployment.

## [phase-5-merged] — 2026-11-21

- Added the Phase 5 read-only tools `geo_search` and `get_tables`.

## [phase-3-merged] — 2026-11-21

- Added Phase 3 metrics (Groups C) and Commons/media tools (Group F).

## [phase-2-merged] — 2026-11-21

- Hardened Phase 1 gates, documented host compatibility and implemented the
  Phase 2 Wikidata tools (Group B).

## [phase-1-merged] — 2026-11-21

- Initial read-only Wikimedia MCP server targeting MCP 2026-07-28 (nine tools).
