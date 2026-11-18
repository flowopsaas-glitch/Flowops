#!/usr/bin/env node
/**
 * Ratchets for the Phase 2 readiness measurement.
 *
 * The point of these tests is that the number cannot quietly get worse, and
 * that the classifier stays honest about what it is measuring.
 *
 * The headline number is MECHANICAL: operations with no tenant context where
 * the tenant is already in scope, so wrapping them is close to typing. That
 * figure must only ever go DOWN — it is the remaining work. Re-record the
 * baseline as modules are converted.
 *
 * The other tests guard the classifier itself. A scanner that silently
 * reclassifies work from "hard" to "easy" would let the headline number fall
 * without any real progress, which is worse than no number at all.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, rmSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, 'rls-phase2-readiness.mjs');
const BASELINE = join(HERE, 'rls-phase2-baseline.json');

// Read the report from a file rather than stdout. Piping ~650 KB through
// console.log truncates it at ~146 KB on this platform, which would otherwise
// fail here as a JSON.parse error pointing at the wrong thing entirely.
const readiness = (root) => {
  const out = join(tmpdir(), `rls-phase2-${process.pid}-${Math.random().toString(36).slice(2)}.json`);
  const args = [SCRIPT, '--format', 'json', '--out', out];
  if (root) args.push('--root', root);
  try {
    execFileSync(process.execPath, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    return JSON.parse(readFileSync(out, 'utf8'));
  } finally {
    rmSync(out, { force: true });
  }
};

const data = readiness();

if (process.argv.includes('--update-baseline')) {
  writeFileSync(BASELINE, JSON.stringify({
    _why: 'Remaining Phase 2 work. MECHANICAL must only fall, never rise.',
    recorded: new Date().toISOString().slice(0, 10),
    mechanical: data.tally.MECHANICAL,
    global: data.tally.GLOBAL,
    unclassified: data.tally.UNCLASSIFIED,
    bare: data.bare,
  }, null, 2) + '\n');
  console.log(`baseline updated: MECHANICAL=${data.tally.MECHANICAL} GLOBAL=${data.tally.GLOBAL} UNCLASSIFIED=${data.tally.UNCLASSIFIED}`);
}

const baseline = existsSync(BASELINE)
  ? JSON.parse(readFileSync(BASELINE, 'utf8'))
  : { mechanical: Infinity, global: Infinity, unclassified: Infinity };

test('the mechanical backlog only ever shrinks', () => {
  assert.ok(data.tally.MECHANICAL <= baseline.mechanical,
    `MECHANICAL work rose from ${baseline.mechanical} to ${data.tally.MECHANICAL}. ` +
    `New tenant queries must be written inside withTenant. If you converted work, ` +
    `re-record with --update-baseline.`);
});

test('every bare operation is classified exactly once', () => {
  const { MECHANICAL, GLOBAL, UNCLASSIFIED } = data.tally;
  assert.equal(MECHANICAL + GLOBAL + UNCLASSIFIED, data.bare,
    `classifier lost operations: ${MECHANICAL}+${GLOBAL}+${UNCLASSIFIED} != ${data.bare}`);
  for (const r of data.rows) {
    assert.ok(['MECHANICAL', 'GLOBAL', 'UNCLASSIFIED'].includes(r.kind),
      `unclassified kind on ${r.file}:${r.line}`);
  }
});

test('the classifier recognises cron sweeps rather than losing them', () => {
  // If @Cron detection rotted, sweeps would fall into UNCLASSIFIED and the
  // "needs reading" bucket would swell while looking like progress.
  //
  // This used to assert `data.tally.GLOBAL > 0` against the real tree. That
  // only ever held while the tree still contained a BARE cron sweep — in other
  // words the canary was measuring our own unfinished work, and it went red the
  // moment the last cross-tenant sweep was exempted with a reason. A canary
  // that depends on a bug is worse than no canary: it punishes finishing.
  //
  // So the guard is now planted rather than scavenged. It asks the only
  // question it actually cares about — does a @Cron method still classify as
  // GLOBAL? — and stays green however far the conversion gets.
  const dir = join(HERE, '__rls_phase2_cron_fixture__');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, 'src', 'probe'), { recursive: true });
  try {
    writeFileSync(
      join(dir, 'src', 'probe', 'probe.service.ts'),
      [
        '@Injectable()',
        'export class ProbeService {',
        '  @Cron(CronExpression.EVERY_HOUR)',
        '  async sweepAllCompanies() {',
        // A model with a companyId column: coverage only counts delegates for
        // tenant-owning models, so `company.findMany` would be invisible here.
        '    return this.prisma.waybill.findMany({ where: { isActive: true } });',
        '  }',
        '}',
        '',
      ].join('\n'),
    );
    const report = readiness(join(dir, 'src'));
    const cron = report.rows.find((r) => r.method.includes('sweepAllCompanies'));
    assert.ok(cron, `expected a sweepAllCompanies finding, got ${JSON.stringify(report.rows)}`);
    assert.equal(cron.kind, 'GLOBAL', 'a @Cron sweep must not be classified as easier work');
    assert.ok(report.tally.GLOBAL > 0, 'the planted cron sweep should count as GLOBAL');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('MECHANICAL really does have a tenant in scope', () => {
  // Guards against loosening the companyId test to inflate the easy bucket.
  for (const r of data.rows.filter((x) => x.kind === 'MECHANICAL')) {
    assert.match(r.method, /companyId|@CurrentUser/,
      `${r.file}:${r.line} classified MECHANICAL but its method has no companyId: ${r.method.slice(0, 80)}`);
  }
});

test('a planted unscoped query is caught as mechanical work', () => {
  // Prove the scanner is live: a query in a method holding a companyId is
  // counted as work to do, not waved through.
  const dir = join(HERE, '__rls_phase2_fixture__');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  try {
    // A throwaway root keeps the fixture isolated from the real tree.
    const src = join(dir, 'src', 'probe');
    mkdirSync(src, { recursive: true });
    // Indentation matters: the scanner identifies the enclosing method by a
    // two-space class-body signature, so the fixture has to look like real code.
    writeFileSync(join(src, 'probe.service.ts'), [
      '@Injectable()',
      'export class ProbeService {',
      '  async list(companyId: string) {',
      '    return this.prisma.waybill.findMany({ where: { companyId } });',
      '  }',
      '}',
      '',
    ].join('\n'));
    const rows = readiness(join(dir, 'src')).rows;
    assert.ok(rows.some((r) => r.model === 'waybill' && r.kind === 'MECHANICAL'),
      `expected a mechanical waybill finding, got ${JSON.stringify(rows)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('zero-bare human summary formats 0% instead of NaN% and states no bare ops remain', () => {
  const dir = join(HERE, '__rls_phase2_zero_fixture__');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, 'src', 'clean'), { recursive: true });
  try {
    writeFileSync(join(dir, 'src', 'clean', 'clean.service.ts'), 'export class CleanService {}\n');
    const out = execFileSync(process.execPath, [SCRIPT, '--root', join(dir, 'src')], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    assert.doesNotMatch(out, /NaN%/);
    assert.match(out, /0\s+MECHANICAL\s+tenant already in scope\s+\(0%\)/);
    assert.match(out, /No bare tenant operations remain\./);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
