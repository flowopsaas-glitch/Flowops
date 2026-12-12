import 'reflect-metadata';
import { NotFoundException } from '@nestjs/common';
import { ShipmentsService } from '../../shipments/shipments.service';
import { ManifestsService } from '../../manifests/manifests.service';

/**
 * A waybill reached through a relation (shipment → waybill, manifest → waybill link → waybill)
 * is a full row, so `include:` hands its capability tokens out with it. These tests call the
 * real service methods and check the nested waybill that the route would serialise.
 */
const TOKENS = {
  ratingToken: 'FO26000001-3f1c9a2e-0d3b-4c11-9d0f-8a2b6c4d5e6f',
  liveTrackingToken: 'live-7c1e0b9a-4f2d-4e8b-9a61-2d5f3b7e8c90',
  returnToken: 'ret-a9d2f4e6-1b3c-4d5e-8f70-6a7b8c9d0e1f',
};
const waybill = (over: Record<string, unknown> = {}) => ({
  id: 'wb-1',
  companyId: 'co-1',
  trackingNumber: 'FO26000001',
  status: 'IN_TRANSIT',
  ...TOKENS,
  ...over,
});

const expectNoTokens = (row: Record<string, unknown>) => {
  expect(row).not.toHaveProperty('ratingToken');
  expect(row).not.toHaveProperty('liveTrackingToken');
  expect(row).not.toHaveProperty('returnToken');
};

describe('nested waybill rows do not carry capability tokens', () => {
  it('GET /shipments/:id: the shipment waybill is redacted and its other columns kept', async () => {
    const tx = {
      shipment: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'sh-1',
          status: 'IN_TRANSIT',
          waybill: waybill(),
          driver: null,
        }),
      },
    };
    const prisma = { withTenant: jest.fn(async (_c: string, fn: any) => fn(tx)) } as any;
    const svc = Object.create(ShipmentsService.prototype) as ShipmentsService;
    Object.assign(svc as any, { prisma });

    const out: any = await svc.findOne('sh-1', 'co-1');

    expect(out.id).toBe('sh-1');
    expect(out.waybill.trackingNumber).toBe('FO26000001');
    expectNoTokens(out.waybill);
  });

  it('GET /shipments/:id: a missing shipment still 404s', async () => {
    const tx = { shipment: { findFirst: jest.fn().mockResolvedValue(null) } };
    const prisma = { withTenant: jest.fn(async (_c: string, fn: any) => fn(tx)) } as any;
    const svc = Object.create(ShipmentsService.prototype) as ShipmentsService;
    Object.assign(svc as any, { prisma });

    await expect(svc.findOne('sh-x', 'co-1')).rejects.toThrow(NotFoundException);
  });

  const manifestRow = () => ({
    id: 'man-1',
    code: 'MAN-00001',
    waybills: [{ id: 'link-1', sortOrder: 0, waybill: waybill() }],
    driver: null,
    branch: null,
  });
  const manifestService = (tx: any) => {
    const prisma = {
      scoped: jest.fn(async (_c: string, _db: unknown, fn: any) => fn(tx)),
      withTenant: jest.fn(async (_c: string, fn: any) => fn(tx)),
    } as any;
    const svc = Object.create(ManifestsService.prototype) as ManifestsService;
    Object.assign(svc as any, { prisma });
    return svc;
  };

  it('GET /manifests/:id: each nested waybill is redacted, the link is kept', async () => {
    const tx = { manifest: { findFirst: jest.fn().mockResolvedValue(manifestRow()) } };
    const out: any = await manifestService(tx).findOne('man-1', 'co-1');

    expect(out.code).toBe('MAN-00001');
    expect(out.waybills).toHaveLength(1);
    expect(out.waybills[0].id).toBe('link-1');
    expect(out.waybills[0].waybill.trackingNumber).toBe('FO26000001');
    expectNoTokens(out.waybills[0].waybill);
  });

  it('POST /manifests: the created manifest returns no capability tokens in its waybills', async () => {
    const tx: any = {
      $executeRaw: jest.fn().mockResolvedValue(0),
      manifest: {
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn().mockResolvedValue(manifestRow()),
      },
    };
    const svc = manifestService(tx);
    // assertLoadable reads waybills; stub it out, the redaction is what is under test.
    (svc as any).assertLoadable = jest.fn().mockResolvedValue(undefined);

    const out: any = await svc.create('co-1', { waybillIds: ['wb-1'] });

    expect(tx.manifest.create).toHaveBeenCalled();
    expect(out.waybills[0].waybill.trackingNumber).toBe('FO26000001');
    expectNoTokens(out.waybills[0].waybill);
  });
});
