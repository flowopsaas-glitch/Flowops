import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKFLOW = path.join(HERE, '..', '..', '.github', 'workflows', 'ci.yml');
const source = readFileSync(WORKFLOW, 'utf8');

test('security scan reports are retained without calling a disabled Code Scanning API', () => {
  // The repository API reports Code Scanning disabled (403). Calling upload-sarif
  // anyway emits failure-level annotations on every successful run while its
  // continue-on-error hides the failure. Keep the SARIF artifact, not the broken
  // Security-tab transport, until the repo setting is explicitly enabled.
  assert.doesNotMatch(source, /github\/codeql-action\/upload-sarif/);
  assert.doesNotMatch(source, /^\s+security-events:\s*write\s*$/m);

  for (const report of [
    'trivy-fs-frontend.sarif',
    'trivy-fs-backend.sarif',
    'trivy-image-results.sarif',
    'trivy-backend-results.sarif',
  ]) {
    assert.ok(source.includes(report), `CI no longer retains ${report}`);
  }
});

test('critical dependency and image gates still fail the jobs', () => {
  for (const name of [
    'Fail on critical dependency findings',
    'Fail on critical frontend image vulnerabilities',
    'Fail on critical backend image vulnerabilities',
  ]) {
    assert.ok(source.includes(`- name: ${name}`), `missing blocking Trivy gate: ${name}`);
  }
});

test('CI JavaScript actions use the Node 24-compatible release majors', () => {
  assert.doesNotMatch(source, /actions\/(?:checkout|setup-node|upload-artifact)@v[1-6](?:\b|\.)/);
  assert.ok(source.includes('actions/checkout@v7'));
  assert.ok(source.includes('actions/setup-node@v7'));
  assert.ok(source.includes('actions/upload-artifact@v7'));
});
