import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findingsForFile, scanTrackedFiles, FORBIDDEN_NAME } from './secret-material-guard.mjs';

// Fixtures are assembled at run time so this test file never contains a live pattern.
const PEM = ['-----BEGIN OPENSSH', 'PRIVATE KEY-----'].join(' ');
const AWS = 'AKIA' + 'ABCDEFGHIJKLMNOP';
const GH = 'ghp_' + 'a'.repeat(36);
const STRIPE = 'sk_live_' + 'b'.repeat(24);

test('flags a private key block in any text file', () => {
  assert.deepEqual(findingsForFile('docs/notes.md', `hello\n${PEM}\nxyz`), [
    { path: 'docs/notes.md', rule: 'private-key-block' },
  ]);
});

test('flags live-format tokens', () => {
  const rules = findingsForFile('a.ts', `${AWS} ${GH} ${STRIPE}`).map((f) => f.rule);
  assert.deepEqual(rules.sort(), ['aws-access-key-id', 'github-token', 'stripe-live-secret']);
});

test('does not flag ordinary text, placeholders, or short prefixes', () => {
  const text = 'JWT_SECRET=ci-placeholder\nsk_test_123\nghp_short\nAKIA123\nBEGIN PRIVATE KEY (not a header)';
  assert.deepEqual(findingsForFile('.env.example', text), []);
});

test('forbidden file names are caught regardless of content', () => {
  for (const name of ['ssh-key-2026-07-01.key', 'keys/id_rsa', 'x/authorized_keys', 'tls/server.pem']) {
    assert.ok(FORBIDDEN_NAME.test(name), name);
  }
  for (const name of ['src/keyboard.ts', 'docs/keys-policy.md', 'deploy/VPS-RUNBOOK.md']) {
    assert.ok(!FORBIDDEN_NAME.test(name), name);
  }
});

test('the repository tree is clean (no tracked private key material)', () => {
  const { scanned, findings } = scanTrackedFiles(new URL('..', import.meta.url).pathname);
  assert.ok(scanned > 100, `expected to scan the repo, scanned ${scanned}`);
  assert.deepEqual(findings, []);
});
