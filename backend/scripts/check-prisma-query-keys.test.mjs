import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkKeys } from './check-prisma-query-keys.mjs';

const backend = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Every `*.service.ts` under src/, as paths relative to the backend root. */
function services() {
  const out = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      else if (entry.endsWith('.service.ts') && !entry.endsWith('.spec.ts')) {
        out.push(relative(backend, full));
      }
    }
  };
  walk(join(backend, 'src'));
  return out.sort();
}

/**
 * Every service file must have zero unknown Prisma field names, except the
 * handful listed in KNOWN_FALSE_POSITIVES.
 *
 * Why this file exists: the checker caught a shipped defect that no test and
 * no type-check had caught. `LiveTrackingLinkService.generateLink` wrote
 * `liveTrackingToken` to the Waybill; that column had never existed in
 * schema.prisma or in any migration. An `as any` on the data object silenced
 * the only thing that would have noticed, so the write threw `Unknown
 * argument` in production — on a `@Public()` customer tracking endpoint, which
 * therefore had never once worked. This test is the reason that class of bug
 * cannot recur silently.
 */

/**
 * Files where the checker still reports problems that a human has read and
 * confirmed are NOT defects. Each entry carries the reason, and the count is a
 * ratchet: it may go down, never up. Anything not listed here must be clean.
 */
const KNOWN_FALSE_POSITIVES = {
  'src/copilot/copilot.service.ts': {
    count: 1,
    why: '`where.recipientAddress` is built for a Collection query in a method whose first prisma call targets Company.',
  },
  'src/fleet-maintenance/fleet-maintenance.service.ts': {
    count: 2,
    why: '`where.driverId` / `where.driver` are VehicleService filters in a method that first reads Driver.',
  },
  'src/paystack/paystack.service.ts': {
    count: 10,
    why: '`headers`, `first_name`, `display_name` are axios request options and Paystack API payload keys, not Prisma fields.',
  },
  'src/rail/rail-tariff.service.ts': {
    count: 1,
    why: '`calculationId` is a key inside a Json column value cast to Prisma.InputJsonValue — free-form, not a column.',
  },
  'src/rail/rail-truck-appointments.service.ts': {
    count: 4,
    why: '`waitMinutes`, `revoked`, `start` are response-object keys built next to a query, not query arguments.',
  },
  'src/support/support.service.ts': {
    count: 1,
    why: '`where.status` is a SupportTicket filter built for `(this.prisma as any).supportTicket`.',
  },
};

/** Plant a file with a real defect and confirm the checker finds it. */
function plantedFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'prisma-keys-'));
  writeFileSync(join(dir, 'fixture.ts'), `
@Injectable()
export class FixtureService {
  constructor(private readonly prisma: PrismaService) {}

  // The defect, verbatim in shape: a column that does not exist, with an
  // \`as any\` to silence the only thing that would have noticed.
  async broken(id: string, token: string) {
    await this.prisma.waybill.update({
      where: { id },
      data: { liveTrackingTokn: token } as any,
    });
    return this.prisma.waybill.findFirst({
      where: { liveTrackingTokn: token } as any,
    });
  }

  // Honest code must stay quiet.
  async honest(companyId: string) {
    const where: any = { companyId };
    return this.prisma.waybill.findMany({ where, take: 10 });
  }
}
`);
  return dir;
}

test('prisma query key checker: every service is clean', () => {
  const files = services();
  assert.ok(files.length > 100, `expected the full service tree, got ${files.length}`);

  const dirty = [];
  for (const file of files) {
    const { problems, findings } = checkKeys([file]);
    const allowed = KNOWN_FALSE_POSITIVES[file];
    if (allowed) {
      if (problems > allowed.count) {
        dirty.push(`${file}: ${problems} problem(s), ratchet allows ${allowed.count} — new finding:\n    ${
          findings.map((f) => `${f.line}: ${f.text}`).join('\n    ')}`);
      }
    } else if (problems > 0) {
      dirty.push(`${file}: ${problems} problem(s):\n    ${
        findings.map((f) => `${f.line}: ${f.text}`).join('\n    ')}`);
    }
  }

  assert.equal(dirty.length, 0,
    `unknown Prisma field names found — either fix them or add them to KNOWN_FALSE_POSITIVES with a reason:\n${dirty.join('\n')}`);
});

test('prisma query key checker: the ratchet only tightens', () => {
  // A false positive that gets fixed must not be re-listed at the old count.
  for (const [file, { count }] of Object.entries(KNOWN_FALSE_POSITIVES)) {
    const { problems } = checkKeys([file]);
    assert.ok(problems <= count,
      `${file} reports ${problems}, ratchet is ${count}. Lower the number in KNOWN_FALSE_POSITIVES.`);
  }
});

test('prisma query key checker: detects a planted unknown field', () => {
  const dir = plantedFixture();
  try {
    const { findings } = checkKeys([join(dir, 'fixture.ts')]);
    assert.equal(findings.length, 2, `expected both planted defects, got ${JSON.stringify(findings)}`);
    assert.ok(findings.every((f) => f.text.includes('liveTrackingTokn')),
      `unexpected findings: ${JSON.stringify(findings)}`);
    // And only the broken method, not the honest one.
    assert.ok(findings.every((f) => f.line < 20), 'the honest method must not be reported');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Waybill still carries liveTrackingToken', () => {
  // The guard behind the guard. If this column is dropped again the checker
  // will flag the two call sites — but if the call sites were deleted too,
  // only this test remembers why the column existed.
  const schema = readFileSync(join(backend, 'prisma', 'schema.prisma'), 'utf8');
  assert.match(schema, /liveTrackingToken\s+String\?\s+@unique/,
    'Waybill.liveTrackingToken is gone — the customer live-tracking link cannot be stored.');
});
