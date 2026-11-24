/**
 * Where the schedule optimizer gets its capacity from.
 *
 * The optimizer allocates against the corridor-capacity LEDGER. It must not take capacity
 * from the request body: capacity is a sourced, auditable statement (Annexure 33b, a
 * workbook, an IM confirmation), and a number supplied by the browser is none of those —
 * accepting it lets an allocation be justified by a figure nobody can cite.
 *
 * Prisma is an in-memory fake (backend/test/support).
 */
import { ForbiddenException } from '@nestjs/common';
import { RailCapacityUnit } from '@prisma/client';
import { FakeTable } from '../../test/support/in-memory-db';
import { guardTables } from '../../test/support/tenant-guard';
import { RailOptimizerService } from './rail-optimizer.service';

const DAY = 86_400_000;
const NOW = new Date('2026-10-02T10:00:00.000Z');
const at = (days: number) => new Date(NOW.getTime() + days * DAY);

const COMPANY = 'co-1';

function make(opts: { entitled?: boolean } = {}) {
  const apps = new FakeTable('sa');
  const docs = new FakeTable('doc');
  const possessions = new FakeTable('pos');
  const capacity = new FakeTable('cap');

  // ── Simulated RLS ────────────────────────────────────────────────────────
  // Postgres denies every row to a connection with no app.company_id set.
  // Modelling that is what makes a tenant boundary OBSERVABLE here at all:
  // every read in this service already carries `companyId` in its where clause,
  // so without the simulation the clause does all the work and a service that
  // opens no context at all passes this suite as happily as a correctly scoped
  // one.
  const g = guardTables({
    railSlotApplication: apps as any,
    railOperatorComplianceDoc: docs as any,
    railPossessionWindow: possessions as any,
    railCorridorCapacity: capacity as any,
  });
  const prisma: Record<string, any> = {
    withTenant: g.withTenant,
    /**
     * Mirrors `PrismaService.scoped`: join the caller's transaction when one is
     * handed in, otherwise open one.
     *
     * It sits next to `withTenant` on purpose — a double that defines one
     * without the other is a trap, and the repo's double-parity check fails
     * the build on exactly that.
     */
    scoped: g.scoped,
    railSlotApplication: g.guarded.railSlotApplication,
    railOperatorComplianceDoc: g.guarded.railOperatorComplianceDoc,
    railPossessionWindow: g.guarded.railPossessionWindow,
    railCorridorCapacity: g.guarded.railCorridorCapacity,
  };
  const billing = { hasFeature: jest.fn().mockResolvedValue(opts.entitled ?? true) };
  // A recording double for the allocation workflow. `apply` is a loop over the
  // caller's decisions that must survive one item failing, so the tests need to
  // see which slot calls were made and in what order — not merely that the
  // service returned.
  // Records the tenant as well as the call: `apply` delegates the actual
  // state transition to the slot service, and a tenant argument dropped or
  // hardcoded on the way through would otherwise be invisible here.
  const slotCalls: Array<[string, string, string]> = [];
  const slots = {
    startAssessment: jest.fn(async (companyId: string, id: string) => {
      slotCalls.push(['startAssessment', id, companyId]);
      apps.rows.filter((r: any) => r.id === id).forEach((r: any) => { r.status = 'UNDER_ASSESSMENT'; });
      return { id, status: 'UNDER_ASSESSMENT' };
    }),
    allocate: jest.fn(async (companyId: string, id: string) => {
      slotCalls.push(['allocate', id, companyId]);
      if (id === 'app-boom') throw new Error('allocation refused by the slot service');
      apps.rows.filter((r: any) => r.id === id).forEach((r: any) => { r.status = 'ALLOCATED'; });
      return { id, status: 'ALLOCATED' };
    }),
    reject: jest.fn(async (companyId: string, id: string) => {
      slotCalls.push(['reject', id, companyId]);
      apps.rows.filter((r: any) => r.id === id).forEach((r: any) => { r.status = 'REJECTED'; });
      return { id, status: 'REJECTED' };
    }),
  };

  // Compliance is evaluated BEFORE capacity, so an operator with no documents is deferred
  // for compliance and never reaches the capacity constraint. Seed the four documents a
  // SUBMIT-stage application needs so that capacity is the only variable under test.
  for (const docType of ['RSR_PERMIT', 'INSURANCE', 'ROLLING_STOCK_CERT', 'TRAIN_CREW_CERT']) {
    docs.seed({ companyId: COMPANY, docType, status: 'VALID', validFrom: at(-90), validUntil: at(275) } as any);
  }

  const svc = new RailOptimizerService(prisma as any, billing as any, slots as any);
  return {
    svc, apps, docs, capacity, possessions, billing, slots, slotCalls,
    prisma, ops: g.ops, tenants: g.tenants, bypass: g.bypass,
  };
}

/** An application that is otherwise perfectly allocatable, so capacity is the only variable. */
function seedApplication(apps: FakeTable, over: Partial<Record<string, unknown>> = {}) {
  return apps.seed({
    id: 'app-1',
    companyId: COMPANY,
    applicationNumber: 'RSA-0001',
    corridorCode: 'COR-ORE',
    status: 'SUBMITTED',
    requestedFrom: at(10),
    requestedUntil: at(40),
    trainsPerWeek: 4,
    envelopeCheckStatus: 'COMPATIBLE',
    isDangerousGoods: false,
    ...over,
  } as any);
}

function seedCapacity(capacity: FakeTable, over: Partial<Record<string, unknown>> = {}) {
  return capacity.seed({
    id: 'cap-1',
    companyId: COMPANY,
    corridorCode: 'COR-ORE',
    validFrom: at(-30),
    validUntil: at(60),
    theoreticalPathsPerDay: 20,
    capacityFactor: 0.65,
    practicalPathsPerDay: 8,
    unit: RailCapacityUnit.PATHS_PER_DAY,
    dataStatus: 'SOURCED',
    sourceRef: 'Annexure 33b Capacity_DB FY2026/27',
    ...over,
  } as any);
}

/**
 * Fetch helpers that FAIL BY NAME.
 *
 * `array.find(...)` returns `T | undefined`, and this suite dereferenced the
 * result straight away in 26 places — `proposal.decision`, `proposal.reasons`,
 * and so on. When the row was missing (which is exactly what these tests are
 * asserting about — a corridor with no capacity statement, a proposal that was
 * never produced), the failure was:
 *
 *     TypeError: Cannot read properties of undefined (reading 'decision')
 *
 * which says nothing about WHICH corridor or WHICH application was absent, and
 * reads like a product bug rather than a wrong expectation. A strictNullChecks
 * pass flags all 26; the fix is not a `!` (that would keep the opaque crash and
 * merely hide it from the compiler) but a lookup that names what it could not
 * find.
 *
 * These throw with the identifier and the available keys, so a missing row
 * fails loudly, locally, and legibly.
 */
function found<T>(rows: readonly T[], predicate: (row: T) => boolean, what: string): T {
  const row = rows.find(predicate);
  if (!row) {
    const available = rows.map((r) => JSON.stringify(r).slice(0, 120)).join('\n  ');
    throw new Error(
      `${what} was not produced. The suite expected it to exist, so either the ` +
        `service changed behaviour or this expectation is wrong.\n` +
        `Rows present (${rows.length}):\n  ${available || '(none)'}`,
    );
  }
  return row;
}

const utilizationFor = (result: any, corridorCode: string) =>
  found(
    result.utilization,
    (u: any) => u.corridorCode === corridorCode,
    `utilization row for corridor ${corridorCode}`,
  );

const proposalFor = (result: any, applicationId: string) =>
  found(
    result.proposals,
    (p: any) => p.applicationId === applicationId,
    `proposal for application ${applicationId}`,
  );

describe('RailOptimizerService capacity resolution', () => {
  it('uses the ledger statement, not a caller-supplied figure', async () => {
    const { svc, apps, capacity } = make();
    seedApplication(apps);
    seedCapacity(capacity, { practicalPathsPerDay: 8 }); // 8 paths/day -> 56/week

    // The caller claims an enormous capacity; the ledger says 56/week. The ledger wins.
    const result = await svc.run(COMPANY, { capacity: [{ corridorCode: 'COR-ORE', trainsPerWeek: 999 }] } as any, NOW);

    expect(utilizationFor(result, 'COR-ORE').capacityPerWeek).toBe(56);
  });

  it('converts PATHS_PER_DAY to trains per week at seven days', async () => {
    const { svc, apps, capacity } = make();
    seedApplication(apps);
    seedCapacity(capacity, { practicalPathsPerDay: 5, unit: RailCapacityUnit.PATHS_PER_DAY });

    const result = await svc.run(COMPANY, {} as any, NOW);

    expect(utilizationFor(result, 'COR-ORE').capacityPerWeek).toBe(35);
  });

  it('takes TRAINS_PER_WEEK statements at face value without scaling', async () => {
    const { svc, apps, capacity } = make();
    seedApplication(apps);
    seedCapacity(capacity, { practicalPathsPerDay: 12, unit: RailCapacityUnit.TRAINS_PER_WEEK });

    const result = await svc.run(COMPANY, {} as any, NOW);

    expect(utilizationFor(result, 'COR-ORE').capacityPerWeek).toBe(12);
  });

  it('rounds down so it never claims more capacity than the statement supports', async () => {
    const { svc, apps, capacity } = make();
    seedApplication(apps);
    seedCapacity(capacity, { practicalPathsPerDay: 8.45, unit: RailCapacityUnit.PATHS_PER_DAY }); // 59.15

    const result = await svc.run(COMPANY, {} as any, NOW);

    expect(utilizationFor(result, 'COR-ORE').capacityPerWeek).toBe(59);
  });

  it('falls back to a caller-supplied figure only where the ledger has no statement', async () => {
    const { svc, apps, capacity } = make();
    seedApplication(apps, { corridorCode: 'COR-ORE' });
    seedApplication(apps, { id: 'app-2', applicationNumber: 'RSA-0002', corridorCode: 'COR-COAL' });
    seedCapacity(capacity, { corridorCode: 'COR-ORE', practicalPathsPerDay: 8 }); // 56/week

    const result = await svc.run(
      COMPANY,
      { capacity: [{ corridorCode: 'COR-COAL', trainsPerWeek: 10 }] } as any,
      NOW,
    );

    expect(utilizationFor(result, 'COR-ORE').capacityPerWeek).toBe(56); // ledger
    expect(utilizationFor(result, 'COR-COAL').capacityPerWeek).toBe(10); // fallback
  });

  it('ignores a statement that is not in force on the run date', async () => {
    const { svc, apps, capacity } = make();
    seedApplication(apps);
    seedCapacity(capacity, { validFrom: at(30), validUntil: at(90) }); // starts after the run

    const result = await svc.run(COMPANY, {} as any, NOW);

    expect(utilizationFor(result, 'COR-ORE').capacityPerWeek).toBeNull();
    const proposal = proposalFor(result, 'app-1');
    expect(proposal.decision).toBe('DEFER');
    expect(proposal.reasons.join(' ')).toMatch(/No weekly capacity has been declared/);
  });

  it('ignores an expired statement', async () => {
    const { svc, apps, capacity } = make();
    seedApplication(apps);
    seedCapacity(capacity, { validFrom: at(-120), validUntil: at(-30) }); // ended before the run

    const result = await svc.run(COMPANY, {} as any, NOW);

    expect(utilizationFor(result, 'COR-ORE').capacityPerWeek).toBeNull();
  });

  it('prefers the later statement when periods overlap', async () => {
    const { svc, apps, capacity } = make();
    seedApplication(apps);
    seedCapacity(capacity, { id: 'cap-old', validFrom: at(-60), practicalPathsPerDay: 4 }); // 28/week
    seedCapacity(capacity, { id: 'cap-new', validFrom: at(-10), practicalPathsPerDay: 9 }); // 63/week

    const result = await svc.run(COMPANY, {} as any, NOW);

    expect(utilizationFor(result, 'COR-ORE').capacityPerWeek).toBe(63);
  });

  it('defers rather than allocates when nothing declares capacity for the corridor', async () => {
    const { svc, apps } = make();
    seedApplication(apps);

    const result = await svc.run(COMPANY, {} as any, NOW);

    const proposal = proposalFor(result, 'app-1');
    expect(proposal.decision).toBe('DEFER');
    expect(utilizationFor(result, 'COR-ORE').capacityPerWeek).toBeNull();
  });

  it('allocates within the ledger capacity and defers the excess', async () => {
    const { svc, apps, capacity } = make();
    seedCapacity(capacity, { practicalPathsPerDay: 1, unit: RailCapacityUnit.TRAINS_PER_WEEK }); // 1/week
    seedApplication(apps, { id: 'app-1', applicationNumber: 'RSA-0001', trainsPerWeek: 1 });
    seedApplication(apps, { id: 'app-2', applicationNumber: 'RSA-0002', trainsPerWeek: 1 });

    const result = await svc.run(COMPANY, {} as any, NOW);

    const decisions = result.proposals.map((p: any) => p.decision).sort();
    expect(decisions).toEqual(['ALLOCATE', 'DEFER']);
  });

  it('refuses to run for a tenant without the rail entitlement', async () => {
    const { svc } = make({ entitled: false });

    await expect(svc.run(COMPANY, {} as any, NOW)).rejects.toBeInstanceOf(ForbiddenException);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Possessions — the infrastructure manager owns the track, not the operator
//
// A possession is a window in which the IM has closed a section for
// maintenance. Allocating a train path into one is not a scheduling preference
// that can be optimised around; it is a train routed into a work site. These
// tests pin the two shapes the policy distinguishes, because the difference
// between them is the difference between "re-time it" and "go anyway".
// ═══════════════════════════════════════════════════════════════════════════════
describe('RailOptimizerService possessions', () => {
  const seedPossession = (possessions: FakeTable, over: Partial<Record<string, unknown>> = {}) =>
    possessions.seed({
      id: 'pos-1', companyId: COMPANY, corridorCode: 'COR-ORE', title: 'Bridge 14 weld repair',
      status: 'PLANNED', startsAt: at(10), endsAt: at(40), ...over,
    } as any);

  it('defers a request that lies wholly inside a planned possession', async () => {
    const { svc, apps, capacity, possessions } = make();
    seedApplication(apps, { requestedFrom: at(12), requestedUntil: at(30) }); // inside 10..40
    seedCapacity(capacity, { practicalPathsPerDay: 8 });
    seedPossession(possessions);

    const result = await svc.run(COMPANY, {} as any, NOW);
    const proposal = proposalFor(result, 'app-1');

    expect(proposal.decision).toBe('DEFER');
    expect(proposal.reasons.join(' ')).toMatch(/lies entirely inside planned possession/);
  });

  it('warns but does not defer a request that only partly overlaps a possession', async () => {
    const { svc, apps, capacity, possessions } = make();
    seedApplication(apps, { requestedFrom: at(30), requestedUntil: at(60) }); // overlaps 10..40
    seedCapacity(capacity, { practicalPathsPerDay: 8 });
    seedPossession(possessions);

    const result = await svc.run(COMPANY, {} as any, NOW);
    const proposal = proposalFor(result, 'app-1');

    expect(proposal.decision).toBe('ALLOCATE');
    expect(proposal.warnings.join(' ')).toMatch(/partially overlaps planned possession/);
  });

  it('is unaffected by a possession on a different corridor', async () => {
    // Corridor scoping, not date scoping: a possession closes a SECTION, so a
    // window on another corridor is unaffected even when the dates coincide.
    const { svc, apps, capacity, possessions } = make();
    seedApplication(apps, { corridorCode: 'COR-ORE', requestedFrom: at(12), requestedUntil: at(30) });
    seedCapacity(capacity, { practicalPathsPerDay: 8 });
    seedPossession(possessions, { corridorCode: 'COR-COAL' });

    const result = await svc.run(COMPANY, {} as any, NOW);

    expect(proposalFor(result, 'app-1').decision).toBe('ALLOCATE');
  });

  it('ignores a possession that has already been completed', async () => {
    const { svc, apps, capacity, possessions } = make();
    seedApplication(apps, { requestedFrom: at(12), requestedUntil: at(30) });
    seedCapacity(capacity, { practicalPathsPerDay: 8 });
    seedPossession(possessions, { status: 'COMPLETED' });

    const result = await svc.run(COMPANY, {} as any, NOW);

    // The read filters to PLANNED/ACTIVE, so a finished window is not a
    // constraint on future capacity.
    expect(proposalFor(result, 'app-1').decision).toBe('ALLOCATE');
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Compliance — an operator without current documents is deferred, not refused
// ═══════════════════════════════════════════════════════════════════════════════
describe('RailOptimizerService compliance', () => {
  it('defers an operator whose permit has expired, without ever reaching capacity', async () => {
    const { svc, apps, capacity, docs } = make();
    seedApplication(apps);
    seedCapacity(capacity, { practicalPathsPerDay: 8 }); // capacity is ample
    // The RSR permit lapsed yesterday.
    docs.rows.filter((r: any) => r.docType === 'RSR_PERMIT').forEach((r: any) => { r.validUntil = at(-1); });

    const result = await svc.run(COMPANY, {} as any, NOW);
    const proposal = proposalFor(result, 'app-1');

    expect(proposal.decision).toBe('DEFER');
    expect(proposal.reasons.join(' ')).toMatch(/compliance not satisfied/i);
    // Deferred for paperwork, not for capacity — the distinction matters to an
    // operator who can fix one of those this afternoon.
    expect(proposal.reasons.join(' ')).not.toMatch(/capacity/i);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// apply — human decisions go through the real allocation workflow
// ═══════════════════════════════════════════════════════════════════════════════
describe('RailOptimizerService.apply', () => {
  const ACTOR = { id: 'u-1', email: 'ops@toc.co.za', name: 'Ops', role: 'MANAGER' } as any;

  it('walks SUBMITTED through assessment before allocating, so the state machine holds', async () => {
    const { svc, apps, slots, slotCalls } = make();
    seedApplication(apps, { status: 'SUBMITTED' });

    const out = await svc.apply(COMPANY, { decisions: [{ applicationId: 'app-1', action: 'ALLOCATE' }] } as any, ACTOR);

    expect(out).toMatchObject({ applied: 1, failed: 0 });
    expect(slotCalls).toEqual([
      ['startAssessment', 'app-1', COMPANY],
      ['allocate', 'app-1', COMPANY],
    ]);
    expect(slots.allocate).toHaveBeenCalledTimes(1);
  });

  it('does not re-open assessment on an application already under assessment', async () => {
    const { svc, apps, slots, slotCalls } = make();
    seedApplication(apps, { status: 'UNDER_ASSESSMENT' });

    await svc.apply(COMPANY, { decisions: [{ applicationId: 'app-1', action: 'ALLOCATE' }] } as any, ACTOR);

    expect(slotCalls).toEqual([['allocate', 'app-1', COMPANY]]);
    expect(slots.startAssessment).not.toHaveBeenCalled();
  });

  it('rejects with a reason, and refuses a reason too short to be one', async () => {
    const { svc, apps, slots } = make();
    seedApplication(apps);

    const thin = await svc.apply(COMPANY, { decisions: [{ applicationId: 'app-1', action: 'REJECT', reason: 'no' }] } as any, ACTOR);
    expect(thin).toMatchObject({ applied: 0, failed: 1 });
    expect(thin.results[0].error).toMatch(/at least 3 characters/);
    expect(slots.reject).not.toHaveBeenCalled();

    const good = await svc.apply(
      COMPANY,
      { decisions: [{ applicationId: 'app-1', action: 'REJECT', reason: 'Envelope gauge incompatible' }] } as any,
      ACTOR,
    );
    expect(good).toMatchObject({ applied: 1, failed: 0 });
    expect(slots.reject).toHaveBeenCalledWith(COMPANY, 'app-1', { reason: 'Envelope gauge incompatible' }, ACTOR);
  });

  it('carries on after one item fails — a bad decision does not abandon a good batch', async () => {
    // Batch tolerance is the whole point: an operator reviews twenty proposals
    // and one is stale. Losing the other nineteen because of it means redoing
    // the review, and redoing a review means someone approves in a hurry.
    const { svc, apps } = make();
    seedApplication(apps, { id: 'app-1' });
    seedApplication(apps, { id: 'app-boom' });
    seedApplication(apps, { id: 'app-3' });

    const out = await svc.apply(COMPANY, { decisions: [
      { applicationId: 'app-1', action: 'ALLOCATE' },
      { applicationId: 'app-boom', action: 'ALLOCATE' },
      { applicationId: 'app-3', action: 'REJECT', reason: 'Withdrawn by operator' },
    ] } as any, ACTOR);

    expect(out).toMatchObject({ applied: 2, failed: 1 });
    expect(out.results.map((r: any) => r.ok)).toEqual([true, false, true]);
    expect(out.results[1].error).toMatch(/allocation refused by the slot service/);
  });

  it("refuses an application that is not this tenant's, without calling the workflow", async () => {
    const { svc, apps, slots } = make();
    seedApplication(apps, { companyId: 'co-other' });

    const out = await svc.apply(COMPANY, { decisions: [{ applicationId: 'app-1', action: 'ALLOCATE' }] } as any, ACTOR);

    expect(out).toMatchObject({ applied: 0, failed: 1 });
    expect(out.results[0].error).toMatch(/not found for this tenant/i);
    expect(slots.allocate).not.toHaveBeenCalled();
    expect(slots.startAssessment).not.toHaveBeenCalled();
  });

  it('refuses to apply for a tenant without the rail entitlement', async () => {
    const { svc } = make({ entitled: false });
    await expect(
      svc.apply(COMPANY, { decisions: [{ applicationId: 'app-1', action: 'ALLOCATE' }] } as any, ACTOR),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Tenant isolation — the properties every boundary in this service must hold
//
// These do not assert on arguments; they assert on what the database would have
// done. A service can satisfy every test above by passing the right `companyId`
// into the right `where` clause and still be one refactor from a leak — the
// clause is a convention, the tenant context is the mechanism.
// ═══════════════════════════════════════════════════════════════════════════════
describe('RailOptimizerService tenant isolation', () => {
  const ACTOR = { id: 'u-1', email: 'ops@toc.co.za', name: 'Ops', role: 'MANAGER' } as any;

  it('leaves no tenant-table query outside a context, across every method', async () => {
    const { svc, apps, ops, tenants } = make();
    seedApplication(apps);

    await svc.run(COMPANY, {} as any, NOW);
    await svc.apply(COMPANY, { decisions: [{ applicationId: 'app-1', action: 'ALLOCATE' }] } as any, ACTOR);

    expect(ops.length).toBeGreaterThan(0);
    // Not a single guarded op ran with app.company_id unset. Under real RLS
    // each of these would have matched zero rows — the optimizer would have
    // seen an empty corridor and proposed allocating nothing, which is a
    // silent failure: no error, no audit, just an empty recommendation.
    expect(ops.filter((o) => !o.inTenant)).toEqual([]);
    expect(tenants.length).toBeGreaterThan(0);
    expect(tenants.every((t) => t === COMPANY)).toBe(true);
  });

  it('reads the whole corridor in ONE snapshot, not five independent statements', async () => {
    // The correctness half of the same change. The optimizer's answer is a
    // function of five facts that have to describe the same instant, and the
    // failure it prevents is a scheduling one: an application that moves
    // SUBMITTED → ALLOCATED between the two application reads is counted as
    // pending AND as already allocated, so the corridor's committed capacity is
    // double-counted and the optimizer both proposes it again and charges its
    // trains per week against headroom it has already consumed.
    const { svc, apps, capacity, tenants } = make();
    seedApplication(apps);
    seedCapacity(capacity, { practicalPathsPerDay: 8 });

    await svc.run(COMPANY, {} as any, NOW);

    // One context for the run, not one per read.
    expect(tenants).toEqual([COMPANY]);
  });

  it('refuses an empty tenant rather than matching every company', async () => {
    // A boundary that cannot establish a tenant must fail, never quietly
    // proceed with isolation switched off. `withTenant('')` sets no
    // app.company_id, which makes the RLS policy step aside and every tenant's
    // rows visible — while the coverage audit still counts the call as
    // protected.
    const { svc, tenants } = make();
    const err = /non-empty companyId/;

    await expect(svc.run('', {} as any, NOW)).rejects.toThrow(err);
    await expect(svc.apply('', { decisions: [{ applicationId: 'a', action: 'ALLOCATE' }] } as any, ACTOR))
      .rejects.toThrow(err);
    expect(tenants).toEqual([]);
  });

  it("sees none of another tenant's corridor state", async () => {
    // Behaviour, not argument-matching: tenant B's applications, possessions
    // and capacity statements are invisible, so the optimizer proposes nothing
    // for a corridor it has no view of rather than proposing against another
    // operator's committed capacity.
    const { svc, apps, capacity, possessions } = make();
    apps.seed({ id: 'theirs', companyId: 'co-other', applicationNumber: 'RSA-9001', corridorCode: 'COR-ORE',
      status: 'SUBMITTED', requestedFrom: at(10), requestedUntil: at(40), trainsPerWeek: 4,
      envelopeCheckStatus: 'COMPATIBLE', isDangerousGoods: false } as any);
    capacity.seed({ id: 'cap-theirs', companyId: 'co-other', corridorCode: 'COR-ORE',
      validFrom: at(-30), validUntil: at(60), practicalPathsPerDay: 8,
      unit: RailCapacityUnit.PATHS_PER_DAY } as any);
    possessions.seed({ id: 'pos-theirs', companyId: 'co-other', corridorCode: 'COR-ORE',
      title: 'Their closure', status: 'PLANNED', startsAt: at(10), endsAt: at(40) } as any);

    const result = await svc.run(COMPANY, {} as any, NOW);

    expect(result.proposals).toEqual([]); // nothing proposed for a corridor we cannot see
    expect(result.utilization).toEqual([]);
  });
  it("does not let another tenant's ALLOCATED demand consume our headroom", async () => {
    // Capacity is a shared physical fact, so the leak here is not privacy — it
    // is a wrong answer. `existingAllocations` is what stands between a
    // proposal and a corridor that is already full; if another operator's
    // committed paths are counted as ours, the optimizer defers an application
    // that has room, or worse, proposes into space that is genuinely taken.
    const { svc, apps, capacity } = make();
    seedApplication(apps, { trainsPerWeek: 4, status: 'SUBMITTED' });
    capacity.seed({ id: 'cap-1', companyId: COMPANY, corridorCode: 'COR-ORE',
      validFrom: at(-30), validUntil: at(60), practicalPathsPerDay: 10,
      unit: RailCapacityUnit.TRAINS_PER_WEEK } as any);
    // Another operator already holds 8 of the 10 weekly paths. Invisible to us.
    apps.seed({ id: 'theirs', companyId: 'co-other', applicationNumber: 'RSA-9002',
      corridorCode: 'COR-ORE', status: 'ALLOCATED', trainsPerWeek: 8,
      requestedFrom: at(10), requestedUntil: at(40), envelopeCheckStatus: 'COMPATIBLE',
      isDangerousGoods: false } as any);

    const result = await svc.run(COMPANY, {} as any, NOW);
    const proposal = proposalFor(result, 'app-1');

    // 4 of 10 fits, because their 8 is not ours to count.
    expect(proposal.decision).toBe('ALLOCATE');
    expect(proposal.reasons.join(' ')).toMatch(/Fits declared capacity \(4 of 10/);
  });

  it("does not defer for another tenant's possession", async () => {
    const { svc, apps, capacity, possessions } = make();
    seedApplication(apps, { requestedFrom: at(12), requestedUntil: at(30) });
    capacity.seed({ id: 'cap-1', companyId: COMPANY, corridorCode: 'COR-ORE',
      validFrom: at(-30), validUntil: at(60), practicalPathsPerDay: 10,
      unit: RailCapacityUnit.TRAINS_PER_WEEK } as any);
    // Their closure covers our window exactly. It is not our track to close.
    possessions.seed({ id: 'pos-theirs', companyId: 'co-other', corridorCode: 'COR-ORE',
      title: 'Their bridge weld', status: 'PLANNED', startsAt: at(10), endsAt: at(40) } as any);

    const result = await svc.run(COMPANY, {} as any, NOW);

    expect(proposalFor(result, 'app-1').decision).toBe('ALLOCATE');
  });

  it("does not pass compliance on another tenant's documents", async () => {
    // The sharpest of the three: the failure is silent and it goes the
    // permissive way. Lacking its own valid documents, the operator should be
    // deferred. Seeing a stranger's RSR permit instead makes the optimizer
    // recommend allocating a train to an operator who may not be licensed to
    // run it — and the output looks entirely normal.
    const { svc, apps, capacity, docs } = make();
    seedApplication(apps);
    capacity.seed({ id: 'cap-1', companyId: COMPANY, corridorCode: 'COR-ORE',
      validFrom: at(-30), validUntil: at(60), practicalPathsPerDay: 10,
      unit: RailCapacityUnit.TRAINS_PER_WEEK } as any);
    // We hold no documents at all...
    docs.rows.length = 0;
    // ...and another tenant holds a full, current set.
    for (const docType of ['RSR_PERMIT', 'INSURANCE', 'ROLLING_STOCK_CERT', 'TRAIN_CREW_CERT']) {
      docs.seed({ id: `theirs-${docType}`, companyId: 'co-other', docType,
        status: 'VERIFIED', validFrom: at(-30), validUntil: at(60) } as any);
    }

    const result = await svc.run(COMPANY, {} as any, NOW);
    const proposal = proposalFor(result, 'app-1');

    expect(proposal.decision).toBe('DEFER');
    expect(proposal.reasons.join(' ')).toMatch(/compliance not satisfied/i);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Decision classes — the optimizer has three verdicts and they are not
// interchangeable
//
// ALLOCATE, DEFER and REJECT mean "yes", "not yet" and "no". Getting one wrong
// in the permissive direction is a train on a corridor it does not fit.
// ═══════════════════════════════════════════════════════════════════════════════
describe('RailOptimizerService decision classes', () => {
  const ample = (capacity: FakeTable) =>
    capacity.seed({ id: 'cap-1', companyId: COMPANY, corridorCode: 'COR-ORE',
      validFrom: at(-30), validUntil: at(60), practicalPathsPerDay: 10,
      unit: RailCapacityUnit.TRAINS_PER_WEEK } as any);

  it('REJECTS an INCOMPATIBLE envelope even when capacity and compliance are fine', async () => {
    // Gauge, axle-load and profile limits are physical. There is no amount of
    // spare capacity that makes an oversize consist fit under a bridge, so this
    // is a rejection rather than a deferral — no amount of waiting changes it.
    const { svc, apps, capacity } = make();
    seedApplication(apps, { envelopeCheckStatus: 'INCOMPATIBLE' });
    ample(capacity);

    const result = await svc.run(COMPANY, {} as any, NOW);
    const proposal = proposalFor(result, 'app-1');

    expect(proposal.decision).toBe('REJECT');
    expect(proposal.reasons.join(' ')).toMatch(/INCOMPATIBLE/);
    // Rejected demand does not consume capacity, so it must not be counted.
    expect(proposal.reasons.join(' ')).not.toMatch(/trains\/week on/);
  });

  it('REJECTS a request whose window has already closed, rather than deferring it', async () => {
    const { svc, apps, capacity } = make();
    seedApplication(apps, { requestedFrom: at(-40), requestedUntil: at(-10) });
    ample(capacity);

    const result = await svc.run(COMPANY, {} as any, NOW);
    const proposal = proposalFor(result, 'app-1');

    expect(proposal.decision).toBe('REJECT');
    expect(proposal.reasons.join(' ')).toMatch(/already passed/);
  });

  it('DEFERS an application that states no weekly demand — demand is never assumed', async () => {
    // The temptation is to default it to one train and let the operator
    // correct it. That puts an invented number into a capacity calculation
    // that later allocations are measured against.
    const { svc, apps, capacity } = make();
    seedApplication(apps, { trainsPerWeek: 0 });
    ample(capacity);

    const result = await svc.run(COMPANY, {} as any, NOW);
    const proposal = proposalFor(result, 'app-1');

    expect(proposal.decision).toBe('DEFER');
    expect(proposal.reasons.join(' ')).toMatch(/not stated/);
  });

  it('warns, but still allocates, when the envelope has never been verified', async () => {
    const { svc, apps, capacity } = make();
    seedApplication(apps, { envelopeCheckStatus: null });
    ample(capacity);

    const result = await svc.run(COMPANY, {} as any, NOW);
    const proposal = proposalFor(result, 'app-1');

    // Unverified is not the same as incompatible: the fit is unproven, not
    // violated. Blocking it would stall every corridor without a survey.
    expect(proposal.decision).toBe('ALLOCATE');
    expect(proposal.warnings.join(' ')).toMatch(/not verified/);
  });
});
