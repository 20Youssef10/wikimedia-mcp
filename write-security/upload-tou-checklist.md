# G8 — Upload licence / attribution / Terms-of-Use checklist

**Status: PENDING HUMAN SIGN-OFF — not complete. Do not enable `upload_file` on the strength of this document.**

This artefact records the checklist required by write contract 16 §2.7 / AC-146 and report 14 WP1. It is a **documentation artefact only**; no legal or policy approval is asserted by the engineering team.

| # | Check | Evidence required | State |
|---|---|---|---|
| 1 | Licence is one of the signed allowlist (`CC-BY-SA-4.0`, `CC-BY-4.0`, `CC0-1.0`, `PD`, `OWN-WORK-AUTHORISED`) | Signed licence policy | Pending human owner |
| 2 | Attribution string preserved verbatim in the description page | `upload_file` output + audit `content_hash` | Implemented in code; not compliance-approved |
| 3 | Author and source URL recorded | Description wikitext + audit | Implemented in code |
| 4 | Commons Terms of Use reviewed for the deployment | Compliance owner sign-off | Pending human owner |
| 5 | No personal data in uploaded file or description | Human review of each upload | Pending per upload |
| 6 | Per-file licence never replaced by site-wide default | Code inspection (`src/write/handlers.ts`) | Implemented in code |
| 7 | `MCP_UPLOAD_TOU_SIGNED_BY` names a person whose name also appears on a dated `Signature:` line below | Signed record with name, role and date | **Absent** |

## Sign-off record

A sign-off is a line in this file that starts with the word `Signature`, followed by a colon and
then **exactly** the value of `MCP_UPLOAD_TOU_SIGNED_BY` — for a configuration of
`MCP_UPLOAD_TOU_SIGNED_BY="Jane Doe, Compliance Lead, 2027-01-01"` the line would read
`Signature: Jane Doe, Compliance Lead, 2027-01-01`. Boot of a configured write profile fails
unless such a line exists (`hasGenuineUploadSignoff` in `src/write/config.ts`); a configured
string on its own is not a sign-off. This template deliberately contains no signature line: do not
add one on behalf of another person, and never set the environment variable to a placeholder.

Because no signed record exists, `upload_file` remains blocked for real execution
(`licence_not_signed_off`); only preview/dry-run paths are exercised, and they are exercised in
the fixture harness only.
