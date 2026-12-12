import 'reflect-metadata';
import { ConflictException, BadRequestException } from '@nestjs/common';
import { ShipmentsService } from './shipments.service';
import { applyOrderBy, fakeWaybillLock, matchesWhere, Row } from '../testing/where-matcher';
import { tenantAware } from '../testing/tenant-double';
import { assertReattemptCustody, createReattemptShipment } from './shipment-custody';

/**
 * Shipment custody at the shipments API (the root cause of duplicate shipments).
 *
 * Before this change the API could attach a second shipment to a waybill that
 * already had a live one, and could move a shipment onto another waybill. Each
 * such row kept its driver, so the dispatch board and the cost and POD checks
 * could disagree about who held the parcel. The rule now: at most one LIVE
 * shipment per waybill. A write that would add a second one is refused (409).
 *
 * The store below evaluates the `where` clauses the service sends (including
 * `in` and `not`) and records the order of lock and reads.
 */

const CO = 'co-1';

function harness() {
  const sink: string[] = [];
  const waybills: Row[] = [
    { id: 'wb-1', companyId: CO },
    { id: 'wb-2', companyId: CO },
    { id: 'wb-empty', companyId: CO },
    { id: 'wb-foreign', companyId: 'co-2' },
  ];
  const shipments: Row[] = [];
  const drivers: Row[] = [
    { id: 'drv-1', companyId: CO, currentKm: 1000, nextServiceKm: 5000, nextServiceDate: null },
    { id: 'drv-2', companyId: CO, currentKm: 1000, nextServiceKm: 5000, nextServiceDate: null },
  ];
  let seq = 0;

  const tx = {
    $queryRaw: fakeWaybillLock(() => waybills, sink),
    shipment: {
      findFirst: jest.fn(async ({ where, select, orderBy }: any = {}) => {
        sink.push('shipment.findFirst');
        const hit = applyOrderBy(shipments.filter((s) => matchesWhere(s, where)), orderBy)[0];
        return hit ? (select ? pick(hit, select) : { ...hit }) : null;
      }),
      findMany: jest.fn(async ({ where, orderBy }: any = {}) => {
        sink.push('shipment.findMany');
        return applyOrderBy(shipments.filter((s) => matchesWhere(s, where)), orderBy).map((s) => ({ ...s }));
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        sink.push('shipment.updateMany');
        const hits = shipments.filter((s) => matchesWhere(s, where));
        hits.forEach((s) => Object.assign(s, data));
        return { count: hits.length };
      }),
      create: jest.fn(async ({ data }: any) => {
        sink.push('shipment.create');
        const row = { id: `sh-${++seq}`, status: 'PENDING', createdAt: new Date(), ...data };
        shipments.push(row);
        return { ...row };
      }),
      update: jest.fn(async ({ where, data }: any) => {
        sink.push('shipment.update');
        const row = shipments.find((s) => s.id === where.id);
        if (!row) throw new Error('not found');
        Object.assign(row, data);
        return { ...row };
      }),
    },
    waybill: {
      findFirst: jest.fn(async ({ where }: any) => {
        sink.push('waybill.findFirst');
        return waybills.find((w) => matchesWhere(w, where)) ?? null;
      }),
    },
    driver: {
      findFirst: jest.fn(async ({ where }: any) => drivers.find((d) => matchesWhere(d, where)) ?? null),
    },
  };

  // tenantAware gives withTenant AND scoped (and rejects an empty companyId),
  // so the double matches what the service calls at runtime.
  const prisma: any = tenantAware({}, tx);
  const gateway: any = { emitShipmentUpdate: jest.fn(), emitRiskScoreUpdated: jest.fn() };
  const compliance: any = { assertDispatchable: jest.fn(async () => undefined) };
  const svc = new ShipmentsService(prisma, gateway, compliance);
  return { svc, sink, shipments, tx, compliance };
}

function pick(row: Row, select: Record<string, boolean>): Row {
  return Object.fromEntries(Object.keys(select).filter((k) => select[k]).map((k) => [k, row[k]]));
}

const live = (id: string, waybillId: string, extra: Row = {}) => ({
  id, waybillId, companyId: CO, driverId: 'drv-x', status: 'PENDING',
  createdAt: new Date('2026-01-01T08:00:00Z'), ...extra,
});

describe('POST /shipments — at most one live shipment per waybill', () => {
  it('refuses a second live shipment on a waybill that already has one, and inserts nothing', async () => {
    const h = harness();
    h.shipments.push(live('sh-1', 'wb-1'));
    await expect(h.svc.create(CO, { waybillId: 'wb-1', driverId: 'drv-1' })).rejects.toBeInstanceOf(ConflictException);
    expect(h.tx.shipment.create).not.toHaveBeenCalled();
    expect(h.shipments).toHaveLength(1);
  });

  it('allows a first shipment on a waybill with none', async () => {
    const h = harness();
    const out: any = await h.svc.create(CO, { waybillId: 'wb-empty', driverId: 'drv-1' });
    expect(out.waybillId).toBe('wb-empty');
    expect(h.shipments).toHaveLength(1);
  });

  it('allows a delivered or failed shipment alongside a live one (history is not a conflict)', async () => {
    const h = harness();
    h.shipments.push(live('sh-1', 'wb-1'));
    const out: any = await h.svc.create(CO, { waybillId: 'wb-1', status: 'DELIVERED' });
    expect(out.status).toBe('DELIVERED');
    expect(h.shipments).toHaveLength(2);
  });

  it('takes the waybill lock before it checks for a live shipment', async () => {
    const h = harness();
    await h.svc.create(CO, { waybillId: 'wb-empty', driverId: 'drv-1' });
    expect(h.sink.indexOf('waybill.lock')).toBeGreaterThanOrEqual(0);
    expect(h.sink.indexOf('shipment.findFirst')).toBeGreaterThan(h.sink.indexOf('waybill.lock'));
  });

  it('refuses a waybill from another tenant before any lock or insert', async () => {
    const h = harness();
    await expect(h.svc.create(CO, { waybillId: 'wb-foreign' })).rejects.toBeInstanceOf(BadRequestException);
    expect(h.sink).not.toContain('waybill.lock');
    expect(h.shipments).toHaveLength(0);
  });
});

describe('PATCH /shipments/:id — custody changes are checked against the target waybill', () => {
  it('refuses moving a live shipment onto a waybill that already has a live one', async () => {
    const h = harness();
    h.shipments.push(live('sh-1', 'wb-1'), live('sh-2', 'wb-2'));
    await expect(h.svc.update('sh-1', CO, { waybillId: 'wb-2' })).rejects.toBeInstanceOf(ConflictException);
    expect(h.shipments.find((s) => s.id === 'sh-1')!.waybillId).toBe('wb-1');
  });

  it('allows moving a live shipment onto a waybill with only history', async () => {
    const h = harness();
    h.shipments.push(live('sh-1', 'wb-1'), live('sh-2', 'wb-2', { status: 'DELIVERED' }));
    const out: any = await h.svc.update('sh-1', CO, { waybillId: 'wb-2' });
    expect(out.waybillId).toBe('wb-2');
  });

  it('REGRESSION: moving a live trip off a waybill that holds older failed history is refused, so the failed trip cannot be revived', async () => {
    const h = harness();
    // S1 failed on wb-1. S2 was assigned afterwards as an unlinked trip, so S1 is superseded.
    h.shipments.push(
      live('sh-1', 'wb-1', { status: 'FAILED', createdAt: new Date('2026-01-01T08:00:00Z') }),
      live('sh-2', 'wb-1', { createdAt: new Date('2026-01-02T08:00:00Z') }),
    );
    // Moving S2 to an empty waybill would leave wb-1 with only S1, which would look unsuperseded.
    await expect(h.svc.update('sh-2', CO, { waybillId: 'wb-empty' })).rejects.toBeInstanceOf(ConflictException);
    expect(h.shipments.find((s) => s.id === 'sh-2')!.waybillId).toBe('wb-1');

    // And the failed trip stays superseded: reviving it is refused while S2 holds wb-1.
    await expect(h.svc.update('sh-1', CO, { status: 'IN_TRANSIT' })).rejects.toBeInstanceOf(ConflictException);
    expect(h.shipments.find((s) => s.id === 'sh-1')!.status).toBe('FAILED');
  });

  it('refuses moving a failed trip to another waybill, so failure history cannot be detached from its waybill', async () => {
    const h = harness();
    h.shipments.push(live('sh-1', 'wb-1', { status: 'FAILED' }), live('sh-2', 'wb-1', { createdAt: new Date('2026-01-02T08:00:00Z') }));
    await expect(h.svc.update('sh-1', CO, { waybillId: 'wb-empty' })).rejects.toBeInstanceOf(ConflictException);
    expect(h.shipments.find((s) => s.id === 'sh-1')!.waybillId).toBe('wb-1');
  });

  it('allows moving a live trip whose waybill holds no older failed history (ordinary unlinked move)', async () => {
    const h = harness();
    h.shipments.push(
      live('sh-1', 'wb-1', { status: 'DELIVERED', createdAt: new Date('2025-12-01T08:00:00Z') }),
      live('sh-2', 'wb-1', { createdAt: new Date('2026-01-02T08:00:00Z') }),
    );
    const out: any = await h.svc.update('sh-2', CO, { waybillId: 'wb-empty' });
    expect(out.waybillId).toBe('wb-empty');
  });

  it('refuses reviving a delivered shipment to live while another live one exists on its waybill', async () => {
    const h = harness();
    h.shipments.push(live('sh-1', 'wb-1', { status: 'DELIVERED' }), live('sh-2', 'wb-1'));
    await expect(h.svc.update('sh-1', CO, { status: 'IN_TRANSIT' })).rejects.toBeInstanceOf(ConflictException);
    expect(h.shipments.find((s) => s.id === 'sh-1')!.status).toBe('DELIVERED');
  });

  it('allows the live shipment to be delivered (leaving the live set is never a conflict)', async () => {
    const h = harness();
    h.shipments.push(live('sh-1', 'wb-1'));
    const out: any = await h.svc.update('sh-1', CO, { status: 'DELIVERED' });
    expect(out.status).toBe('DELIVERED');
  });

  it('re-setting the driver a shipment already has is a no-op, and skips the dispatch check', async () => {
    const h = harness();
    h.shipments.push(live('sh-1', 'wb-1', { driverId: 'drv-1' }));
    await h.svc.update('sh-1', CO, { driverId: 'drv-1' });
    expect(h.compliance.assertDispatchable).not.toHaveBeenCalled();
  });

  it('REGRESSION: a driver change that lands between the read and the lock is dispatch-checked against the locked row', async () => {
    const h = harness();
    h.shipments.push(live('sh-1', 'wb-1', { driverId: 'drv-1' }));
    const realLock = h.tx.$queryRaw;
    h.tx.$queryRaw = jest.fn(async (strings: any, ...values: any[]) => {
      // Another write hands the shipment to drv-2 after this PATCH read it as drv-1.
      h.shipments[0].driverId = 'drv-2';
      return realLock(strings, ...values);
    });

    // This PATCH sets drv-1, which differs from the locked row (drv-2), so it is a real dispatch.
    await h.svc.update('sh-1', CO, { driverId: 'drv-1' });

    expect(h.compliance.assertDispatchable).toHaveBeenCalledWith('drv-1', CO, {}, expect.anything());
  });

  it('a GPS position update skips the lock and the custody check, so legacy duplicates do not block tracking', async () => {
    const h = harness();
    h.shipments.push(live('sh-1', 'wb-1'), live('sh-2', 'wb-1'));
    const out: any = await h.svc.update('sh-1', CO, { currentLat: -26.2, currentLng: 28.0 });
    expect(out.currentLat).toBe(-26.2);
    expect(h.sink).not.toContain('waybill.lock');
  });

  it('REGRESSION: a move that lands between the read and the lock refuses the PATCH and writes nothing', async () => {
    const h = harness();
    h.shipments.push(live('sh-1', 'wb-1'));
    const before = { ...h.shipments[0] };
    const realLock = h.tx.$queryRaw;
    h.tx.$queryRaw = jest.fn(async (strings: any, ...values: any[]) => {
      // Another PATCH moves the shipment after this one read it and before this one locks.
      h.shipments[0].waybillId = 'wb-2';
      return realLock(strings, ...values);
    });

    await expect(h.svc.update('sh-1', CO, { status: 'DELIVERED' })).rejects.toBeInstanceOf(ConflictException);

    expect(h.shipments[0]).toMatchObject({ waybillId: 'wb-2', status: before.status });
  });
});

describe('assertReattemptCustody — a failed parcel goes back out only with a holder', () => {
  it('passes when a LIVE shipment with a driver holds the waybill', async () => {
    const h = harness();
    h.shipments.push(live('sh-1', 'wb-1', { driverId: 'drv-1', status: 'IN_TRANSIT' }));
    await expect(assertReattemptCustody(h.tx as any, 'wb-1', CO)).resolves.toBeUndefined();
  });

  it('refuses (409) when the waybill has no shipment at all', async () => {
    const h = harness();
    await expect(assertReattemptCustody(h.tx as any, 'wb-1', CO)).rejects.toBeInstanceOf(ConflictException);
  });

  it('refuses (409) when the only shipments are history (DELIVERED or FAILED)', async () => {
    const h = harness();
    h.shipments.push(live('sh-1', 'wb-1', { driverId: 'drv-1', status: 'FAILED' }));
    await expect(assertReattemptCustody(h.tx as any, 'wb-1', CO)).rejects.toBeInstanceOf(ConflictException);
  });

  it('refuses (409) when the live shipment has no driver', async () => {
    const h = harness();
    h.shipments.push(live('sh-1', 'wb-1', { driverId: null, status: 'PENDING' }));
    await expect(assertReattemptCustody(h.tx as any, 'wb-1', CO)).rejects.toBeInstanceOf(ConflictException);
  });
});

describe('createReattemptShipment — the reattempt is a NEW shipment linked to the failed one', () => {
  const REASON = 'Customer confirmed a gate code and a Saturday window';

  it('links to the newest prior shipment, chosen by the real ordering, and goes out IN_TRANSIT', async () => {
    const h = harness();
    h.shipments.push(
      { id: 'sh-old', waybillId: 'wb-1', companyId: CO, driverId: 'drv-0', status: 'FAILED', createdAt: new Date('2026-11-01T08:00:00Z') },
      { id: 'sh-new', waybillId: 'wb-1', companyId: CO, driverId: 'drv-0', status: 'FAILED', createdAt: new Date('2026-12-01T08:00:00Z') },
    );

    const out = await createReattemptShipment(h.tx as any, { waybillId: 'wb-1', companyId: CO, driverId: 'drv-1', reason: REASON });

    expect(out.reattemptOfId).toBe('sh-new');
    const created = h.shipments.find((s) => s.id === out.id)!;
    expect(created).toMatchObject({ waybillId: 'wb-1', companyId: CO, driverId: 'drv-1', status: 'IN_TRANSIT', reattemptOfId: 'sh-new', reattemptReason: REASON });
    // The failed shipments are history and are not edited.
    expect(h.shipments.find((s) => s.id === 'sh-new')!.status).toBe('FAILED');
    expect(h.sink).not.toContain('shipment.update');
  });

  it('a waybill with no prior shipment is linked to nothing', async () => {
    const h = harness();
    const out = await createReattemptShipment(h.tx as any, { waybillId: 'wb-empty', companyId: CO, driverId: 'drv-1', reason: REASON });
    expect(out.reattemptOfId).toBeNull();
  });

  it('refuses a reason that says nothing, and creates nothing', async () => {
    const h = harness();
    await expect(
      createReattemptShipment(h.tx as any, { waybillId: 'wb-empty', companyId: CO, driverId: 'drv-1', reason: '   again ' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(h.sink).not.toContain('shipment.create');
  });

  it('refuses a reattempt while a LIVE shipment holds the waybill, and touches nothing', async () => {
    // Covers a shipment ops assigned after the failure (it may never have failed), and an
    // unrecorded failed attempt alike. Neither is closed here: ops reassign it instead.
    const h = harness();
    h.shipments.push(live('sh-live', 'wb-1', { driverId: 'drv-0', status: 'IN_TRANSIT' }));
    const before = h.shipments.map((s) => ({ ...s }));

    await expect(
      createReattemptShipment(h.tx as any, { waybillId: 'wb-1', companyId: CO, driverId: 'drv-1', reason: REASON }),
    ).rejects.toBeInstanceOf(ConflictException);

    expect(h.shipments).toEqual(before);
    expect(h.sink).not.toContain('shipment.create');
    expect(h.sink).not.toContain('shipment.update');
  });

  it('refuses two LIVE shipments on one waybill, because there is no single holder to close', async () => {
    const h = harness();
    h.shipments.push(
      live('sh-a', 'wb-1', { driverId: 'drv-0', status: 'IN_TRANSIT' }),
      live('sh-b', 'wb-1', { driverId: 'drv-2', status: 'PENDING' }),
    );
    const before = h.shipments.length;
    await expect(
      createReattemptShipment(h.tx as any, { waybillId: 'wb-1', companyId: CO, driverId: 'drv-1', reason: REASON }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(h.shipments.length).toBe(before);
    expect(h.shipments.filter((s) => s.status === 'FAILED')).toHaveLength(0);
  });
});
