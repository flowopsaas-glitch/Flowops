import { ServiceUnavailableException } from '@nestjs/common';
import { WaybillsService } from './waybills.service';

/**
 * Proof of delivery must not be recorded without a servable proof.
 *
 * THE DEFECT
 * ----------
 * `recordDelivery` uploaded the signature and photo, then stored
 * `storage.publicFileUrl(key)` in `Waybill.podSignatureUrl` / `podImageUrl`. When
 * `CLOUDFLARE_R2_PUBLIC_URL` was unset — the shipped default in every production
 * template and in `docker-compose.yml`'s `${CLOUDFLARE_R2_PUBLIC_URL:-}` — that
 * returned the bare object key, so the row held:
 *
 *     pod/signatures/cmp_123/wb_456.png
 *
 * The delivery committed, the driver's app showed success, and the customer's
 * proof of delivery was a link to nowhere. Proof of delivery is what a dispute
 * is settled with, so the failure surfaces at the worst possible moment: weeks
 * later, with a claim already open.
 *
 * TWO PROPERTIES ARE PINNED HERE
 * ------------------------------
 * 1. With no public base, a POD capture carrying a signature or a photo is
 *    REFUSED with a 503 that says no delivery was recorded.
 * 2. The refusal happens BEFORE any upload. A 500 after the object is in the
 *    bucket leaves an orphan and tells the driver nothing; refusing first means
 *    the request is cleanly rejected and the waybill stays in its previous
 *    status, so the driver can retry once the operator fixes the deployment.
 *
 * Also pinned: a delivery with NO proof artefacts still succeeds. A recipient
 * name is a legitimate delivery record, and blocking that would take the whole
 * delivery flow down on a storage misconfiguration.
 */

const CO = 'co-1';

/** A real 1x1 PNG — the upload validator sniffs magic bytes, not the extension. */
const PNG_1PX =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const WAYBILL = {
  id: 'wb-1',
  companyId: CO,
  status: 'OUT_FOR_DELIVERY',
  trackingNumber: 'FO-001',
  recipientName: null as string | null,
  podSignatureUrl: null as string | null,
  podImageUrl: null as string | null,
};

function makeHarness(opts: { hasPublicBase: boolean }) {
  const events: string[] = [];
  const waybill = { ...WAYBILL };

  const prisma: any = {
    // The waybill row lock taken by every delivery write (SELECT ... FOR UPDATE).
    $queryRaw: jest.fn(async () => [{ id: waybill.id }]),
    waybill: {
      findFirst: jest.fn(async ({ where }: any) => {
        events.push('waybill.findFirst');
        return waybill.id === where.id && waybill.companyId === where.companyId ? { ...waybill } : null;
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        events.push('waybill.updateMany');
        if (waybill.id !== where.id || waybill.companyId !== where.companyId) return { count: 0 };
        Object.assign(waybill, data);
        return { count: 1 };
      }),
      update: jest.fn(async ({ data }: any) => {
        events.push('waybill.update');
        Object.assign(waybill, data);
        return { ...waybill };
      }),
      findUnique: jest.fn(async () => ({ ...waybill })),
    },
    shipment: {
      findFirst: jest.fn(async () => null),
      // A LIVE trip: an operations delivery is recorded against one (the proof is for a trip).
      findMany: jest.fn(async () => [
        { id: 's-live', waybillId: waybill.id, companyId: CO, driverId: null, status: 'IN_TRANSIT', createdAt: new Date(1000) },
      ]),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
    $transaction: jest.fn(async (fn: any) => fn(prisma)),
    withTenant: jest.fn((_companyId: string, fn: any) => fn(prisma)),
    // Required by scripts/prisma-double-parity.test.mjs: a double that defines
    // `withTenant` must also define `scoped`, reusing the caller's tx when one is
    // given. Without it, a service that adopts `scoped` throws "scoped is not a
    // function" from inside this fake — and where that call sits in a try/catch
    // the failure is silent and reads as a phantom domain bug.
    scoped: jest.fn((_companyId: string, tx: any, fn: (db: any) => unknown) => fn(tx ?? prisma)),
  };

  const storage: any = {
    hasPublicBase: jest.fn(() => opts.hasPublicBase),
    upload: jest.fn(async (key: string) => {
      events.push(`storage.upload:${key}`);
      return key;
    }),
    publicFileUrl: jest.fn((key: string) => {
      if (!opts.hasPublicBase) throw new Error('should never be reached');
      return `https://assets.example.com/${key}`;
    }),
    publicFileUrlOrNull: jest.fn((key: string) =>
      opts.hasPublicBase ? `https://assets.example.com/${key}` : null,
    ),
    delete: jest.fn(async () => undefined),
  };

  const notifications: any = {
    notifyDelivered: jest.fn(),
    notifyPodCaptured: jest.fn(),
    notifyWaybillStatus: jest.fn(async () => undefined),
  };

  const svc = new WaybillsService(
    prisma,
    storage,
    notifications,
    { pushStatusToShopify: jest.fn(async () => undefined) } as any, // ecommerce
    {} as any, // billing
    {
      emitInboxItemStatus: jest.fn(),
      emitWaybillInboxChanged: jest.fn(),
      emitWaybillUpdated: jest.fn(),
    } as any, // gateway
    { assertDispatchable: jest.fn(async () => ({ compliant: true, blockers: [] })) } as any,
    { record: jest.fn() } as any,
  );
  // The delivery path fans out to the ecommerce bridge and the websocket
  // gateway. Both are stubbed, not asserted: this spec is about whether a proof
  // was servable, and a failure there would show up as an unrelated TypeError.

  return { svc, storage, prisma, waybill, events };
}

describe('recordDelivery — proof of delivery requires a servable proof', () => {
  it('refuses a signature capture when no public base is configured', async () => {
    const h = makeHarness({ hasPublicBase: false });

    await expect(
      h.svc.recordDelivery('wb-1', CO, { recipient: 'T. Mokoena', signatureBase64: PNG_1PX }),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('refuses a photo capture when no public base is configured', async () => {
    const h = makeHarness({ hasPublicBase: false });
    // A REAL 1x1 PNG: `FileUploadValidator.validate` sniffs magic bytes, so a
    // stub buffer is rejected as a bad image before the storage guard is ever
    // reached — and the test would then pass for the wrong reason.
    const file = {
      buffer: Buffer.from(PNG_1PX.split(',')[1], 'base64'),
      mimetype: 'image/png',
      originalname: 'pod.png',
      size: 70,
    } as any;

    await expect(
      h.svc.recordDelivery('wb-1', CO, { recipient: 'T. Mokoena' }, file),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('refuses BEFORE uploading anything, so no object is orphaned', async () => {
    // This is the ordering assertion. A version that uploads first and throws on
    // the URL would satisfy "it fails" while leaving a signature in the bucket
    // and a driver staring at a spinner.
    const h = makeHarness({ hasPublicBase: false });

    await expect(
      h.svc.recordDelivery('wb-1', CO, { recipient: 'T. Mokoena', signatureBase64: PNG_1PX }),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);

    expect(h.storage.upload).not.toHaveBeenCalled();
  });

  it('does not record the delivery when it refuses, so the driver can retry', async () => {
    // The waybill must stay OUT_FOR_DELIVERY. If the refusal happened after the
    // status write, the load would be marked delivered with no proof and the
    // retry would be rejected as a duplicate.
    const h = makeHarness({ hasPublicBase: false });

    await expect(
      h.svc.recordDelivery('wb-1', CO, { recipient: 'T. Mokoena', signatureBase64: PNG_1PX }),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);

    expect(h.waybill.status).toBe('OUT_FOR_DELIVERY');
    expect(h.waybill.recipientName).toBeNull();
  });

  it('says no delivery was recorded, so the driver is not left guessing', async () => {
    const h = makeHarness({ hasPublicBase: false });

    await expect(
      h.svc.recordDelivery('wb-1', CO, { recipient: 'T. Mokoena', signatureBase64: PNG_1PX }),
    ).rejects.toThrow(/no delivery was recorded/i);
  });

  it('still records a delivery that carries no proof artefacts', async () => {
    // A recipient name alone is a legitimate record. Refusing it would take the
    // entire delivery flow down because storage is misconfigured, which is a far
    // bigger outage than a missing signature.
    const h = makeHarness({ hasPublicBase: false });

    await expect(
      h.svc.recordDelivery('wb-1', CO, { recipient: 'T. Mokoena' }),
    ).resolves.toBeDefined();

    expect(h.waybill.status).toBe('DELIVERED');
  });

  it('refuses an inbox upload before uploading, so no scan is orphaned', async () => {
    // Same class as the POD path, and the one this fix initially missed: the
    // original code uploaded first and called `publicFileUrl` afterwards, so
    // adding the throw without moving the guard turned a stored-key bug into an
    // orphaned-object bug.
    const h = makeHarness({ hasPublicBase: false });
    // `FileUploadValidator` compares buffer length against `file.size` and
    // sniffs the `%PDF-` magic, so both have to be real.
    const buffer = Buffer.from('%PDF-1.4\n%fake body\n');
    const file = {
      buffer,
      mimetype: 'application/pdf',
      originalname: 'scan.pdf',
      size: buffer.length,
    } as any;

    await expect(h.svc.uploadInbox(CO, file)).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(h.storage.upload).not.toHaveBeenCalled();
  });

  it('uploads and stores an absolute URL when storage IS configured', async () => {
    // Proves the guard above is not simply refusing everything.
    const h = makeHarness({ hasPublicBase: true });

    await h.svc.recordDelivery('wb-1', CO, { recipient: 'T. Mokoena', signatureBase64: PNG_1PX });

    expect(h.storage.upload).toHaveBeenCalled();
    expect(h.waybill.podSignatureUrl).toMatch(/^https:\/\//);
  });
});
