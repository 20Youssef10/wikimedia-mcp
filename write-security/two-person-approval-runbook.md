# G11 — Two-person approval runbook

**Scope:** `protect_page`, `move_page`, `delete_page` and `upload_file` (`TWO_PERSON_TOOLS` in
`src/write/constants.ts`; write contract 16 §2.8 / AC-145). `edit_page` is deliberately excluded.

**Status:** the mechanism is implemented and fixture-tested (`tests/write/approvers.test.ts`,
`tests/write/lifecycle.test.ts`). No real approver identity has been provisioned; that is an
operator action and is **not** evidenced by this document.

## The rule

A high-impact write executes only when the server has verified **two approval tokens**, each
signed by a *different* configured approver, each bound to the *exact* preview the requester is
confirming, and neither minted by the requester. An approval is a signature, not an identity a
caller can assert: a caller holding only the OAuth bearer token cannot manufacture one.

## Configuration

| Key | Constraint |
|---|---|
| `MCP_WRITE_APPROVER_IDS` | Comma-separated, **at least two distinct** ids. |
| `MCP_WRITE_APPROVER_SECRETS` | `approverId=secret` pairs, each secret >= 16 characters, one entry for **every** configured approver. Boot fails if an approver has no entry. |
| `MCP_WRITE_APPROVAL_TTL_SECONDS` | Optional; default 900, may not exceed 900. The longest token lifetime the server accepts. |
| `MCP_WRITE_TWO_PERSON_APPROVAL` | May only be `true` in practice: `false` does **not** disable the check, it fails closed with `approval_required`. |

Secret distribution: the server holds every approver's secret (it must, to verify signatures).
Each approver holds **only their own** secret, set as `MCP_WRITE_APPROVER_SECRETS` on the host
where they run `wmcp approve`. The editing client holds none. Secrets >= 16 characters are the
enforced minimum; prefer 32 random bytes.

## Roles

- **Requester:** the authenticated subject (`sub` of the verified access token) whose call is
  attached to the write. An approver id equal to the requester's subject is rejected as
  self-approval.
- **Approver A and Approver B:** two distinct ids from `MCP_WRITE_APPROVER_IDS`.

## Procedure

1. **Preview.** The requester calls the tool without a confirmation. The server answers with the
   preview (diff, target, prior protections or a move/delete/upload summary), a signed,
   single-use `requestState`, and `approval_state_hash` — the SHA-256 of that `requestState`.
2. **Review out of band.** The requester shows the preview to two approvers through a channel
   outside the MCP transcript (ticket or messaging system). Approvers review the diff, the target
   and the summary; the `requestState` alone is opaque and proves nothing to a human.
3. **Mint.** Each approver, on their own host, runs:

   ```sh
   MCP_WRITE_APPROVER_SECRETS=alice=<alice-secret> \
     wmcp approve --approver alice --state '<requestState>' [--ttl 900]
   # node scripts/wmcp.mjs approve ...   after `npm run build`
   ```

   The command prints `approval.<payload>.<signature>`. The payload is
   `{a: approverId, s: sha256(requestState), iat, exp}`; the signature is HMAC-SHA256 over the
   payload under that approver's secret. The approver never learns or sends the requester's
   token. `--ttl` (default 900) must not exceed the server's `MCP_WRITE_APPROVAL_TTL_SECONDS`,
   or the server rejects the token as having an excessive lifetime.
4. **Confirm.** The requester resubmits the call with the confirmation and both tokens in the
   request `_meta` (`_meta["io.wikimedia-mcp/approvals"]`). Tokens are request metadata, never
   tool arguments.

## What the server verifies

`verifyApprovals` (`src/write/approvers.ts`), called from `enforceApprovals`
(`src/write/handlers.ts`) for every tool in `TWO_PERSON_TOOLS`. Each failure returns
`approval_required` with **zero upstream mutation** and a `denied` audit event:

| Check | Rejection reason |
|---|---|
| The deployment switch is not `true`. | `approval_disabled` |
| Fewer than two tokens. | `missing` |
| A token is not `approval.<payload>.<signature>` with a well-formed payload. | `invalid_token` |
| The named approver is not in `MCP_WRITE_APPROVER_IDS`. | `unconfigured` |
| The signature does not verify under that approver's secret (constant-time compare). | `invalid_token` |
| Expired, issued in the future beyond 60 s of tolerated clock skew, or a lifetime above the configured maximum. | `expired` |
| The token's `s` is not the SHA-256 of the `requestState` being confirmed. | `state_mismatch` |
| The same approver appears twice. | `duplicate` |
| An approver id equals the requester's subject. | `self_approval` |

Because a token is bound to one `requestState`, and each `requestState` is single-use, a token
cannot be replayed for a different preview or for a second execution. Any change to the diff,
target or summary produces a new preview and needs fresh approvals.

## Evidence

The audit event for the attempt stores, in `approvals`, the `sha256-prefix:` hashes of the
approver ids; the capability token is bound to the token hashes; `confirmation_id` identifies the
confirmation and `diff_hash` the approved content. Raw approver ids, tokens and the requestState
are never written to the audit log. Keep the out-of-band ticket (request identifier, approver
identities, timestamp and the preview they saw) alongside the audit export as the human-readable
record.

## Emergency break-glass

There is **no single-approver path in code**: `MCP_WRITE_TWO_PERSON_APPROVAL=false` fails closed
rather than relaxing the rule. In an incident, engage the kill switch
(`MCP_WRITE_KILL_SWITCH=engaged`) and have a human operator act through Wikimedia's own interface
under your incident procedure. Do not share approver secrets to mint both tokens from one host;
that collapses two-person approval into one.

## Related

`write-security/signoff.md`, `write-security/rollback-runbooks.md`,
`handoff/DEPLOYMENT-RUNBOOK.md` §3, `research/17-threat-model-rereview.md`.
