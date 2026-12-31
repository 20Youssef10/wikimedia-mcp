import { createHash } from 'node:crypto';
import { issueApprovalToken } from '../write/approvers.js';

/**
 * `wmcp approve` — mints a signed two-person approval token (G11).
 *
 * Runs on the APPROVER's host. The approver holds only their own secret in
 * `MCP_WRITE_APPROVER_SECRETS` (`approverId=secret`), reviews the preview the
 * requester shows them, and binds the token to that preview's `requestState`:
 *
 *   wmcp approve --approver alice --state '<requestState>' [--ttl 900]
 *
 * The printed token is passed back to the requester, who submits both tokens
 * with the confirmed call. A token is useless for any other preview, and the
 * requester cannot mint one because they hold no approver secret.
 */

export type ApproveFlags = { approver: string; state: string; ttlSeconds: number };

export function parseApproveFlags(argv: readonly string[]): ApproveFlags {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === '--approver' || flag === '--state' || flag === '--ttl') {
      if (value === undefined || value.startsWith('--')) throw new Error(`${flag} requires a value`);
      values.set(flag, value);
      index += 1;
      continue;
    }
    throw new Error(`unknown flag ${flag}`);
  }
  const approver = (values.get('--approver') ?? '').trim();
  const state = (values.get('--state') ?? '').trim();
  const ttl = Number(values.get('--ttl') ?? '900');
  if (approver.length === 0) throw new Error('--approver is required');
  if (!state.startsWith('~')) throw new Error('--state must be the requestState returned by the preview');
  if (!Number.isInteger(ttl) || ttl <= 0 || ttl > 900) throw new Error('--ttl must be an integer between 1 and 900');
  return { approver, state, ttlSeconds: ttl };
}

/** `approverId -> secret` from the environment; only the approver's own entry is needed here. */
function secretsFromEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of (env['MCP_WRITE_APPROVER_SECRETS'] ?? '').split(',')) {
    const index = pair.indexOf('=');
    if (index > 0) out[pair.slice(0, index).trim()] = pair.slice(index + 1);
  }
  return out;
}

export function runApproveCli(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  out: (line: string) => void = (line) => console.log(line),
): number {
  try {
    const flags = parseApproveFlags(argv);
    const secret = secretsFromEnv(env)[flags.approver];
    if (secret === undefined || secret.length < 16) {
      throw new Error(`no MCP_WRITE_APPROVER_SECRETS entry (>= 16 characters) for approver '${flags.approver}'`);
    }
    const stateHash = createHash('sha256').update(flags.state).digest('hex');
    const token = issueApprovalToken({ approver: flags.approver, secret, stateHash, ttlSeconds: flags.ttlSeconds });
    out(`Approval token for approver '${flags.approver}' (bound to this preview, expires in ${flags.ttlSeconds} s):`);
    out(token);
    return 0;
  } catch (error) {
    console.error(`approve: ${error instanceof Error ? error.message : String(error)}`);
    console.error('Usage: wmcp approve --approver <id> --state <requestState> [--ttl 900]');
    return 1;
  }
}
