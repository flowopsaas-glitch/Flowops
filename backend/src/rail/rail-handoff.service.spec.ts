import {
  HandoffEvidenceStatus,
  HandoffEvidenceType,
  HandoffReadinessStatus,
  IntermodalLegMode,
} from '@prisma/client';
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { RailHandoffService } from './rail-handoff.service';
import { AddHandoffEvidenceDto, CreateHandoffReadinessDto } from './dto/handoff.dto';
import { PrismaService } from '../prisma/prisma.service';
import { BillingService } from '../billing/billing.service';
import { AuditService } from '../audit/audit.service';
import { guardTables } from '../../test/support/tenant-guard';

function setup(overrides: Record<string, unknown> = {}) {
  const readiness = {
    id: 'readiness-1',
    companyId: 'tenant-1',
    consignmentId: 'consignment-1',
    status: HandoffReadinessStatus.DRAFT,
    evidence: [],
    consignment: { id: 'consignment-1', status: 'OFFLOADED', waybills: [] },
    leg: null,
    warehouse: null,
    ...overrides,
  };
  // ── Simulated RLS ────────────────────────────────────────────────────────
  // Postgres denies every row to a connection with no app.company_id set.
  // Modelling that is what makes a tenant boundary OBSERVABLE here at all:
  // without it the `companyId` in each where clause does all the work, and
  // these tests pass just as happily against a service that opens no context —
  // which is the exact state they exist to catch.
  //
  // `intermodalLeg` is deliberately NOT guarded: it carries no companyId and
  // is read outside a context by design, its `consignmentId` filter being the
  // tenant proof. Guarding it would break the code being proven correct.
  const models = {
    railConsignment: { findFirst: jest.fn().mockResolvedValue({ id: 'consignment-1' }) },
    intermodalLeg: { findFirst: jest.fn().mockResolvedValue({ id: 'leg-1' }) },
    warehouse: { findFirst: jest.fn().mockResolvedValue({ id: 'warehouse-1' }) },
    waybill: { findFirst: jest.fn().mockResolvedValue({ id: 'waybill-1' }) },
    railHandoffReadiness: {
      findFirst: jest.fn().mockResolvedValue(readiness),
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn().mockResolvedValue({ ...readiness, evidence: [] }),
      update: jest.fn().mockImplementation(({ data }) => Promise.resolve({ ...readiness, ...data })),
    },
    railHandoffEvidence: {
      findFirst: jest.fn().mockResolvedValue({
        id: 'evidence-1',
        type: HandoffEvidenceType.RAIL_RELEASE,
        status: HandoffEvidenceStatus.PENDING,
        waybillId: null,
      }),
      create: jest.fn().mockResolvedValue({ id: 'evidence-1' }),
      update: jest.fn().mockResolvedValue({ id: 'evidence-1', status: HandoffEvidenceStatus.VERIFIED }),
      findFirstOrThrow: jest.fn().mockResolvedValue({
        id: 'evidence-1', status: HandoffEvidenceStatus.VERIFIED,
      }),
      /**
       * Honours the whole where-clause, including `status`. A double that
       * matched on the id alone would make every compare-and-set succeed and
       * the concurrency cases below could not fail.
       */
      updateMany: jest.fn(async ({ where }: any) => {
        const row = { id: 'evidence-1', readinessId: 'readiness-1', companyId: 'tenant-1', status: 'PENDING' };
        const ok = Object.entries(where ?? {}).every(([k, v]) => row[k] === v);
        return { count: ok ? 1 : 0 };
      }),
    },
  };
  const g = guardTables(models);
  // `scoped` is named explicitly as well as spread: the double-parity guard
  // reads the file text, and a double that defines withTenant without scoped
  // is a trap — a service that adopts `scoped` then fails with "scoped is
  // not a function".
  const prisma = {
    ...g.prisma,
    scoped: g.scoped,
    $transaction: jest.fn(async (fn: any) => fn(g.prisma)),
  } as unknown as PrismaService;
  const billing = { hasFeature: jest.fn().mockResolvedValue(true) } as unknown as BillingService;
  const audit = { record: jest.fn().mockResolvedValue(undefined) } as unknown as AuditService;
  return {
    service: new RailHandoffService(prisma, billing, audit),
    prisma, billing, audit, readiness,
    tenants: g.tenants, ops: g.ops,
  };
}

describe('RailHandoffService', () => {
  /**
   * Evidence is verified once. A second verification used to overwrite
   * `verifiedAt` and emit a second event, so the handover record showed the
   * document verified after the fact.
   */
  describe('verifying handoff evidence', () => {
    it('claims PENDING, the state the guard was checked against', async () => {
      const { service, prisma } = setup();
      await service.verifyEvidence('tenant-1', 'readiness-1', 'evidence-1');

      const call = (prisma.railHandoffEvidence.updateMany as jest.Mock).mock.calls[0][0];
      expect(call.where).toMatchObject({
        id: 'evidence-1', readinessId: 'readiness-1', companyId: 'tenant-1',
        status: HandoffEvidenceStatus.PENDING,
      });
    });

    it('runs the verification inside a tenant context', async () => {
      const { service, prisma } = setup();
      await service.verifyEvidence('tenant-1', 'readiness-1', 'evidence-1');
      expect(prisma.withTenant).toHaveBeenCalledWith('tenant-1', expect.any(Function));
    });

    it('refuses when the evidence was already verified', async () => {
      const { service, prisma } = setup();
      (prisma.railHandoffEvidence.updateMany as jest.Mock).mockResolvedValueOnce({ count: 0 });

      await expect(
        service.verifyEvidence('tenant-1', 'readiness-1', 'evidence-1'),
      ).rejects.toBeInstanceOf(ConflictException);
    });
  });


  it('scopes consignment lookup to the tenant and rejects a foreign consignment', async () => {
    const { service, prisma } = setup();
    (prisma.railConsignment.findFirst as jest.Mock).mockResolvedValue(null);

    await expect(service.create('tenant-2', 'consignment-1', new CreateHandoffReadinessDto()))
      .rejects.toThrow(NotFoundException);
    expect(prisma.railConsignment.findFirst).toHaveBeenCalledWith({
      where: { id: 'consignment-1', companyId: 'tenant-2' },
      select: { id: true },
    });
    expect(prisma.railHandoffReadiness.create).not.toHaveBeenCalled();
  });

  it('accepts only a road leg belonging to the requested consignment', async () => {
    const { service, prisma } = setup();
    (prisma.intermodalLeg.findFirst as jest.Mock).mockResolvedValue(null);

    await expect(service.create('tenant-1', 'consignment-1', Object.assign(
      new CreateHandoffReadinessDto(), { legId: 'foreign-leg' },
    ))).rejects.toThrow(BadRequestException);
    expect(prisma.intermodalLeg.findFirst).toHaveBeenCalledWith({
      where: { id: 'foreign-leg', consignmentId: 'consignment-1', mode: IntermodalLegMode.ROAD },
      select: { id: true },
    });
  });

  it('requires the rail entitlement before reading tenant handoffs', async () => {
    const { service, prisma, billing } = setup();
    (billing.hasFeature as jest.Mock).mockResolvedValue(false);

    await expect(service.list('tenant-1')).rejects.toThrow(ForbiddenException);
    expect(prisma.railHandoffReadiness.findMany).not.toHaveBeenCalled();
  });

  it('prevents evidence from referencing a waybill outside the consignment', async () => {
    const { service, prisma } = setup();
    (prisma.waybill.findFirst as jest.Mock).mockResolvedValue(null);
    const dto = Object.assign(new AddHandoffEvidenceDto(), {
      type: HandoffEvidenceType.WAYBILL_SCAN,
      waybillId: 'foreign-waybill',
    });

    await expect(service.addEvidence('tenant-1', 'readiness-1', dto))
      .rejects.toThrow(BadRequestException);
    expect(prisma.waybill.findFirst).toHaveBeenCalledWith({
      where: { id: 'foreign-waybill', companyId: 'tenant-1', railConsignmentId: 'consignment-1' },
      select: { id: true },
    });
    expect(prisma.railHandoffEvidence.create).not.toHaveBeenCalled();
  });

  it('rejects malformed evidence metadata rather than storing it', async () => {
    const { service, prisma } = setup();
    const dto = Object.assign(new AddHandoffEvidenceDto(), {
      type: HandoffEvidenceType.RAIL_RELEASE,
      metadataJson: '[]',
    });

    await expect(service.addEvidence('tenant-1', 'readiness-1', dto))
      .rejects.toThrow(BadRequestException);
    expect(prisma.railHandoffEvidence.create).not.toHaveBeenCalled();
  });

  it('requires verified COD and billing evidence when linked waybills require them', async () => {
    const waybills = [{ id: 'waybill-1', codAmount: 50, totalAmount: 100 }];
    const { service, prisma } = setup({
      consignment: { id: 'consignment-1', status: 'OFFLOADED', waybills },
    });

    await service.evaluate('tenant-1', 'readiness-1');

    expect(prisma.railHandoffReadiness.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'readiness-1' },
      data: expect.objectContaining({
        status: HandoffReadinessStatus.BLOCKED,
        blockedReasons: expect.arrayContaining([
          'Verified cod reconciliation evidence is required',
          'Verified billing release evidence is required',
        ]),
      }),
    }));
  });

  it('reads a readiness record inside a tenant context, not as the raw role', async () => {
    // `get` is the one caller that hands `getReadiness` no client, so it is
    // the only thing exercising the fallback branch. Without RLS simulated
    // in the double, that branch being scoped or not is unobservable.
    const { service, ops, tenants } = setup();
    const record = await service.get('tenant-1', 'readiness-1');
    expect(record.id).toBe('readiness-1');
    expect(ops.every((o) => o.inTenant)).toBe(true);
    expect(tenants).toEqual(['tenant-1']);
  });

  it('reads the handoff list inside a tenant context', async () => {
    const { service, ops, tenants } = setup();
    await service.list('tenant-1');
    expect(ops.every((o) => o.inTenant)).toBe(true);
    expect(tenants).toEqual(['tenant-1']);
  });

  it('refuses an empty tenant rather than matching every company', async () => {
    // A boundary that cannot establish a tenant must fail, never quietly
    // proceed with isolation switched off.
    const { service, prisma, tenants } = setup();
    await expect(service.get('', 'readiness-1')).rejects.toThrow(/non-empty companyId/);
    expect(prisma.railHandoffReadiness.findFirst).not.toHaveBeenCalled();
    expect(tenants).toEqual([]);
  });

  it('requires readiness before completing a handoff and audits a successful transition', async () => {
    const { service, prisma, audit, readiness } = setup();
    await expect(service.complete('tenant-1', 'readiness-1', 'user-1'))
      .rejects.toThrow(BadRequestException);
    expect(prisma.railHandoffReadiness.update).not.toHaveBeenCalled();

    (prisma.railHandoffReadiness.findFirst as jest.Mock).mockResolvedValue({
      ...readiness,
      status: HandoffReadinessStatus.READY,
    });
    await service.complete('tenant-1', 'readiness-1', 'user-1');
    expect(prisma.railHandoffReadiness.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'readiness-1', companyId: 'tenant-1', status: HandoffReadinessStatus.READY },
      data: expect.objectContaining({
        status: HandoffReadinessStatus.HANDED_OVER,
        handedOverBy: 'user-1',
      }),
    }));
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'rail.handoff.completed',
      actorType: 'tenant',
      targetId: 'readiness-1',
      metadata: expect.objectContaining({ companyId: 'tenant-1', handedOverBy: 'user-1' }),
    }));
  });
});

describe('RailHandoffService tenant isolation', () => {
  it('leaves no tenant-table query outside a context, across every method', async () => {
    // The aggregate. One query can be scoped by accident; the whole service
    // cannot — and with RLS simulated in the double, a query made with no
    // app.company_id set returns nothing, so a missing boundary shows up as
    // wrong answers rather than as a missing assertion.
    const { service, ops, tenants, prisma } = setup();
    (prisma.railHandoffReadiness.findFirst as jest.Mock).mockResolvedValue({
      id: 'readiness-1', companyId: 'tenant-1', consignmentId: 'consignment-1',
      status: HandoffReadinessStatus.DRAFT, evidence: [],
      consignment: { id: 'consignment-1', status: 'OFFLOADED', waybills: [] },
      leg: null, warehouse: null,
    });

    await service.create('tenant-1', 'consignment-1', new CreateHandoffReadinessDto());
    await service.list('tenant-1');
    await service.get('tenant-1', 'readiness-1');
    await service.addEvidence('tenant-1', 'readiness-1', Object.assign(
      new AddHandoffEvidenceDto(), { type: HandoffEvidenceType.RAIL_RELEASE },
    ));
    await service.verifyEvidence('tenant-1', 'readiness-1', 'evidence-1');
    await service.evaluate('tenant-1', 'readiness-1');

    expect(ops.length).toBeGreaterThan(0);
    // intermodalLeg is platform reference data with no companyId, read outside
    // a context by design — everything else here carries one.
    const escaped = ops.filter((o) => !o.inTenant);
    expect(escaped).toEqual([]);
    expect(tenants.length).toBeGreaterThan(0);
    expect(tenants.every((t) => t === 'tenant-1')).toBe(true);
  });
});

/**
 * A missing or foreign readiness id must be a 404, not a 500.
 *
 * `getReadiness` reads with `findFirst`, which returns `T | null`. Before this
 * guard existed every caller dereferenced the result immediately, so a bad id
 * produced `TypeError: Cannot read properties of null (reading 'status')` — and
 * Nest turned that into a 500 Internal Server Error. `get()` was the quiet
 * version: it returned `null` with a 200, so a client rendering the response
 * showed a blank record rather than reporting that the id did not exist.
 *
 * The fix is one guard at the choke point all five endpoints share, so these
 * tests drive all five: if a future refactor inlines `findFirst` into any one of
 * them, that endpoint loses its 404 and goes red here.
 */
describe('RailHandoffService — unknown readiness id', () => {
  const missing = () => {
    const ctx = setup();
    (ctx.prisma.railHandoffReadiness.findFirst as jest.Mock).mockResolvedValue(null);
    return ctx;
  };

  it('get() throws NotFound instead of returning null', async () => {
    const { service } = missing();
    await expect(service.get('tenant-1', 'nope')).rejects.toThrow(NotFoundException);
  });

  it('addEvidence() throws NotFound, and writes nothing', async () => {
    const { service, prisma } = missing();
    await expect(
      service.addEvidence('tenant-1', 'nope', Object.assign(
        new AddHandoffEvidenceDto(), { type: HandoffEvidenceType.RAIL_RELEASE },
      )),
    ).rejects.toThrow(NotFoundException);
    expect(prisma.railHandoffEvidence.create).not.toHaveBeenCalled();
  });

  it('verifyEvidence() throws NotFound, and verifies nothing', async () => {
    const { service, prisma } = missing();
    await expect(
      service.verifyEvidence('tenant-1', 'nope', 'evidence-1'),
    ).rejects.toThrow(NotFoundException);
    expect(prisma.railHandoffEvidence.updateMany).not.toHaveBeenCalled();
  });

  it('evaluate() throws NotFound, and stores no verdict', async () => {
    const { service, prisma } = missing();
    await expect(service.evaluate('tenant-1', 'nope')).rejects.toThrow(NotFoundException);
    expect(prisma.railHandoffReadiness.update).not.toHaveBeenCalled();
  });

  it('complete() throws NotFound, and hands nothing over', async () => {
    const { service, prisma } = missing();
    await expect(service.complete('tenant-1', 'nope')).rejects.toThrow(NotFoundException);
    expect(prisma.railHandoffReadiness.update).not.toHaveBeenCalled();
  });

  /**
   * The load-bearing security property: a record that exists but belongs to
   * another tenant must be indistinguishable from one that does not exist.
   *
   * Under RLS the row is invisible, so `findFirst` returns null and the tenant
   * gets the same 404. What this pins is that we do NOT "helpfully" distinguish
   * the two cases with a 403 or a different message — that difference would let
   * anyone enumerate ids across tenants.
   */
  it('gives a foreign record the same NotFound as a nonexistent one', async () => {
    const foreign = missing();
    const absent = missing();
    const foreignErr = await foreign.service.get('tenant-2', 'readiness-1').catch((e) => e);
    const absentErr = await absent.service.get('tenant-1', 'never-existed').catch((e) => e);

    expect(foreignErr).toBeInstanceOf(NotFoundException);
    expect(absentErr).toBeInstanceOf(NotFoundException);
    expect(foreignErr.getStatus()).toBe(404);
    expect(absentErr.getStatus()).toBe(404);
    expect(foreignErr.message).toBe(absentErr.message);
  });

  it('scopes the lookup to the calling tenant', async () => {
    const { service, prisma } = missing();
    await service.get('tenant-9', 'readiness-1').catch(() => undefined);
    expect(prisma.railHandoffReadiness.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'readiness-1', companyId: 'tenant-9' } }),
    );
  });
});
