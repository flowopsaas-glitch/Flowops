import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { audit } from './phantom-effect-audit.mjs';

/**
 * Guards over the phantom-effect audit.
 *
 * Two bugs in this codebase logged work that was never done: a dispatch that
 * assigned nobody, and an email-to-waybill promotion that threw on every run
 * for as long as it had existed. Both looked healthy in production because the
 * log said so, and neither failed a test because nothing crashed where anyone
 * was watching.
 *
 * TIER 1 is held at ZERO: no log line in the real tree may claim an effect
 * where neither the method nor anything it calls could have performed it.
 *
 * The fixture test exists because a zero baseline is worthless if the scanner
 * cannot count. It feeds the scanner a file with two known phantoms in it and
 * asserts both are found - one per tier. If this ever passes while the tree is
 * clean, that is evidence, not luck.
 */

const TIER1_BASELINE = 0;

/** A file with two deliberately broken methods in it. */
const FIXTURE = `
import { Injectable, Logger } from '@nestjs/common';

@Injectable()
export class FixtureService {
  private readonly logger = new Logger('FixtureService');

  // TIER 1: logs the effect, performs nothing, delegates to nothing.
  async phantomTierOne(id: string, opts?: { dry?: boolean }): Promise<void> {
    this.logger.log(\`Dispatched waybill \${id} to driver 7\`);
  }

  // TIER 2: logs the effect and calls a helper, but the helper is a stub too.
  async phantomTierTwo(id: string): Promise<void> {
    this.logger.log(\`Marked invoice \${id} as paid\`);
    await this.helper(id);
  }

  private async helper(id: string): Promise<void> {}

  // NOT a phantom: the write is right there in the method.
  async honest(id: string): Promise<void> {
    await this.prisma.waybill.update({ where: { id }, data: { status: 'COLLECTED' } });
    this.logger.log(\`Assigned waybill \${id}\`);
  }
}
`;

test('NO ROT — the real tree logs no effect it could not have performed', () => {
  const tier1 = audit().filter((f) => f.tier === 1);

  const detail = tier1.map((f) => `  ${f.file}:${f.line}  [${f.verb}]\n      ${f.text}`).join('\n');
  assert.equal(
    tier1.length,
    TIER1_BASELINE,
    `log lines claiming an effect with no possible write:\n${detail}\n\n` +
      'Either perform the work before logging it, or change the log to say what\n' +
      'actually happened. A false success log is worse than none: it is what the\n' +
      'next engineer trusts when the customer asks where their parcel is.',
  );
});

test('the scanner can actually count — it catches a planted phantom', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phantom-'));
  try {
    writeFileSync(join(dir, 'fixture.service.ts'), FIXTURE);
    const found = audit(dir);

    // One hit per planted method, and nothing from the honest one.
    assert.equal(found.length, 2, `expected 2 phantoms, got ${found.length}: ${JSON.stringify(found, null, 2)}`);

    const byVerb = Object.fromEntries(found.map((f) => [f.verb, f]));
    assert.ok(byVerb.dispatched, 'the tier-1 phantom was not found');
    assert.equal(byVerb.dispatched.tier, 1, 'a method that delegates nothing is tier 1');
    assert.ok(byVerb.marked, 'the tier-2 phantom was not found');
    assert.equal(byVerb.marked.tier, 2, 'a method that calls a helper is tier 2');

    assert.ok(
      !found.some((f) => f.verb === 'assigned'),
      'the honest method writes before it logs, so it must not be reported',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the scanner reads a method body, not a brace in its signature', () => {
  // Both of these tripped earlier versions: a brace in the parameter type and
  // a brace in the return type. Each collapsed the "method body" to a single
  // object literal, which contains no writes, so a method that plainly writes
  // was reported as a phantom.
  const dir = mkdtempSync(join(tmpdir(), 'phantom-'));
  try {
    writeFileSync(
      join(dir, 'shapes.service.ts'),
      `
export class ShapesService {
  private readonly logger = new Logger('Shapes');

  async paramBrace(id: string, opts?: { mode?: string }): Promise<void> {
    await this.prisma.thing.update({ where: { id }, data: { status: 'DONE' } });
    this.logger.log(\`Updated thing \${id}\`);
  }

  async returnBrace(id: string): Promise<{ ok: boolean; n: number }> {
    await this.prisma.thing.update({ where: { id }, data: { status: 'DONE' } });
    this.logger.log(\`Updated thing \${id}\`);
    return { ok: true, n: 1 };
  }
}
`,
    );
    const found = audit(dir);
    assert.equal(
      found.length,
      0,
      `a brace in a type annotation must not be mistaken for the body:\n${JSON.stringify(found, null, 2)}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
