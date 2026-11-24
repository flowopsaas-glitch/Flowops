import { mkdtempSync, writeFileSync, rmSync, mkdirSync, readdirSync, readFileSync } from 'fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'os';
import { join } from 'path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { audit, sortFindings } from './count-pairing-audit.mjs';

/**
 * Guards over the `_count` pairing audit.
 *
 * Prisma only attaches `_count` to a result when the query asks for it, and the
 * ask differs by operation: `select`/`include` for row reads, a top-level
 * `_count` argument for `groupBy`/`aggregate`. Forget it and the read is
 * `undefined` at runtime with no compile error — arithmetic on it becomes `NaN`,
 * comparisons become silently `false`.
 *
 * Nothing in this repo catches that class today. The stub declares `_count?`
 * because a bare `findMany` genuinely may not carry it, so the type cannot tell
 * "optional" from "you forgot". Making it required would type-check the very
 * query that breaks, converting a noisy false positive into a quiet false
 * negative. This audit is the missing half: it reads the query.
 *
 * TIER 1 is held at ZERO over the real tree. The fixture test below is why that
 * number means anything — it plants a known bug of each resolvable shape and
 * asserts each is found.
 */

const TIER1_BASELINE = 0;
const SCRIPT = fileURLToPath(new URL('./count-pairing-audit.mjs', import.meta.url));

/**
 * A file with deliberately unpaired reads, one per shape the resolver claims to
 * handle. If any of these stops being reported, the scanner has gone blind in
 * that shape and the zero baseline above becomes meaningless.
 */
const FIXTURE = `
import { Injectable } from '@nestjs/common';

@Injectable()
export class FixtureService {
  constructor(private readonly prisma: any) {}

  // TIER 1, direct: groupBy without _count, read straight out of the loop.
  async directTierOne(companyId: string) {
    const byStatus = await this.prisma.withTenant(companyId, (tx) =>
      tx.waybill.groupBy({ by: ['status'], where: { companyId } }),
    );
    const out: Record<string, number> = {};
    for (const g of byStatus) out[g.status] = g._count._all;
    return out;
  }

  // TIER 1, Promise.all destructure: the second element is the unpaired one.
  // A comment here, with a comma in it, has broken the resolver before: it
  // shifted the destructured names against the array elements by one.
  async destructuredTierOne(companyId: string) {
    const [paired, unpaired] = await this.prisma.withTenant(companyId, (tx) =>
      Promise.all([
        tx.waybill.groupBy({ by: ['status'], where: { companyId }, _count: { _all: true } }),
        // note: this one is the bug, and the comma in this comment is the trap
        tx.waybill.groupBy({ by: ['mode'], where: { companyId } }),
      ]),
    );
    return paired.length + unpaired.map((g) => g._count._all).reduce((a, b) => a + b, 0);
  }

  // TIER 1, callback parameter: element of a .map over an unpaired result.
  async callbackTierOne(companyId: string) {
    const rows = await this.prisma.withTenant(companyId, (tx) =>
      tx.waybill.findMany({ where: { companyId }, select: { id: true } }),
    );
    return rows.map((r) => [r.id, r._count._all]);
  }

  // CORRECT: groupBy that requests _count. Must not be reported at all.
  async correctlyPaired(companyId: string) {
    const byStatus = await this.prisma.withTenant(companyId, (tx) =>
      tx.waybill.groupBy({ by: ['status'], where: { companyId }, _count: { _all: true } }),
    );
    return byStatus.map((group) => group._count._all);
  }

  // CORRECT: row read with _count in select. Must not be reported at all.
  async correctlySelected(companyId: string) {
    const companies = await this.prisma.company.findMany({
      select: { id: true, _count: { select: { users: true } } },
    });
    return companies.map((c) => c._count.users);
  }

  // CORRECT: .filter preserves row shape, so this stays resolvable and paired.
  async viaFilter(companyId: string) {
    const companies = await this.prisma.company.findMany({
      select: { id: true, isActive: true, _count: { select: { users: true } } },
    });
    return companies.filter((c) => c.isActive).map((c) => c._count.users);
  }

  // CORRECT: .filter into a variable, then looped. The chase through a
  // shape-preserving helper is what keeps this resolvable; without it the read
  // would be reported as TIER 2 and the guard would quietly become noise.
  async viaFilterVariable(companyId: string) {
    const companies = await this.prisma.company.findMany({
      select: { id: true, isActive: true, _count: { select: { users: true } } },
    });
    const active = companies.filter((c) => c.isActive);
    const out: number[] = [];
    for (const c of active) out.push(c._count.users);
    return out;
  }

  // TIER 2: the read precedes any declaration of the name. The paired groupBy
  // below it must NOT be borrowed — a scanner that searches the whole method
  // instead of the lines above the read would call this safe, and a genuine
  // unpaired read above its own sibling would then never be reported.
  async readBeforeDeclaration(companyId: string) {
    const first = this.consume(late._count._all);
    const late = tx.waybill.groupBy({ by: ['status'], where: { companyId }, _count: { _all: true } });
    return [first, late];
  }

  // The accumulator of a a .reduce is not an element of the collection. Reading
  // a _count read off it is a mistake, and the audit has to say so rather than
  // resolve it to the collection the callback runs over.
  async accumulatorRead(items: any[]) {
    return items.reduce((acc: any, r: any) => acc + r._count._all + acc._count._all, 0);
  }

  private consume(_n: any): any {
    return _n;
  }

  // TIER 2: the origin is a helper's return, so no verdict is possible here.
  async fromHelper(companyId: string) {
    const totals = await this.helper(companyId);
    return totals.map((t: any) => t._count._all);
  }

  private async helper(_companyId: string): Promise<any[]> {
    return [];
  }
}
`;

/** TIER 1, direct: a function-opening line that ALSO ends in `{`. */
const CONTROL_FLOW_FIXTURE = `
@Injectable()
export class ControlFlowService {
  constructor(private readonly prisma: any) {}

  async loopOpener(companyId: string) {
    const rows = await this.prisma.withTenant(companyId, (tx) =>
      tx.waybill.groupBy({ by: ['status'], where: { companyId } }),
    );
    const out: Record<string, number> = {};
    for (const r of rows) {
      out[r.status] = r._count._all;
    }
    return out;
  }
}
`;

function runOn(files) {
  const dir = mkdtempSync(join(tmpdir(), 'count-pairing-'));
  try {
    mkdirSync(join(dir, 'src'), { recursive: true });
    for (const [name, body] of Object.entries(files)) {
      writeFileSync(join(dir, 'src', name), body);
    }
    return audit({ root: join(dir, 'src') });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('finds a TIER 1 read when groupBy never requested _count', () => {
  const findings = runOn({ 'fixture.service.ts': FIXTURE });
  const hit = findings.find((f) => f.line > 0 && f.receiver === 'g' && f.key === '_all' && f.tier === 1);
  assert.ok(hit, 'the direct groupBy without _count was not reported as TIER 1');
  assert.match(hit.reason, /groupBy/);
});

test('finds a TIER 1 read inside a Promise.all destructure', () => {
  const findings = runOn({ 'fixture.service.ts': FIXTURE });
  // The read itself is on the callback element (`g`), so identity comes from the
  // expression: it must be the SECOND Promise.all element, the `by: ['mode']`
  // one that sits after a comment containing a comma. Resolving to the first
  // element instead is the exact failure this asserts against.
  const hit = findings.find((f) => f.tier === 1 && /by: \['mode'\]/.test(f.expression));
  assert.ok(
    hit,
    'the second Promise.all element was not identified as the unpaired one — either the ' +
      'resolver stopped following array destructuring, or a comment containing a comma ' +
      'shifted the names against the elements',
  );
});

test('finds a TIER 1 read through a callback parameter', () => {
  const findings = runOn({ 'fixture.service.ts': FIXTURE });
  const hit = findings.find((f) => f.receiver === 'r' && f.tier === 1);
  assert.ok(hit, 'the .map element of an unpaired findMany was not reported');
});

test('finds a TIER 1 read when a for-loop line is the nearest opener above it', () => {
  const findings = runOn({ 'control-flow.service.ts': CONTROL_FLOW_FIXTURE });
  const hit = findings.find((f) => f.receiver === 'r' && f.tier === 1);
  assert.ok(
    hit,
    'the read was not reported — do not let `for (const x of y) {` be mistaken for a method ' +
      'signature; that truncates the block above the loop and hides the query it reads from',
  );
});

test('finds a TIER 2 read whose origin is outside the method', () => {
  const findings = runOn({ 'fixture.service.ts': FIXTURE });
  const hit = findings.find((f) => f.receiver === 't' && f.tier === 2);
  assert.ok(hit, 'the read on a helper return was not reported even as TIER 2');
  assert.match(hit.reason, /helper|delegate|binding/i);
});

test('does not report paired groupBy, selected rows, or a .filter of them', () => {
  const findings = runOn({ 'fixture.service.ts': FIXTURE });
  const falsePositives = findings.filter(
    (f) => ['byStatus', 'group', 'companies', 'c'].includes(f.receiver) && f.tier === 1,
  );
  assert.deepEqual(
    falsePositives,
    [],
    `paired queries were reported as bugs: ${falsePositives.map((f) => `${f.receiver}._count.${f.key}`).join(', ')}`,
  );
});

test('the real tree holds TIER 1 at zero', () => {
  const findings = audit({ root: join(process.cwd(), 'src') });
  const tier1 = findings.filter((f) => f.tier === 1);
  assert.equal(
    tier1.length,
    TIER1_BASELINE,
    `unpaired _count reads found:\n${tier1
      .map((f) => `  ${f.file}:${f.line}  ${f.receiver}._count.${f.key} — ${f.reason}`)
      .join('\n')}`,
  );
});

test('the fixture yields exactly the planted findings and nothing else', () => {
  const findings = runOn({ 'fixture.service.ts': FIXTURE });
  const summary = findings.map((f) => `T${f.tier} ${f.receiver}._count.${f.key}`);

  // Three unpaired reads and two that need a human — no more, no less. An exact
  // count is the point: an extra finding means the scanner is now reporting
  // correct code, and a missing one means a shape went blind.
  assert.deepEqual(
    summary.sort(),
    [
      'T1 g._count._all',
      'T1 g._count._all',
      'T1 r._count._all',
      'T2 acc._count._all',
      'T2 late._count._all',
      'T2 r._count._all',
      'T2 t._count._all',
    ].sort(),
    `unexpected findings: ${summary.join(', ')}`,
  );
});

test('a read is not bound to a declaration that appears below it', () => {
  const findings = runOn({ 'fixture.service.ts': FIXTURE });
  const hit = findings.find((f) => f.receiver === 'late');
  assert.ok(
    hit,
    'the read above the declaration was silently bound to the paired query below it — ' +
      'resolution must only consider bindings that precede the read',
  );
  assert.equal(hit.tier, 2);
});

test('a reduce accumulator is not resolved as a collection element', () => {
  const findings = runOn({ 'fixture.service.ts': FIXTURE });
  const hit = findings.find((f) => f.receiver === 'acc');
  assert.ok(hit, 'reading _count off a reduce accumulator was not reported at all');
  assert.match(
    hit.reason,
    /accumulator/,
    'the accumulator was treated as a collection element — reduce position 0 is the ' +
      'accumulator, and resolving it to the iterated array is how a projection gets ' +
      'credited with a verdict it never earned',
  );
});

test('a paired query survives a .filter into a variable', () => {
  const findings = runOn({ 'fixture.service.ts': FIXTURE });
  const wrong = findings.filter((f) => f.receiver === 'active' || f.receiver === 'c');
  assert.deepEqual(
    wrong,
    [],
    'a shape-preserving .filter lost the pairing — the chase through it was removed or broken',
  );
});

test('--check gates the tree, so the ratchet cannot be pulled and left un-run', () => {
  // `guard-inventory` requires every `--check` script to be executed against the
  // real tree, and it counts this call as the execution. Without it the audit
  // would be a report nobody reads: the fixture tests below prove the scanner
  // can SEE a bug, not that the repo is free of one.
  assert.doesNotThrow(
    () => execFileSync(process.execPath, [SCRIPT, '--check'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }),
    'count-pairing-audit --check failed; an unpaired _count read is in the tree',
  );
});

test('a read on an optional-chained .find is resolved to its query', () => {
  // `stats.find(s => s.status === 'DELIVERED')?._count._all` is the shape six
  // reads in this repo take. It must resolve to the groupBy that produced
  // `stats`, NOT fall through to "unparseable receiver": a receiver the scanner
  // gives up on is a read it never checked.
  const findings = runOn({
    'optional.service.ts': `
export class OptionalService {
  constructor(private readonly prisma: any) {}
  async paired(companyId: string) {
    const stats = await tx.waybill.groupBy({ by: ['status'], where: { companyId }, _count: { _all: true } });
    return stats.find((s) => s.status === 'DELIVERED')?._count._all || 0;
  }
  async unpaired(companyId: string) {
    const stats = await tx.waybill.groupBy({ by: ['status'], where: { companyId } });
    return stats.find((s) => s.status === 'DELIVERED')?._count._all || 0;
  }
}
`,
  });
  assert.equal(
    findings.length,
    1,
    `expected exactly one finding (the unpaired read); got ${findings.map((f) => `T${f.tier} ${f.receiver}`).join(', ') || 'none'}`,
  );
  assert.equal(findings[0].tier, 1);
  assert.match(findings[0].reason, /groupBy/);
});

test('an unparseable receiver is reported, not dropped', () => {
  // Indexed access is the shape that used to vanish. A dropped read looks
  // exactly like a healthy one, so the audit must say "look here" instead of
  // saying nothing.
  const findings = runOn({
    'indexed.service.ts': `
export class IndexedService {
  constructor(private readonly prisma: any) {}
  async firstRow(companyId: string) {
    const rows = await tx.waybill.groupBy({ by: ['status'], where: { companyId }, _count: { _all: true } });
    return rows[0]._count._all;
  }
}
`,
  });
  const hit = findings.find((f) => f.key === '_all');
  assert.ok(hit, 'the read on an indexed expression disappeared from the output entirely');
  assert.equal(hit.tier, 2);
  assert.match(hit.reason, /indexed|computed|identifier chain/);
});

test('judged findings never outnumber the reads they came from', () => {
  // A tripwire on fabricated findings. The audit may stay quiet about a read
  // only by resolving it to a query that requests _count; it must never emit
  // more findings than there are reads in the tree.
  const root = join(process.cwd(), 'src');
  let tokens = 0;
  const visit = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts')) {
        tokens += (readFileSync(full, 'utf8').match(/\._count\??\.\s*[A-Za-z_$][\w$]*/g) ?? []).length;
      }
    }
  };
  visit(root);
  assert.ok(tokens > 50, `only ${tokens} reads found - the counter went blind`);

  const findings = audit({ root });
  assert.ok(
    findings.length <= tokens,
    `the audit reported ${findings.length} findings from only ${tokens} reads`,
  );
});

test('the audit still finds reads at all - a silent scanner passes nothing', () => {
  // Guards the guard: if the read pattern stopped matching, every assertion
  // above would pass on an empty set, and a broken scanner would look perfect.
  const findings = audit({ root: join(process.cwd(), 'src') });
  assert.ok(
    findings.length > 0,
    'the tree has known unresolvable reads in it; finding none means the pattern went blind',
  );
});

test('reports the real line, not an offset from the previous read', () => {
  // The line counter advances through the text instead of re-slicing from zero
  // for every read. That is a performance change, and a wrong one would misplace
  // every finding after the first on a file — so pin exact numbers on a fixture
  // with known blank lines.
  const fixture = [
    'export class Lines {',                 // 1
    '  constructor(private readonly p: any) {}', // 2
    '  async a(id: string) {',              // 3
    '    const one = await tx.m.groupBy({ by: [1] });', // 4
    '    const two = await tx.m.groupBy({ by: [2] });', // 5
    '',                                     // 6
    '    return [one._count._all, two._count._all];', // 7
    '  }',                                  // 8
    '}',                                    // 9
  ].join('\n');
  const findings = runOn({ 'lines.service.ts': fixture });
  assert.deepEqual(
    findings.map((f) => f.line).sort((a, b) => a - b),
    [7, 7],
    `expected both reads on line 7, got lines ${findings.map((f) => f.line).join(', ')}`,
  );
  assert.deepEqual(
    findings.map((f) => f.receiver).sort(),
    ['one', 'two'],
  );
});

test('every finding carries a tier, a reason and a place', () => {
  const findings = audit({ root: join(process.cwd(), 'src') });
  for (const f of findings) {
    assert.ok(f.tier === 1 || f.tier === 2, `bad tier ${f.tier} at ${f.file}:${f.line}`);
    assert.ok(f.reason && f.reason.length > 0, `no reason at ${f.file}:${f.line}`);
    assert.ok(f.file.startsWith('src/'), `path not repo-relative at ${f.file}:${f.line}`);
    assert.ok(f.line > 0, `no line at ${f.file}`);
  }
});

test('findings are ordered by file then line, so output diffs cleanly', () => {
  // Feed the comparator an order the walk can produce but the reader cannot
  // read: unsorted files, and a later line ahead of an earlier one.
  const shuffled = [
    { file: 'src/zeta.service.ts', line: 10 },
    { file: 'src/alpha.service.ts', line: 40 },
    { file: 'src/alpha.service.ts', line: 7 },
  ];
  assert.deepEqual(
    sortFindings(shuffled).map((f) => `${f.file}:${f.line}`),
    ['src/alpha.service.ts:7', 'src/alpha.service.ts:40', 'src/zeta.service.ts:10'],
    'sortFindings is not ordering by file then line',
  );

  const real = audit({ root: join(process.cwd(), 'src') });
  assert.deepEqual(real, sortFindings([...real]), 'audit() output is not in sorted order');
});