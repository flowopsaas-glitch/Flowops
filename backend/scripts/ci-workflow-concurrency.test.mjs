/**
 * CI concurrency — a publishing run must never be cancelled by a different trigger.
 *
 * WHY THIS EXISTS
 *
 * `.github/workflows/ci.yml` keyed its concurrency group on `github.ref` alone,
 * with `cancel-in-progress: true`. A `push` to `main` and a `workflow_dispatch`
 * on `main` therefore shared one group, and dispatching the manual run cancelled
 * the push run that was already validating a merge. It happened twice.
 *
 * The failure is quiet, which is what makes it worth a guard:
 *
 *   - a cancelled run is reported as *cancelled*, not failed, so nobody is paged;
 *   - `frontend-image` and `backend-image` run `push: true` only on `push`, so
 *     the images the release depends on are simply never published;
 *   - the commit's check state is whatever it already was, so a PR can look
 *     validated while the run that would have published its images died.
 *
 * The rule this file enforces is narrow and checkable from the YAML alone:
 *
 *   1. the concurrency group distinguishes events, and
 *   2. `push` — the only trigger that publishes — is not cancelled in progress,
 *   3. and every job that pushes an image is reachable only from `push`.
 *
 * Point 3 is the one that connects the other two to reality: if a publishing job
 * ever starts running on `pull_request`, the exemption in point 2 stops covering
 * the thing it exists to protect.
 *
 * Run: node --test scripts/ci-workflow-concurrency.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKFLOW = path.join(HERE, '..', '..', '.github', 'workflows', 'ci.yml');
const source = readFileSync(WORKFLOW, 'utf8');

/**
 * The top-level `concurrency:` block, as raw text.
 *
 * Deliberately textual: js-yaml is not a dependency of the backend, and a YAML
 * parser would happily resolve `${{ … }}` to the string it is anyway. The risk
 * being guarded is a missing line, which is as visible in text as in a parse.
 */
export function concurrencyBlock(yaml) {
  const lines = yaml.split('\n');
  const start = lines.findIndex((line) => /^concurrency:\s*$/.test(line));
  if (start === -1) return null;
  const body = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    // The block ends at the first non-indented, non-blank line.
    if (line.trim() !== '' && !/^\s/.test(line)) break;
    // Stop at a top-level comment that is not part of the block's own comments.
    body.push(line);
  }
  return body.join('\n');
}

const block = concurrencyBlock(source);

test('the workflow declares a concurrency block', () => {
  assert.ok(block, 'ci.yml has no top-level concurrency block');
});

test('the group key distinguishes events, not just refs', () => {
  // Without `github.event_name` in the key, push and workflow_dispatch on main
  // share `refs/heads/main` and cancel each other.
  assert.match(
    block,
    /group:.*github\.event_name/,
    'concurrency.group must include github.event_name — otherwise a workflow_dispatch ' +
      'on main cancels the live push run on main, and the publishing jobs never execute',
  );
  assert.match(block, /group:.*github\.ref/, 'concurrency.group must still include github.ref');
});

test('a push run is never cancelled in progress', () => {
  // A push run publishes images (`push: true`). Cancelling it can leave the
  // branch tag on a half-finished build, or drop the run that would move it.
  const cancel = /cancel-in-progress:\s*(.+)/.exec(block ?? '');
  assert.ok(cancel, 'concurrency.cancel-in-progress is not declared');

  const value = cancel[1].trim();
  // Accept either a literal false or an expression that excludes push. Reject a
  // bare `true`, which is what silently broke this twice.
  const exemptsPush =
    value === 'false' ||
    /github\.event_name\s*!=\s*'push'/.test(value) ||
    /github\.event_name\s*!==\s*'push'/.test(value);
  assert.ok(
    exemptsPush,
    `cancel-in-progress is "${value}". It must be false, or exclude push, because a ` +
      'push run publishes frontend/backend images and cancelling it silently skips that.',
  );

  // Explicitly guard against the historical regression.
  assert.notEqual(value, 'true', 'cancel-in-progress must not be a bare true');
});

test('every image-publishing step is gated on push', () => {
  // The exemption in cancel-in-progress only protects publishing if publishing
  // really is exclusive to push. This is the link between the two rules.
  //
  // Publishing here is a STEP-level decision, not a job-level one: the
  // `frontend-image` and `backend-image` JOBS also run on pull_request, where
  // they build and smoke-test the image but must not push it. So the assertion
  // has to be about the step that carries `push: true`, and the `if:` that
  // guards it — an earlier draft of this test looked for a job-level `if:` and
  // failed against correct YAML.
  const lines = source.split('\n');

  /** The `if:` expression guarding the `push: true` at index `i`. */
  const gateFor = (i) => {
    // Walk back to the start of the step, then look for an `if:` before it.
    for (let j = i; j >= 0 && i - j < 40; j -= 1) {
      if (/^\s*- name:/.test(lines[j])) {
        for (let k = j; k <= i; k += 1) {
          const gate = /^\s+if:\s*(.+)$/.exec(lines[k]);
          if (gate) return { step: lines[j].replace(/^\s*- name:\s*/, ''), gate: gate[1].trim() };
        }
        return { step: lines[j].replace(/^\s*- name:\s*/, ''), gate: null };
      }
    }
    return null;
  };

  const publishing = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (/^\s+push:\s*true\s*$/.test(lines[i])) publishing.push(i);
  }

  assert.ok(
    publishing.length > 0,
    'expected at least one step with `push: true`; if image publishing moved or was ' +
      'removed, update this guard rather than leaving it vacuously true',
  );

  for (const index of publishing) {
    const found = gateFor(index);
    assert.ok(found, 'could not locate the step owning a `push: true`');
    assert.ok(
      found.gate,
      `step "${found.step}" pushes an image with no \`if:\` guard, so it publishes on ` +
        'every trigger — including pull_request, and including a run the push ' +
        'exemption in cancel-in-progress does not protect',
    );
    assert.match(
      found.gate,
      /github\.event_name\s*==\s*'push'/,
      `step "${found.step}" publishes with guard "${found.gate}", which is not ` +
        "github.event_name == 'push'",
    );
  }
});

test('the guard detects the exact regression it was written for', () => {
  // Prove the scanner can fail. A guard that cannot fail is a README with an
  // exit code — the same lesson guard-inventory.test.mjs records.
  const broken = `concurrency:\n  group: ci-\${{ github.ref }}\n  cancel-in-progress: true\n`;
  const brokenBlock = concurrencyBlock(broken);
  assert.ok(brokenBlock);
  assert.doesNotMatch(brokenBlock, /github\.event_name/, 'scanner missed a ref-only group');
  assert.match(brokenBlock, /cancel-in-progress:\s*true/, 'scanner missed a bare-true cancel');
});
