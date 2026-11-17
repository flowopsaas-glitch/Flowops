import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';

/**
 * Tenant-context rollout ratchet.
 *
 * Every rail service transaction must run through `PrismaService.withTenant`
 * (which establishes the `app.company_id` RLS context) — not a bare
 * `$transaction`. This suite is the anti-regression guard: if someone re-adds
 * a context-free transaction to a rail service, the build goes red and points
 * at the file.
 *
 * Rollout status: ALL rail services converted (2026-10-12). Other modules may
 * still use bare transactions (phase-1 policies permit it); this ratchet
 * tightens as each module is converted — add its folder to SERVICE_DIRS.
 */

const SRC = join(__dirname, '..');
const SERVICE_DIRS = ['rail']; // extend as modules adopt withTenant

describe('tenant-context rollout — rail services', () => {
  const files = SERVICE_DIRS.flatMap((dir) =>
    readdirSync(join(SRC, dir))
      .filter((f) => f.endsWith('.service.ts'))
      .map((f) => ({ file: `${dir}/${f}`, src: readFileSync(join(SRC, dir, f), 'utf8') })),
  );

  it('finds the rail service files it is meant to guard', () => {
    expect(files.length).toBeGreaterThanOrEqual(8);
  });

  /**
   * A `$transaction` with no tenant context is a legitimate thing to need and a
   * dangerous thing to add by accident, so it is permitted only where the code
   * says out loud why there is no tenant.
   *
   * The case that forced this: a shared rail timetable is a platform row
   * (`companyId` IS NULL) published by the owner surface for every entitled
   * tenant. There is no company in an owner request to scope by, and naming one
   * is worse than naming none — the shared policy hides NULL rows from a
   * context that names a tenant, so the row would be invisible to the query
   * writing it. That transaction is context-free on purpose.
   *
   * A blanket ban would force either a fake tenant or a broken feature. So the
   * check is not "no $transaction" but "no UNMARKED $transaction": the marker
   * has to be on the line that opens it, where whoever adds the next one has to
   * read it.
   */
  const PLATFORM_TRANSACTION = 'PLATFORM TRANSACTION: no tenant exists';

  it('has no UNMARKED context-free $transaction left in rail services', () => {
    const offenders = files
      .filter(({ src }) => /this\.prisma\.\$transaction/.test(src))
      .filter(({ src }) => !src.includes(PLATFORM_TRANSACTION))
      .map(({ file }) => file);
    expect(offenders).toEqual([]);
  });

  it('marks every platform transaction with the reason there is no tenant', () => {
    // The marker is only worth having if it sits next to the call it explains.
    for (const { src } of files) {
      const lines = src.split('\n');
      lines.forEach((line, i) => {
        if (!/this\.prisma\.\$transaction/.test(line)) return;
        const near = lines.slice(Math.max(0, i - 3), i + 2).join('\n');
        // expect() takes a single argument in this repo — no message overload.
        expect(near.includes(PLATFORM_TRANSACTION)).toBe(true);
      });
    }
  });

  it('every rail service that writes through a transaction uses withTenant', () => {
    const withTx = files.filter(({ src }) => /withTenant\(/.test(src));
    // The eight transaction-owning services: rail, rail-slot, rail-handshake,
    // rail-possession, rail-timetable, rail-manifest, rail-telemetry (+ any more).
    expect(withTx.length).toBeGreaterThanOrEqual(7);
    for (const { src } of files) {
      if (/this\.(prisma\.)?withTenant\(|prisma\.withTenant\(/.test(src)) {
        // Comments are stripped before the literal checks: a doc comment that
        // quotes `withTenant('')` to explain why it throws is not a call, and
        // a guard that cannot tell the two apart is a guard against writing
        // documentation.
        const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
        // The invariant is that a context is opened with the tenant the caller
        // supplied — not with a constant, not with some other row's id. Two
        // spellings satisfy it, and the second is only acceptable because it
        // demonstrably comes from the first:
        //
        //   withTenant(companyId, …            — the parameter, as written
        //   withTenant(tenant, …               — companyId with blank discarded
        //
        // The normalised spelling exists because a blank companyId is not a
        // tenant, and passing it to withTenant would throw on a read path that
        // used to answer correctly. A file using it must show the derivation.
        if (/withTenant\(tenant\b/.test(code)) {
          expect(code).toMatch(/tenantOf\(companyId\)/);
        } else {
          expect(code).toMatch(/withTenant\(companyId/);
        }
        // Neither spelling may be a literal: a context opened with a constant
        // tenant is a hard-coded cross-tenant read.
        expect(code).not.toMatch(/withTenant\(\s*['"`]/);
      }
    }
  });

  it('PrismaService still defines withTenant with the SET LOCAL contract', () => {
    const prismaService = readFileSync(join(SRC, 'prisma', 'prisma.service.ts'), 'utf8');
    expect(prismaService).toContain('async withTenant<T>');
    expect(prismaService).toContain("set_config('app.company_id'");
  });
});
