#!/usr/bin/env node
// Secret-material guard (P0-01). Fails when a tracked file contains private key
// material, a key file that should never be committed, or a token in a live format.
//
// Why this exists: a private SSH key was committed to this repository in 2026 and
// stayed in history (see docs/PRODUCTION_READINESS_EVIDENCE_MATRIX.md, P0-01). Nothing
// in CI looked for it. This check is deliberately narrow and fast. It flags only
// high-confidence shapes, so it does not need an allowlist to pass on a clean tree.
//
// It scans `git ls-files` output (tracked content only). It does not read history,
// and it never prints the matched text, only the file and the rule.
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const RULES = [
  {
    id: 'private-key-block',
    // Built from parts so this file does not itself contain a key header.
    pattern: new RegExp(`-----BEGIN (?:OPENSSH |RSA |EC |DSA |ENCRYPTED |PGP )?PRIVATE ${'KEY'}(?: BLOCK)?-----`),
  },
  { id: 'aws-access-key-id', pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { id: 'github-token', pattern: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/ },
  { id: 'stripe-live-secret', pattern: /\bsk_live_[A-Za-z0-9]{16,}\b/ },
  { id: 'slack-token', pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { id: 'google-api-key', pattern: /\bAIza[0-9A-Za-z_-]{35}\b/ },
];

// File names that must never be tracked, whatever their content.
export const FORBIDDEN_NAME = /(^|\/)(id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|authorized_keys|[^/]+\.(key|pem|p12|pfx|ppk))$/i;

// Files that legitimately hold rule-shaped text. Keep this list short and reviewed.
export const ALLOWED_FILES = new Set([]);

export function findingsForFile(path, text) {
  if (ALLOWED_FILES.has(path)) return [];
  const out = [];
  if (FORBIDDEN_NAME.test(path)) out.push({ path, rule: 'forbidden-file-name' });
  for (const rule of RULES) {
    if (rule.pattern.test(text)) out.push({ path, rule: rule.id });
  }
  return out;
}

export function scanTrackedFiles(cwd = process.cwd()) {
  const listed = execFileSync('git', ['ls-files', '-z'], { cwd, encoding: 'utf8' });
  const files = listed.split('\0').filter(Boolean);
  const findings = [];
  for (const file of files) {
    if (FORBIDDEN_NAME.test(file)) findings.push({ path: file, rule: 'forbidden-file-name' });
    let st;
    try { st = statSync(`${cwd}/${file}`); } catch { continue; }
    // Skip large binaries. Key material is text, and the limit keeps the scan fast.
    if (!st.isFile() || st.size > 2 * 1024 * 1024) continue;
    let text;
    try { text = readFileSync(`${cwd}/${file}`, 'utf8'); } catch { continue; }
    if (text.includes('\0')) continue;
    for (const f of findingsForFile(file, text)) {
      if (f.rule !== 'forbidden-file-name') findings.push(f);
    }
  }
  return { scanned: files.length, findings };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const { scanned, findings } = scanTrackedFiles();
  if (findings.length > 0) {
    for (const f of findings) console.error(`secret-material-guard: ${f.path} matches ${f.rule}`);
    console.error(`secret-material-guard: FAILED (${findings.length} finding(s)). Rotate the credential, then remove it from the tree.`);
    process.exit(1);
  }
  console.log(`secret-material-guard: ok (${scanned} tracked files)`);
}
