import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { WaybillsService } from './waybills.service';
import { tenantAware } from '../testing/tenant-double';

/**
 * Who may write DELIVERED. The driver portal's POST /waybills/:id/deliver ends in
 * recordDelivery. Its check used to accept any driver who appears anywhere in the
 * waybill's shipment history. So a driver whose failed attempt was reattempted by
 * someone else could still deliver the parcel with a recipient name and no proof.
 *
 * These tests run the real sequence on a stateful double: the failed driver, the
 * reattempt to a different driver, and the refusals that follow.
 */

const CO = 'co-1';
// A 1x1 PNG that passes the signature check.
const PNG_1PX =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const DRIVER_A = 'drv-A';
const DRIVER_B = 'drv-B';

type ShipRow = { id: string; driverId: string | null; status: string; createdAt: Date; waybillId: string; companyId: string; deliveredAt?: Date };

function makeService(initialStatus: string, shipments: ShipRow[], onUpload?: (key: string) => void) {
  const waybill: any = { id: 'wb-1', companyId: CO, trackingNumber: 'FO-9', status: initialStatus, podRecipient: null };
  const drivers = [
    { id: DRIVER_A, userId: 'u-A', companyId: CO, isActive: true },
    { id: DRIVER_B, userId: 'u-B', companyId: CO, isActive: true },
  ];
  const withShipments = () => ({ ...waybill, shipments: shipments.map((s) => ({ ...s, driver: null })) });

  const tx: any = {
    $queryRaw: jest.fn(async () => [{ id: 'wb-1' }]),
    waybill: {
      findFirst: jest.fn(async ({ where }: any) =>
        where.id === 'wb-1' && where.companyId === CO ? withShipments() : null),
      updateMany: jest.fn(async ({ where, data }: any) => {
        if (where.id !== 'wb-1' || where.companyId !== CO) return { count: 0 };
        Object.assign(waybill, data);
        return { count: 1 };
      }),
    },
    driver: {
      findFirst: jest.fn(async ({ where }: any) =>
        drivers.find((d) => d.userId === where.userId && d.companyId === where.companyId) ?? null),
    },
    shipment: {
      findMany: jest.fn(async ({ where }: any) =>
        shipments.filter((s) => s.waybillId === where.waybillId && s.companyId === where.companyId)),
      findFirst: jest.fn(async ({ where }: any) =>
        shipments.find((s) => s.waybillId === where.waybillId && s.companyId === where.companyId &&
          where.status.in.includes(s.status)) ?? null),
      updateMany: jest.fn(async ({ where, data }: any) => {
        let count = 0;
        for (const s of shipments) {
          if (s.waybillId === where.waybillId && s.companyId === where.companyId && where.status.in.includes(s.status)) {
            Object.assign(s, data);
            count++;
          }
        }
        return { count };
      }),
    },
  };

  // tenantAware adds withTenant and scoped, reusing this same tx inside a context.
  const prisma: any = tenantAware(tx);
  const storage = {
    hasPublicBase: jest.fn(() => true),
    upload: jest.fn(async (key: string) => {
      onUpload?.(key);
      return key;
    }),
    delete: jest.fn(async () => undefined),
    publicFileUrl: jest.fn((key: string) => `https://assets.example.com/${key}`),
  };
  const notifications = { notifyWaybillStatus: jest.fn(async () => undefined) };
  const ecommerce = { pushStatusToShopify: jest.fn(async () => undefined) };

  const svc = Object.create(WaybillsService.prototype) as WaybillsService;
  Object.assign(svc as any, { prisma, notifications, ecommerce, storage, logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() } });
  return { svc, waybill, shipments, tx, storage };
}

// Captured after every trip in these fixtures was created (1000, 2000, 3000).
const CAPTURED_AT = new Date(5000).toISOString();
// The trip the driver captured on. The live shipment in these fixtures is 's-new'.
const LIVE_TRIP = 's-new';
// Pass null for a call that names no trip (undefined would pick the default).
const deliver = (svc: WaybillsService, userId: string, role = 'DRIVER', shipmentId: string | null = LIVE_TRIP) =>
  svc.recordDelivery('wb-1', CO, { recipient: 'T. Mokoena', capturedAt: CAPTURED_AT, shipmentId: shipmentId ?? undefined }, undefined, { userId, role });
const deliverWithProof = (svc: WaybillsService, userId: string, shipmentId: string | null = LIVE_TRIP) =>
  svc.recordDelivery('wb-1', CO, { recipient: 'T. Mokoena', signatureBase64: PNG_1PX, capturedAt: CAPTURED_AT, shipmentId: shipmentId ?? undefined }, undefined, { userId, role: 'DRIVER' });

describe('recordDelivery — only the driver who holds the parcel now may deliver it', () => {
  const failedA: ShipRow = { id: 's-failed', driverId: DRIVER_A, status: 'FAILED', createdAt: new Date(1000), waybillId: 'wb-1', companyId: CO };
  const liveB: ShipRow = { id: 's-new', driverId: DRIVER_B, status: 'IN_TRANSIT', createdAt: new Date(2000), waybillId: 'wb-1', companyId: CO };

  it('refuses the driver whose failed attempt was reattempted by someone else, and writes nothing', async () => {
    const h = makeService('OUT_FOR_DELIVERY', [{ ...failedA }, { ...liveB }]);
    await expect(deliver(h.svc, 'u-A')).rejects.toThrow(ForbiddenException);
    expect(h.waybill.status).toBe('OUT_FOR_DELIVERY');
    expect(h.tx.waybill.updateMany).not.toHaveBeenCalled();
    expect(h.shipments[1].status).toBe('IN_TRANSIT');
  });

  it('lets the current holder deliver; the live shipment becomes DELIVERED and the failed one stays history', async () => {
    const h = makeService('OUT_FOR_DELIVERY', [{ ...failedA }, { ...liveB }]);
    await deliver(h.svc, 'u-B');
    expect(h.waybill.status).toBe('DELIVERED');
    expect(h.shipments.find((s) => s.id === 's-new')).toMatchObject({ status: 'DELIVERED' });
    expect(h.shipments.find((s) => s.id === 's-failed')).toMatchObject({ status: 'FAILED' });
  });

  it('replays a second delivery by the same driver to the same recipient: the record is returned, nothing is written', async () => {
    // The first response may have been lost in transit. The driver's retry must
    // succeed from the record, not fail, and must not rewrite the proof.
    const h = makeService('OUT_FOR_DELIVERY', [{ ...failedA }, { ...liveB }]);
    await deliver(h.svc, 'u-B');
    const again: any = await deliver(h.svc, 'u-B');
    expect(again.status).toBe('DELIVERED');
    expect(h.tx.waybill.updateMany).toHaveBeenCalledTimes(1);
  });

  it('refuses a different recipient once the parcel is delivered, and writes nothing', async () => {
    const h = makeService('OUT_FOR_DELIVERY', [{ ...failedA }, { ...liveB }]);
    await deliver(h.svc, 'u-B');
    await expect(
      h.svc.recordDelivery('wb-1', CO, { recipient: 'Someone Else', capturedAt: CAPTURED_AT, shipmentId: LIVE_TRIP }, undefined, { userId: 'u-B', role: 'DRIVER' }),
    ).rejects.toThrow(ForbiddenException);
    expect(h.tx.waybill.updateMany).toHaveBeenCalledTimes(1);
  });

  it('refuses a driver on a parcel that is failed and has no live holder', async () => {
    const h = makeService('FAILED_DELIVERY', [{ ...failedA, status: 'FAILED' }]);
    await expect(deliver(h.svc, 'u-A')).rejects.toThrow(ForbiddenException);
    expect(h.waybill.status).toBe('FAILED_DELIVERY');
  });

  it('REGRESSION: an operations delivery on a parcel with no live trip is refused (409), and writes nothing', async () => {
    // The proof is captured against a LIVE trip. A failed trip is history, so there is none to name.
    const h = makeService('OUT_FOR_DELIVERY', [{ ...failedA }]);
    await expect(deliver(h.svc, 'u-ops', 'MANAGER', null)).rejects.toBeInstanceOf(ConflictException);
    expect(h.waybill.status).toBe('OUT_FOR_DELIVERY');
    expect(h.shipments.find((s: any) => s.id === 's-failed')?.status).toBe('FAILED');
  });
});

describe('recordDelivery — a legacy duplicate LIVE trip is refused, never completed', () => {
  // Two LIVE trips on one parcel: the driver holding the newest one, and a sibling another
  // driver never proved against. Closing "every LIVE shipment" would complete the sibling.
  const holder: ShipRow = { id: 's-new', driverId: DRIVER_B, status: 'IN_TRANSIT', createdAt: new Date(2000), waybillId: 'wb-1', companyId: CO };
  const sibling: ShipRow = { id: 's-dup', driverId: DRIVER_A, status: 'PENDING', createdAt: new Date(1500), waybillId: 'wb-1', companyId: CO };

  it('a driver proof is refused before any upload, and neither trip is completed', async () => {
    const h = makeService('OUT_FOR_DELIVERY', [{ ...holder }, { ...sibling }]);
    await expect(deliverWithProof(h.svc, 'u-B')).rejects.toThrow(ConflictException);
    expect(h.storage.upload).not.toHaveBeenCalled();
    expect(h.waybill.status).toBe('OUT_FOR_DELIVERY');
    expect(h.shipments.map((s) => s.status)).toEqual(['IN_TRANSIT', 'PENDING']);
  });

  it('an ops delivery is refused the same way, and the sibling is left as it was', async () => {
    const h = makeService('OUT_FOR_DELIVERY', [{ ...holder }, { ...sibling }]);
    await expect(deliver(h.svc, 'u-ops', 'MANAGER', null)).rejects.toThrow(ConflictException);
    expect(h.waybill.status).toBe('OUT_FOR_DELIVERY');
    expect(h.shipments.map((s) => s.status)).toEqual(['IN_TRANSIT', 'PENDING']);
  });

  it('a sibling trip that appears during the upload is refused under the lock, and the upload is removed', async () => {
    // The pre-upload check passes: one LIVE trip at that moment. A second LIVE trip lands while the
    // photo uploads. Only the check under the waybill lock can see it.
    const shipments: ShipRow[] = [{ ...holder }];
    let landed = false;
    const h = makeService('OUT_FOR_DELIVERY', shipments, () => {
      if (landed) return;
      landed = true;
      shipments.push({ ...sibling });
    });
    await expect(deliverWithProof(h.svc, 'u-B')).rejects.toThrow(ConflictException);
    expect(h.storage.delete).toHaveBeenCalled();
    expect(h.waybill.status).toBe('OUT_FOR_DELIVERY');
    expect(h.shipments.map((s) => s.status)).toEqual(['IN_TRANSIT', 'PENDING']);
  });

  it('a single LIVE trip still delivers, so the refusal is only for the duplicate', async () => {
    const h = makeService('OUT_FOR_DELIVERY', [{ ...holder }, { ...sibling, status: 'DELIVERED' }]);
    await deliver(h.svc, 'u-B');
    expect(h.waybill.status).toBe('DELIVERED');
    expect(h.shipments.find((s) => s.id === 's-new')).toMatchObject({ status: 'DELIVERED' });
  });
});

describe('recordDelivery — proof is checked before it is stored, and is never replaced', () => {
  const failedA: ShipRow = { id: 's-failed', driverId: DRIVER_A, status: 'FAILED', createdAt: new Date(1000), waybillId: 'wb-1', companyId: CO };
  const liveB: ShipRow = { id: 's-new', driverId: DRIVER_B, status: 'IN_TRANSIT', createdAt: new Date(2000), waybillId: 'wb-1', companyId: CO };

  it('a former driver is refused BEFORE anything is uploaded, so the holder\'s proof is never overwritten', async () => {
    const h = makeService('OUT_FOR_DELIVERY', [{ ...failedA }, { ...liveB }]);
    await expect(deliverWithProof(h.svc, 'u-A')).rejects.toThrow(ForbiddenException);
    expect(h.storage.upload).not.toHaveBeenCalled();
    expect(h.waybill.status).toBe('OUT_FOR_DELIVERY');
  });

  it('the proof is stored under a key unique to this capture, never under a key shared with other captures', async () => {
    const h = makeService('OUT_FOR_DELIVERY', [{ ...failedA }, { ...liveB }]);
    await deliverWithProof(h.svc, 'u-B');
    const key = h.storage.upload.mock.calls[0][0] as string;
    expect(key).toMatch(/^pod\/signatures\/co-1\/wb-1-[0-9a-f-]{36}\.png$/);
  });

  it('a reattempt to the same driver that lands during the upload refuses the capture and removes what it uploaded', async () => {
    const shipments: ShipRow[] = [{ ...liveB }];
    let landed = false;
    const h = makeService('OUT_FOR_DELIVERY', shipments, () => {
      if (landed) return;
      landed = true;
      // The old trip closes and a new trip goes to the same driver, between the
      // custody check made before the upload and the write under the lock.
      shipments[0].status = 'FAILED';
      shipments.push({ id: 's-again', driverId: DRIVER_B, status: 'IN_TRANSIT', createdAt: new Date(3000), waybillId: 'wb-1', companyId: CO });
    });

    await expect(deliverWithProof(h.svc, 'u-B')).rejects.toBeInstanceOf(ConflictException);

    expect(h.waybill.status).toBe('OUT_FOR_DELIVERY');
    expect(h.storage.delete).toHaveBeenCalledWith(h.storage.upload.mock.calls[0][0]);
  });

  it('a retry after a lost response uploads nothing, because the earlier delivery is the record', async () => {
    const h = makeService('OUT_FOR_DELIVERY', [{ ...failedA }, { ...liveB }]);
    await deliverWithProof(h.svc, 'u-B');
    expect(h.storage.upload).toHaveBeenCalledTimes(1);
    await deliverWithProof(h.svc, 'u-B');
    expect(h.storage.upload).toHaveBeenCalledTimes(1);
  });

  it('a duplicate that commits while this capture is uploading is answered from the record, and this upload is removed', async () => {
    // Two requests from the same driver to the same recipient race. The first commits
    // during this request's upload. The check under the lock must see the committed
    // delivery and answer from it, not write it again and not refuse the driver.
    let landed = false;
    const h = makeService('OUT_FOR_DELIVERY', [{ ...failedA }, { ...liveB }], () => {
      if (landed) return;
      landed = true;
      h.waybill.status = 'DELIVERED';
      h.waybill.podRecipient = 'T. Mokoena';
      h.shipments[1].status = 'DELIVERED';
    });

    const result: any = await deliverWithProof(h.svc, 'u-B');

    expect(result.status).toBe('DELIVERED');
    expect(h.tx.waybill.updateMany).not.toHaveBeenCalled();
    expect(h.storage.delete).toHaveBeenCalledWith(h.storage.upload.mock.calls[0][0]);
  });

  it('a driver delivery that names no trip is refused, and writes nothing', async () => {
    const h = makeService('OUT_FOR_DELIVERY', [{ ...failedA }, { ...liveB }]);
    await expect(deliver(h.svc, 'u-B', 'DRIVER', null)).rejects.toBeInstanceOf(BadRequestException);
    expect(h.tx.waybill.updateMany).not.toHaveBeenCalled();
    expect(h.storage.upload).not.toHaveBeenCalled();
  });

  it('a proof for an earlier trip of the same driver is refused before any upload, and writes nothing', async () => {
    // The driver captured on the trip that has since been reattempted to them. Their
    // device still names the old shipment. Identity refuses it, so nothing is uploaded.
    const shipments: ShipRow[] = [
      { ...failedA },
      { ...liveB, status: 'FAILED' },
      { id: 's-again', driverId: DRIVER_B, status: 'IN_TRANSIT', createdAt: new Date(3000), waybillId: 'wb-1', companyId: CO },
    ];
    const h = makeService('OUT_FOR_DELIVERY', shipments);
    await expect(deliverWithProof(h.svc, 'u-B', 's-new')).rejects.toBeInstanceOf(ConflictException);
    expect(h.storage.upload).not.toHaveBeenCalled();
    expect(h.tx.waybill.updateMany).not.toHaveBeenCalled();
  });

  it('operations cannot replace the proof of a parcel that is already delivered', async () => {
    const h = makeService('OUT_FOR_DELIVERY', [{ ...failedA }, { ...liveB }]);
    await deliver(h.svc, 'u-B');
    await expect(deliver(h.svc, 'u-ops', 'DISPATCH')).rejects.toThrow(/already delivered/);
    expect(h.tx.waybill.updateMany).toHaveBeenCalledTimes(1);
  });

  it('REGRESSION: an earlier attempt\'s queued proof names its own trip, and is refused even though the driver now holds the parcel', async () => {
    const h = makeService('OUT_FOR_DELIVERY', [{ ...failedA }, { ...liveB }]);
    // The proof was captured on the failed attempt (s-failed), before the reattempt went out.
    const earlier = new Date(1500).toISOString();
    await expect(
      h.svc.recordDelivery('wb-1', CO, { recipient: 'T. Mokoena', signatureBase64: PNG_1PX, capturedAt: earlier, shipmentId: 's-failed' }, undefined, { userId: 'u-B', role: 'DRIVER' }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(h.storage.upload).not.toHaveBeenCalled();
    expect(h.tx.waybill.updateMany).not.toHaveBeenCalled();
    expect(h.shipments.find((s) => s.id === 's-new')!.status).toBe('IN_TRANSIT');
  });

  it('a device clock minutes behind the server does not refuse a proof for the live trip', async () => {
    // The live trip was created at 2000. The device, three minutes slow, stamps the capture
    // at 2000 - 180000 (before the trip existed on the server's clock). The trip is named
    // correctly, so the proof is accepted: the device clock is not a basis for refusal.
    const h = makeService('OUT_FOR_DELIVERY', [{ ...failedA }, { ...liveB }]);
    const skewed = new Date(2000 - 3 * 60_000).toISOString();
    await h.svc.recordDelivery('wb-1', CO, { recipient: 'T. Mokoena', capturedAt: skewed, shipmentId: LIVE_TRIP }, undefined, { userId: 'u-B', role: 'DRIVER' });
    expect(h.waybill.status).toBe('DELIVERED');
  });

  it('a commit whose outcome is unknown keeps the uploads: they may be the recorded proof', async () => {
    // The write returns, and then the commit fails. The delivery may have been recorded
    // against these objects, so deleting them would leave a delivered record with dead links.
    const h = makeService('OUT_FOR_DELIVERY', [{ ...failedA }, { ...liveB }]);
    const prisma = (h.svc as any).prisma;
    const realWithTenant = prisma.withTenant;
    prisma.withTenant = async (companyId: string, fn: any) => {
      const result = await realWithTenant(companyId, fn);
      // The write under the lock returns 'written'. Its commit is what fails here: the
      // callback has returned, so the transaction may or may not have committed.
      if (result?.kind === 'written') throw new Error('connection lost during COMMIT');
      return result;
    };

    await expect(deliverWithProof(h.svc, 'u-B')).rejects.toThrow('connection lost during COMMIT');
    expect(h.storage.upload).toHaveBeenCalledTimes(1);
    expect(h.storage.delete).not.toHaveBeenCalled();
  });

  it('a driver must say when the proof was captured', async () => {
    const h = makeService('OUT_FOR_DELIVERY', [{ ...failedA }, { ...liveB }]);
    await expect(
      h.svc.recordDelivery('wb-1', CO, { recipient: 'T. Mokoena', shipmentId: LIVE_TRIP }, undefined, { userId: 'u-B', role: 'DRIVER' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(h.tx.waybill.updateMany).not.toHaveBeenCalled();
  });

  it('refuses a capture time in the future, which would pass the check for any proof', async () => {
    const h = makeService('OUT_FOR_DELIVERY', [{ ...failedA }, { ...liveB }]);
    const future = new Date(Date.now() + 60 * 60_000).toISOString();
    await expect(
      h.svc.recordDelivery('wb-1', CO, { recipient: 'T. Mokoena', capturedAt: future, shipmentId: LIVE_TRIP }, undefined, { userId: 'u-B', role: 'DRIVER' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('a proof captured during the current trip is accepted', async () => {
    const h = makeService('OUT_FOR_DELIVERY', [{ ...failedA }, { ...liveB }]);
    const during = new Date(2500).toISOString();
    await h.svc.recordDelivery('wb-1', CO, { recipient: 'T. Mokoena', capturedAt: during, shipmentId: LIVE_TRIP }, undefined, { userId: 'u-B', role: 'DRIVER' });
    expect(h.waybill.status).toBe('DELIVERED');
  });
});

describe('recordDelivery — an operations proof that names no trip completes only the trip it was checked against', () => {
  const failedA: ShipRow = { id: 's-failed', driverId: DRIVER_A, status: 'FAILED', createdAt: new Date(1000), waybillId: 'wb-1', companyId: CO };

  it('a parcel with no trip at the read is refused before any upload, so a trip assigned later is not completed by it', async () => {
    const h: any = makeService('FAILED_DELIVERY', [{ ...failedA }], () => {
      // Confirmation opens a new trip for the parcel while the signature is in storage.
      h.shipments.push({ id: 's-new', driverId: DRIVER_B, status: 'IN_TRANSIT', createdAt: new Date(2000), waybillId: 'wb-1', companyId: CO });
    });

    await expect(
      h.svc.recordDelivery('wb-1', CO, { recipient: 'T. Mokoena', signatureBase64: PNG_1PX }, undefined, { userId: 'u-ops', role: 'MANAGER' }),
    ).rejects.toBeInstanceOf(ConflictException);

    expect(h.waybill.status).toBe('FAILED_DELIVERY');
    expect(h.storage.upload).not.toHaveBeenCalled();
  });

  it('REGRESSION: the trip keeps its id while its driver is reassigned during an operations upload; the proof is refused', async () => {
    // assignDriver changes the driver of the LIVE trip (same shipment id) while the signature uploads.
    // An id-only comparison passes and would complete the new driver's trip with the earlier proof.
    const h: any = makeService('OUT_FOR_DELIVERY', [{ id: 's-live', driverId: DRIVER_A, status: 'IN_TRANSIT', createdAt: new Date(1000), waybillId: 'wb-1', companyId: CO }], () => {
      const live = h.shipments.find((s: any) => s.id === 's-live');
      live.driverId = DRIVER_B;
    });

    await expect(
      h.svc.recordDelivery('wb-1', CO, { recipient: 'T. Mokoena', signatureBase64: PNG_1PX }, undefined, { userId: 'u-ops', role: 'MANAGER' }),
    ).rejects.toBeInstanceOf(ConflictException);

    expect(h.waybill.status).toBe('OUT_FOR_DELIVERY');
    expect(h.shipments.find((s: any) => s.id === 's-live').status).toBe('IN_TRANSIT');
    expect(h.storage.delete).toHaveBeenCalledWith(h.storage.upload.mock.calls[0][0]);
  });
});

describe('recordDelivery — the write lands only on a parcel a driver holds, and on the trip named', () => {
  const failedA: ShipRow = { id: 's-failed', driverId: DRIVER_A, status: 'FAILED', createdAt: new Date(1000), waybillId: 'wb-1', companyId: CO };
  const liveB: ShipRow = { id: 's-new', driverId: DRIVER_B, status: 'IN_TRANSIT', createdAt: new Date(2000), waybillId: 'wb-1', companyId: CO };

  it('a parcel returned while its proof was uploading is not completed, and the upload is removed', async () => {
    const h: any = makeService('OUT_FOR_DELIVERY', [{ ...liveB }], () => {
      // The batch scan returns the parcel between the custody check and the locked write.
      h.waybill.status = 'RETURNED';
    });

    await expect(deliverWithProof(h.svc, 'u-B')).rejects.toBeInstanceOf(ConflictException);

    expect(h.waybill.status).toBe('RETURNED');
    expect(h.tx.waybill.updateMany).not.toHaveBeenCalled();
    expect(h.shipments[0].status).toBe('IN_TRANSIT');
    expect(h.storage.delete).toHaveBeenCalledWith(h.storage.upload.mock.calls[0][0]);
  });

  it('an operations caller naming a trip that is no longer LIVE is refused, and writes nothing', async () => {
    const h = makeService('OUT_FOR_DELIVERY', [{ ...failedA }, { ...liveB }]);

    await expect(deliver(h.svc, 'u-ops', 'MANAGER', 's-failed')).rejects.toBeInstanceOf(ConflictException);

    expect(h.tx.waybill.updateMany).not.toHaveBeenCalled();
    expect(h.shipments[1].status).toBe('IN_TRANSIT');
  });

  it('an operations caller naming the LIVE trip delivers it', async () => {
    const h = makeService('OUT_FOR_DELIVERY', [{ ...failedA }, { ...liveB }]);

    await deliver(h.svc, 'u-ops', 'MANAGER', 's-new');

    expect(h.waybill.status).toBe('DELIVERED');
  });

  it('a proof whose upload fails is removed, not left in storage without a record', async () => {
    const h = makeService('OUT_FOR_DELIVERY', [{ ...liveB }]);
    h.storage.upload.mockRejectedValueOnce(new Error('storage unavailable'));

    await expect(deliverWithProof(h.svc, 'u-B')).rejects.toThrow('storage unavailable');

    expect(h.storage.delete).toHaveBeenCalledWith(expect.stringMatching(/^pod\/signatures\//));
    expect(h.waybill.status).toBe('OUT_FOR_DELIVERY');
  });
});
