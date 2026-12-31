# Immutable (WORM) audit sink — requirements specification

**Status:** requirements + gap statement. **The repository implements an HMAC hash chain (`AuditStore`) with a durable local JSONL log, a pluggable anchor-sink adapter (`src/write/audit-sink.ts`) and chain verification that runs on every anchor and export. External WORM anchoring — a sink with enforced immutability in a separate trust domain — is NOT DONE.** No production audit sink has been configured, exercised or signed off.

**Grounding:** `src/write/audit.ts` (`AuditStore`, `canonical`, `MANDATED_AUDIT_FIELDS`), `src/write/audit-sink.ts` (`ANCHOR_SINK_KINDS`, `createAnchorSink`, `sinkKindFromConfig`), `src/write/default-runtime.ts` (which sink and paths the default runtime wires), `src/write/config.ts` (`WRITE_CONFIG_KEYS`, `loadWriteConfig`: sink, HMAC secret and retention validation), `src/write/constants.ts` (`AUDIT_OUTCOMES`), `write-security/incident-revocation-drill.md`, `tests/write/control-plane.test.ts` (describes "AC-143 / G6" and "AC-144 / G6"), `tests/write/worm-sink.test.ts` ("WP3 — WORM anchoring adapter"), `tests/write/incident-drill.test.ts` ("AC-142 / G12"), research report 08 §5.4/§6.2 G6/§7 item 11. Citations name symbols and test titles rather than line numbers, which drift.

---

## 1. What the code guarantees today

- Append-only log of `AuditEvent` objects. In the inert default configuration the chain lives only in process memory (`memory:process` sink identifier, no-op sink). When the write profile is configured, the default runtime additionally appends every record to `write-security/records/audit.ndjson` (one JSON line per record, written before the call returns; a failed write raises `AuditPersistenceError`) and keeps the most recent 10 000 records in memory (`maxMemoryRecords`). Records are never mutated in place by production code.
- Each record has a deterministic HMAC chain: `record_hash = HMAC-SHA256(MCP_WRITE_AUDIT_HMAC_SECRET, canonical({...record, record_hash: null}))`. The canonical payload includes `prev_hash`, so each record is bound to its predecessor (`genesis` for the first).
- `AuditStore.verify()` walks the chain: returns the index of the first record whose `prev_hash` does not match, or whose recomputed HMAC differs; returns `null` when intact.
- `AuditStore.verifyHead(expectedHead)` compares the current head with a previously anchored head to detect deletion/truncation.
- `AuditStore.anchorDaily()` verifies the chain and every recorded anchor head before writing a new `AuditAnchor` — `{date, head, anchored_at}` — to the injected `anchorSink`. It returns `null` when the head has not moved since the last anchor; otherwise a fresh anchor is written for the current UTC day whenever the head moves, on an hourly schedule (`startAnchorSchedule()`, used by the default runtime) and on `SIGTERM`/`SIGINT`. The sink is written **before** the anchor is recorded in the chain. The no-op sink discards anchors; a deployment must configure a real one.
- Mandated outcomes (`AUDIT_OUTCOMES`): `previewed`, `dry_run`, `executed`, `denied`, `failed`, `halted`.

**Gap:** the local log is durable but not tamper-evident against an operator who can edit the file, there is no anchor in a separate trust domain, and no retention is enforced by code. Retention is a config value (`MCP_WRITE_AUDIT_RETENTION_DAYS`, >= 365), not behaviour implemented by `AuditStore`. `export()` (§5) exists; a command that ships an export to an external sink does not.

---

## 2. Mandated fields on every event

`MANDATED_AUDIT_FIELDS` (`src/write/audit.ts`) — every field must be present; `null` when inapplicable:

`event_id`, `timestamp`, `actor`, `tool`, `action`, `target`, `base_revision`, `new_revision`, `diff_hash`, `content_hash`, `confirmation_id`, `capability_id`, `approvals`, `outcome`, `error_code`, `correlation_id`, `token_id`, `origin`, `prev_hash`, `record_hash`.

Security-critical subset called out by report 08 §6.2 G6:

| Field | Requirement |
|---|---|
| `actor` | Object with `issuer`, `sub_hash`, `tenant`, `client_id_hash`. Hashed/prefixed identifiers only — no raw subject or token. |
| `target` | `{source, namespace, title}` — exact page/media target of the action. |
| `diff_hash` | `sha256:`-prefixed hash of the exact diff/content that was confirmed. Must match the diff the human approved. |
| `confirmation_id` | `sha256-prefix:` hash of the signed `requestState` that authorised the action (null for preview paths). Proves which confirmation was used without storing it. |
| `outcome` | One of the six mandated outcomes above; never free text. |

Supporting integrity fields: `content_hash`, `base_revision`/`new_revision`, `capability_id`, `approvals`, `correlation_id`, `token_id` (hash prefix only), `origin`, `prev_hash`, `record_hash`, `event_id`, `timestamp`.

**Never** store raw bearer tokens, credentials, CSRF secrets, confirmation state or capability tokens in the audit sink. Token identifiers are hashed (`sha256-prefix:…`) by `src/write/auth.ts`.

---

## 3. HMAC hash-chain verification procedure

Perform on every export and on every daily anchor:

1. Recompute `HMAC-SHA256(MCP_WRITE_AUDIT_HMAC_SECRET, canonical({...record, record_hash: null}))` for each record in order; compare with `record.record_hash`.
2. Confirm `record.prev_hash === previous.record_hash` (first record must be `genesis`).
3. Confirm `AuditStore.verify() === null`.
4. Confirm `AuditStore.verifyHead(anchoredHead) === true` against the most recent trusted external anchor — this is the check that detects whole-tail deletion.
5. Confirm all `outcome` values are in `AUDIT_OUTCOMES` and all mandated fields are present.
6. Record the result (verifier identity, UTC time, head hash, record count) as its own signed verification event.

Detection properties (evidenced by `tests/write/control-plane.test.ts`, "AC-144 / G6 — tamper evidence and retention"): field edits → HMAC mismatch at that index; record deletion → `prev_hash` break; reordering → chain break; tail truncation → head mismatch against the anchor.

**Key-management caveat:** an attacker who obtains both the audit log and `MCP_WRITE_AUDIT_HMAC_SECRET` can recompute a consistent chain. Keep the HMAC secret in a different trust domain from the sink (secret manager vs. WORM store), rotate with a documented re-anchor, and never ship the secret to the log provider.

---

## 4. Retention — 365 days minimum

- `MCP_WRITE_AUDIT_RETENTION_DAYS` defaults to 365 and boot fails if configured below 365 (`loadWriteConfig` in `src/write/config.ts`).
- The external sink must enforce retention independent of the application: no silent deletion before the retention window, and a documented, audited purge procedure after it.
- Retention applies to audit events **and** daily anchors. Keep at least one signed anchor older than the event retention window so tail deletion remains detectable across the whole retained period.
- `AuditStore` never deletes records. In memory it keeps a bounded window and remembers which anchored heads have been evicted (`verifyAnchors()` still holds); the durable JSONL log is the complete record when the write profile is configured. Neither implements retention: do not claim otherwise. In the inert configuration (no persist path) export must happen before process restart or events are lost.

---

## 5. Export procedure (operator-run, read-only on the source)

```js
// store.export() verifies the chain and every anchor head first and throws
// `audit chain broken at index N; refusing to export` or
// `audit head mismatch; refusing to export`.
const payload = store.export(); // { schema_version, exported_at, events, anchors, evicted_from_memory, persisted_to }
// `events` holds the in-memory window; `persisted_to` names the durable JSONL
// log that holds the complete record. Write payload to the WORM sink; never mutate the store.
```

Operator steps:

1. Freeze writes (engage `MCP_WRITE_KILL_SWITCH=engaged`) if this is an incident export.
2. Export `events` + `anchors` as pretty, newline-terminated JSON (same convention as `reports/nightly-live.json`). When `evicted_from_memory` is greater than zero, include the durable log named by `persisted_to` — the in-memory window alone is not the complete record.
3. Verify the chain and head **before** transfer; verify the stored copy again **after** transfer.
4. Write once to the WORM sink; record object/store id, SHA-256 of the export file, verifier and timestamp in the incident/ops log.
5. Simulate tamper only on a **copy** (as the G12 drill does) — never on the authoritative chain.
6. Restrict read access; keep the HMAC secret out of the export and out of the sink's IAM domain.

---

## 6. Concrete implementation options (choose one, or layer them)

### Option A — Append-only object storage with object lock (recommended baseline)

- Use S3-compatible object storage with **Object Lock in COMPLIANCE mode** (or GCS bucket lock + retention policy) on a dedicated bucket; enable versioning and default retention >= 365 days.
- Map the `anchorSink` to an object write: key `audit/anchors/YYYY-MM-DD.json` containing `{date, head, anchored_at}` (the `s3-object-lock` sink in `src/write/audit-sink.ts` builds exactly this key through an injected `putObject`); ship a periodic export (§5) as `audit/events/…` alongside it.
- Compliance-mode lock prevents overwrite/delete even by administrators until retention expires; use a separate project/account and a service identity with write-only (no `s3:DeleteObject`, no `storage.objects.delete`) permissions.
- Enable replication to a second region and object-lock replication; monitor for `PutObjectRetention`/`PutBucketLifecycleConfiguration` changes as alerts.
- Pros: cheap, durable, API-driven from the existing anchor callback. Cons: compliance-mode retention is irreversible — test with a short retention in staging first.

### Option B — WORM appliance / compliant write-once storage

- Dedicated WORM storage (optical/JBOD or certified WORM filesystem, e.g. SEC 17a-4 / OST-style) with media-level write-once semantics and a retention policy enforced by the appliance.
- Anchor daily by writing the signed anchor file and a full daily export to the appliance; store media offsite/air-gapped on a defined rotation; document chain-of-custody and retrieval time.
- Pros: strongest physical immutability and independence from cloud account compromise. Cons: higher cost/ops overhead, slower retrieval, needs a documented integration path from `anchorSink` (e.g. NFS/SMB drop zone + scheduled ingest).

### Option C — External logging provider with immutable retention

- Forward audit events over TLS to a SIEM/log platform with immutable/WORM indexes or retention locks (e.g. a locked Cloud Logging bucket with CMEK, or a SIEM immutable store), in a separate account from the MCP server.
- Configure provider-side retention >= 365 days, remove delete/index-delete rights from operational roles, and alert on retention-policy changes or gaps in the daily feed.
- Keep the daily anchor (head hash) in a second sink (Option A or B) so the provider alone cannot rewrite the observable chain.
- Pros: best search/alerting and incident workflow. Cons: immutability guarantees vary by product and plan — verify the specific retention-lock feature contractually before relying on it.

---

## 7. Acceptance criteria before this can be called done

- [ ] A real `anchorSink` is injected and writes to a sink with enforced immutability.
- [ ] 365-day retention is enforced by the sink, not just configured in the app.
- [ ] Chain verification (Section 3) is run automatically on export/daily anchor and its result retained.
- [ ] Tamper simulation on a copy detects edit, deletion, reordering and truncation (`tests/write/control-plane.test.ts` equivalents pass).
- [ ] HMAC secret is stored in a separate trust domain with a rotation/re-anchor procedure.
- [ ] Export/restore is rehearsed and the export file hash/verifier is recorded.
- [ ] G6 evidence attached and AC-155 sign-off (Security Architect, Backend Lead, Product Owner) obtained.

**Current status:** none of the above is evidenced for production. The local hash chain, the durable local log and the sink adapter are fixture-tested only; external WORM anchoring is not yet done.

---

## 8. WP3 machine-checkable status (additive, 2026-11-21)

The gate-first spine added `src/write/audit-sink.ts` and made chain verification automatic;
`tests/write/worm-sink.test.ts` evidences the following boxes **in fixtures only**:

- [x] (machine-checkable) A real, pluggable `anchorSink` exists with `local-noop` (default),
  `append-only-log`, `s3-object-lock` and `webhook` sinks; the latter two require an injected
  transport and make no network call on their own. `MCP_WRITE_AUDIT_SINK` accepts those four
  kinds (and the legacy `memory:<label>` form, mapped to `local-noop`); any other value fails boot.
  The default runtime supports `local-noop` and `append-only-log` (file
  `write-security/records/anchors.ndjson`) and refuses the two transport-backed kinds, which need
  injected transports it does not provide.
- [x] (machine-checkable) Chain verification runs automatically inside `anchorDaily()` and
  `export()`; `export()` refuses a broken chain or a head mismatch.
- [x] (machine-checkable) Anchors carry only `{date, head, anchored_at}` plus an optional
  verified chain export; the HMAC secret and raw subjects are never in the sink payload
  (string-scan asserted).
- [x] (machine-checkable) Default config still yields `memory:process` with the local no-op
  sink and no durable files; `verify:catalogue` stays green (28 tools, all controls wired).
- [x] (machine-checkable) Anchors are re-issued when the chain head moves, written to the sink
  before being recorded, and an hourly schedule plus `SIGTERM`/`SIGINT` trigger them in the
  default runtime; a durable JSONL log bounds the in-memory window.

Still **human/operator checks** (not closed by code): sink-enforced 365-day retention in a
separate trust domain, HMAC secret rotation/re-anchor, a real external sink injected in
production, export/restore rehearsal, G6 evidence attachment and AC-155 sign-off. The
`AuditStore` continues not to claim retention.
