#!/usr/bin/env node
// Explicit READ-ONLY PROFILE assertion (report 08 gate G5).
// Run AFTER `npm run build`: READ_ONLY_PROFILE=1 node scripts/assert-read-only.mjs
// The default deployment now ships the five gated write tools; use
// `npm run verify:catalogue` for the default profile.

import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dist = join(root, 'dist');
const registryPath = join(dist, 'server', 'tools', 'registry.js');

import { WRITE_CREDENTIAL_KEY_PATTERN, WRITE_TOOL_DENYLIST, assertNoWriteTool, findWriteCredentialEnvKeys } from '../dist/protocol/csrf.js';
import { WRITE_TOOL_NAMES } from '../dist/write/constants.js';

if (process.env['READ_ONLY_PROFILE'] !== '1') {
  console.log('SKIP  verify:read-only is only available behind READ_ONLY_PROFILE=1 (default profile: run verify:catalogue).');
  process.exit(0);
}

const failures = [];
const check = (ok, label) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`);
  if (!ok) failures.push(label);
};

if (!existsSync(registryPath)) {
  console.error('FAIL  dist/server/tools/registry.js not found — run `npm run build` first.');
  process.exit(1);
}

// 1. Semantic check on the SHIPPED module's exported catalogue, using the
//    shipped deny-list helper (the registry registers `activeToolNames()`).
const { activeToolNames, TOOL_NAMES: FULL_CATALOGUE } = await import(registryPath);
const TOOL_NAMES = [...activeToolNames()];
check(Array.isArray(TOOL_NAMES) && TOOL_NAMES.length > 0, `shipped catalogue is non-empty (${TOOL_NAMES.length} tools)`);
let denylistOk = true;
try { assertNoWriteTool(TOOL_NAMES); } catch { denylistOk = false; }
check(denylistOk, 'shipped active catalogue contains no deny-listed write tool');

// 2. The read-only gate is real, not vacuous: every write tool is in the full
//    catalogue and absent from the active one (previously this checked for a
//    literal `registerTool('edit_page'` string that the looping registry can
//    never contain).
const gated = WRITE_TOOL_NAMES.every((name) => FULL_CATALOGUE.includes(name) && !TOOL_NAMES.includes(name));
check(WRITE_TOOL_NAMES.length === WRITE_TOOL_DENYLIST.length && gated,
  `all ${WRITE_TOOL_NAMES.length} write tools are present in TOOL_NAMES and filtered out of the active catalogue`);

// 3. Environment scan: no write-capable credential key may be set.
const envHits = findWriteCredentialEnvKeys(process.env);
check(envHits.length === 0, `no write credential key in env${envHits.length ? `: ${envHits.join(', ')}` : ''}`);

// 4. Config scan: no write-credential field in the validated config object.
const { loadConfig } = await import(join(dist, 'config.js'));
const config = loadConfig({
  USER_AGENT: 'WikiMCP-ReadOnly-Assertion/1.0 (https://example.org/readonly; ops@example.org)',
  MCP_REQUIRE_ORIGIN: 'true',
  MCP_REQUIRE_CSRF: 'true',
  MCP_CSRF_SECRET: 'assertion-only-secret-value',
});
const configHits = Object.keys(config).filter((key) => WRITE_CREDENTIAL_KEY_PATTERN.test(key));
check(configHits.length === 0, `no write credential field in config${configHits.length ? `: ${configHits.join(', ')}` : ''}`);

if (failures.length > 0) {
  console.error(`\nREAD-ONLY ASSERTION FAILED (${failures.length} check(s))`);
  process.exit(1);
}
console.log('\nREAD-ONLY ASSERTION PASSED — no write tool or write credential in shipped artifact.');
