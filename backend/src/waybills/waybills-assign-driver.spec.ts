import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { WaybillsService } from './waybills.service';
import { applyOrderBy, fakeWaybillLock, matchesWhere } from '../testing/where-matcher';

const CO_A = 'co-a';
const CO_B = 'co-b';

function makeHarness() {
  const waybills: any[] = [];
  const drivers: any[] = [];
  const shipments: any[] = [];
  let seq = 0;

  let activeTenant: string | null = null;
  let rlsStrict = false;
  const bareOps: string[] = [];
  const txOps: string[] = [];
  const events: string[] = [];

  const visible = <T extends { companyId: string }>(rows: T[], activeBare: boolean) => {
    if (!activeBare && activeTenant !== null) return rows.filter((r) => r.companyId === activeTenant);
    return rlsStrict ? [] : rows;
  };

  const makeModels = (sink: string[], activeBare: boolean) => ({
    waybill: {
      findFirst: jest.fn(async ({ where }: any) => {
        sink.push('waybill.findFirst');
        return visible(waybills, activeBare).find((w) => w.id === where.id && w.companyId === where.companyId) ?? null;
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        sink.push('waybill.updateMany');
        const matches = visible(waybills, activeBare).filter(
          (w) =>
            w.id === where.id &&
            w.companyId === where.companyId &&
            (where.status === undefined || w.status === where.status),
        );
        matches.forEach((w) => Object.assign(w, data));
        return { count: matches.length };
      }),
    },
    driver: {
      findFirst: jest.fn(async ({ where }: any) => {
        sink.push('driver.findFirst');
        return visible(drivers, activeBare).find((d) => d.id === where.id && d.companyId === where.companyId) ?? null;
      }),
    },
    shipment: {
      findFirst: jest.fn(async ({ where, orderBy }: any) => {
        sink.push('shipment.findFirst');
        const hits = visible(shipments, activeBare).filter((x) => matchesWhere(x, where));
        return applyOrderBy(hits, orderBy)[0] ?? null;
      }),
      create: jest.fn(async ({ data }: any) => {
        sink.push('shipment.create');
        const row = { id: `sh-${++seq}`, ...data };
        shipments.push(row);
        return { ...row };
      }),
      update: jest.fn(async ({ where, data }: any) => {
        sink.push('shipment.update');
        const row = visible(shipments, activeBare).find((s) => s.id === where.id);
        if (!row) throw Object.assign(new Error('Record to update not found'), { code: 'P2025' });
        Object.assign(row, data);
        return { ...row };
      }),
    },
  });

  // The transaction takes the waybill row lock before it reads shipments.
  const txClient: any = {
    ...makeModels(txOps, false),
    $queryRaw: fakeWaybillLock(() => waybills, txOps),
  };
  const bareClient = makeModels(bareOps, true);

  const prisma: any = {
    ...bareClient,
    withTenant: jest.fn(async (companyId: string, fn: (tx: any) => Promise<unknown>) => {
      if (typeof companyId !== 'string' || companyId.trim() === '') {
        throw new Error('withTenant requires a non-empty companyId');
      }
      events.push('withTenant:enter');
      const prev = activeTenant;
      activeTenant = companyId;
      try {
        return await fn(txClient);
      } finally {
        activeTenant = prev;
        events.push('withTenant:exit');
      }
    }),
    scoped: jest.fn(async (companyId: string, txArg: any, fn: (db: any) => Promise<unknown>) =>
      txArg ? fn(txArg) : prisma.withTenant(companyId, fn),
    ),
  };

  const notifications: any = {
    notifyDriverDispatched: jest.fn(() => {
      events.push('notifyDriverDispatched');
    }),
  };
  const compliance: any = {
    assertDispatchable: jest.fn(async () => {
      events.push('assertDispatchable');
      return { compliant: true, blockers: [] };
    }),
  };
  const svc = new WaybillsService(
    prisma,
    {} as any,
    notifications,
    {} as any,
    {} as any,
    {} as any,
    compliance,
    { record: jest.fn() } as any,
  );

  return {
    svc,
    prisma,
    txClient,
    compliance,
    notifications,
    waybills,
    drivers,
    shipments,
    bareOps,
    txOps,
    events,
    enableRlsStrict: () => {
      rlsStrict = true;
    },
  };
}

describe('WaybillsService.assignDriver — single tenant context & compliance gate', () => {
  const future = new Date(Date.now() + 30 * 86_400_000);

  it('runs lookup, compliance gate, compare-and-set claim, and shipment upsert in ONE withTenant and notifies post-commit', async () => {
    const h = makeHarness();
    h.enableRlsStrict();
    h.waybills.push({ id: 'wb-1', companyId: CO_A, trackingNumber: 'TRK-1', status: 'PENDING' });
    h.drivers.push({
      id: 'drv-1',
      companyId: CO_A,
      name: 'Thabo',
      phone: '0821112222',
      vehicleType: 'VAN',
      vehicleReg: 'GP123',
      currentKm: 1000,
      nextServiceKm: 5000,
      nextServiceDate: future,
    });

    const out = await h.svc.assignDriver('wb-1', CO_A, 'drv-1');

    expect(out).toEqual({ success: true, shipmentId: 'sh-1' });
    expect(h.prisma.withTenant).toHaveBeenCalledTimes(1);
    expect(h.bareOps).toEqual([]);
    expect(h.compliance.assertDispatchable).toHaveBeenCalledWith('drv-1', CO_A, {}, h.txClient);
    expect(h.events).toEqual([
      'withTenant:enter',
      'assertDispatchable',
      'withTenant:exit',
      'notifyDriverDispatched',
    ]);
    expect(h.waybills[0].status).toBe('IN_TRANSIT');
    expect(h.shipments[0]).toMatchObject({ waybillId: 'wb-1', companyId: CO_A, driverId: 'drv-1', status: 'IN_TRANSIT' });
  });

  it('aborts inside the transaction before claiming the waybill or notifying when compliance rejects', async () => {
    const h = makeHarness();
    h.enableRlsStrict();
    h.waybills.push({ id: 'wb-1', companyId: CO_A, trackingNumber: 'TRK-1', status: 'PENDING' });
    h.drivers.push({
      id: 'drv-1',
      companyId: CO_A,
      name: 'Thabo',
      phone: '0821112222',
      vehicleType: 'VAN',
      vehicleReg: 'GP123',
      currentKm: 1000,
      nextServiceKm: 5000,
      nextServiceDate: future,
    });
    h.compliance.assertDispatchable.mockRejectedValueOnce(new ForbiddenException('Driver hold'));

    await expect(h.svc.assignDriver('wb-1', CO_A, 'drv-1')).rejects.toThrow(ForbiddenException);
    expect(h.waybills[0].status).toBe('PENDING');
    expect(h.shipments).toHaveLength(0);
    expect(h.notifications.notifyDriverDispatched).not.toHaveBeenCalled();
  });

  it('rejects terminal waybills and cross-tenant drivers before running compliance or writes', async () => {
    const h = makeHarness();
    h.enableRlsStrict();
    h.waybills.push({ id: 'wb-done', companyId: CO_A, trackingNumber: 'TRK-2', status: 'DELIVERED' });
    h.waybills.push({ id: 'wb-open', companyId: CO_A, trackingNumber: 'TRK-3', status: 'PENDING' });
    h.drivers.push({
      id: 'drv-b',
      companyId: CO_B,
      name: 'Other Tenant',
      phone: '0820000000',
      currentKm: 1000,
      nextServiceKm: 5000,
      nextServiceDate: future,
    });

    await expect(h.svc.assignDriver('wb-done', CO_A, 'drv-b')).rejects.toThrow(BadRequestException);
    await expect(h.svc.assignDriver('wb-open', CO_A, 'drv-b')).rejects.toThrow(NotFoundException);
    expect(h.compliance.assertDispatchable).not.toHaveBeenCalled();
    expect(h.notifications.notifyDriverDispatched).not.toHaveBeenCalled();
  });
});

describe('WaybillsService.assignDriver — which shipment is reused (shipment custody)', () => {
  const future = new Date(Date.now() + 30 * 86_400_000);
  const seedDriver = (h: ReturnType<typeof makeHarness>) =>
    h.drivers.push({
      id: 'drv-1', companyId: CO_A, name: 'Thabo', phone: '0821112222', vehicleType: 'VAN',
      vehicleReg: 'GP123', currentKm: 1000, nextServiceKm: 5000, nextServiceDate: future,
    });
  const seedWaybill = (h: ReturnType<typeof makeHarness>) =>
    h.waybills.push({ id: 'wb-1', companyId: CO_A, trackingNumber: 'TRK-1', status: 'COLLECTED' });

  it('reuses the LIVE shipment and never revives a delivered one', async () => {
    const h = makeHarness();
    seedWaybill(h);
    seedDriver(h);
    h.shipments.push(
      { id: 'sh-old', waybillId: 'wb-1', companyId: CO_A, driverId: 'drv-9', status: 'DELIVERED', createdAt: new Date('2026-01-01') },
      { id: 'sh-live', waybillId: 'wb-1', companyId: CO_A, driverId: 'drv-2', status: 'PENDING', createdAt: new Date('2026-02-01') },
    );

    const out = await h.svc.assignDriver('wb-1', CO_A, 'drv-1');

    expect(out).toEqual({ success: true, shipmentId: 'sh-live' });
    expect(h.shipments.find((s) => s.id === 'sh-live')).toMatchObject({ driverId: 'drv-1', status: 'IN_TRANSIT' });
    expect(h.shipments.find((s) => s.id === 'sh-old')).toMatchObject({ driverId: 'drv-9', status: 'DELIVERED' });
  });

  it('creates a NEW shipment when the only history is failed or delivered', async () => {
    const h = makeHarness();
    seedWaybill(h);
    seedDriver(h);
    h.shipments.push({ id: 'sh-failed', waybillId: 'wb-1', companyId: CO_A, driverId: 'drv-9', status: 'FAILED', createdAt: new Date('2026-01-01') });

    const out: any = await h.svc.assignDriver('wb-1', CO_A, 'drv-1');

    expect(out.shipmentId).not.toBe('sh-failed');
    expect(h.shipments.find((s) => s.id === 'sh-failed')).toMatchObject({ driverId: 'drv-9', status: 'FAILED' });
    expect(h.shipments.filter((s) => s.waybillId === 'wb-1' && s.status === 'IN_TRANSIT')).toHaveLength(1);
  });

  it('with two live shipments (legacy duplicate), reassigns the NEWEST one', async () => {
    const h = makeHarness();
    seedWaybill(h);
    seedDriver(h);
    // Oldest first on purpose: taking the first row instead of the newest fails.
    h.shipments.push(
      { id: 'sh-a', waybillId: 'wb-1', companyId: CO_A, driverId: 'drv-x', status: 'PENDING', createdAt: new Date('2026-01-01') },
      { id: 'sh-b', waybillId: 'wb-1', companyId: CO_A, driverId: 'drv-y', status: 'PENDING', createdAt: new Date('2026-02-01') },
    );

    const out = await h.svc.assignDriver('wb-1', CO_A, 'drv-1');

    expect(out).toEqual({ success: true, shipmentId: 'sh-b' });
    expect(h.shipments.find((s) => s.id === 'sh-b')).toMatchObject({ driverId: 'drv-1' });
    expect(h.shipments.find((s) => s.id === 'sh-a')).toMatchObject({ driverId: 'drv-x' });
  });

  it('takes the waybill lock before it reads the shipment it will reassign', async () => {
    const h = makeHarness();
    seedWaybill(h);
    seedDriver(h);
    h.shipments.push({ id: 'sh-live', waybillId: 'wb-1', companyId: CO_A, driverId: 'drv-2', status: 'PENDING', createdAt: new Date('2026-02-01') });

    await h.svc.assignDriver('wb-1', CO_A, 'drv-1');

    const lock = h.txOps.indexOf('waybill.lock');
    const read = h.txOps.indexOf('shipment.findFirst');
    expect(lock).toBeGreaterThanOrEqual(0);
    expect(read).toBeGreaterThan(lock);
  });
});
