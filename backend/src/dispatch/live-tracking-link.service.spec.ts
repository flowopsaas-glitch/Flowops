import { readFileSync } from 'fs';
import { join } from 'path';
import { LiveTrackingLinkService } from './live-tracking-link.service';

/**
 * Column names read out of the real schema, so this list cannot drift from the
 * database.
 *
 * The defect this file exists to catch: `generateLink` wrote
 * `liveTrackingToken` to the Waybill, and that column had never existed — not
 * in schema.prisma, not in any migration. An `as any` on the data object is
 * what hid it. A double that accepted any key would have passed against the
 * bug, so this one rejects unknown columns the way Prisma does.
 */
const SCHEMA = readFileSync(join(__dirname, '../../prisma/schema.prisma'), 'utf8');

function columnsOf(model: string): Set<string> {
  const start = SCHEMA.search(new RegExp(`^model\\s+${model}\\s+\\{`, 'm'));
  if (start === -1) throw new Error(`model ${model} not found in schema.prisma`);
  const body = SCHEMA.slice(start, SCHEMA.indexOf('\n}', start));
  const names = new Set<string>();
  for (const line of body.split('\n')) {
    const m = line.match(/^\s{2}([a-zA-Z]\w*)\s+[A-Z]/);
    if (m) names.add(m[1]);
  }
  return names;
}

const WAYBILL_COLUMNS = columnsOf('Waybill');

function makeHarness(waybill: any = {}) {
  const row = {
    id: 'wb-1',
    companyId: 'cmp-a',
    trackingNumber: 'TRK-1',
    recipientName: 'Recipient One',
    recipientPhone: '0820000001',
    status: 'PENDING',
    liveTrackingToken: null as string | null,
    shipments: [] as any[],
    createdAt: new Date('2026-11-01T09:00:00Z'),
    updatedAt: new Date('2026-11-01T10:00:00Z'),
    ...waybill,
  };

  const prisma = {
    company: {
      findUnique: jest.fn(async ({ where }: any) =>
        where.id === row.companyId
          ? { id: row.companyId, name: 'Test Co', logoUrl: null, primaryColor: '#000000', phone: null }
          : null,
      ),
    },
    waybill: {
      findFirst: jest.fn(async ({ where }: any) => {
        for (const [key, value] of Object.entries(where ?? {})) {
          if (!WAYBILL_COLUMNS.has(key)) {
            throw new Error(`Unknown argument '${key}'. Available options are marked with ?.`);
          }
          if ((row as any)[key] !== value) return null;
        }
        return row;
      }),
      update: jest.fn(async ({ where, data }: any) => {
        if (where.id !== row.id) throw new Error('record not found');
        for (const key of Object.keys(data)) {
          if (!WAYBILL_COLUMNS.has(key)) {
            throw new Error(`Unknown argument '${key}'. Available options are marked with ?.`);
          }
        }
        Object.assign(row, data);
        return row;
      }),
    },
      withTenant: jest.fn(async (companyId: string, fn: (db: unknown) => Promise<unknown>) => {
      if (typeof companyId !== 'string' || companyId.trim() === '') {
        throw new Error('withTenant requires a non-empty companyId');
      }
      return fn(prisma);
    }),
    scoped: jest.fn(async (companyId: string, db: unknown, fn: (d: unknown) => Promise<unknown>) =>
      db ? fn(db) : prisma.withTenant(companyId, fn),
    ),
  };

  // Reached only on the EN_ROUTE path: the ETA's "stops ahead" count.
  prisma.shipment = { count: jest.fn(async () => 2) };

  const service = new LiveTrackingLinkService(
    prisma as any,
    { get: (_k: string, d?: any) => d ?? 'https://app.flowop.work' } as any,
  );

  return { service, prisma, row };
}

describe('LiveTrackingLinkService', () => {
  it('reads the Waybill model out of schema.prisma', () => {
    // Guard the guard: if the token column ever disappears again, this fails
    // loudly instead of the two tests below quietly proving nothing.
    expect(WAYBILL_COLUMNS.has('liveTrackingToken')).toBe(true);
    expect(WAYBILL_COLUMNS.has('trackingNumber')).toBe(true);
  });

  it('persists the token it hands out', async () => {
    const { service, row } = makeHarness();

    const result = await service.generateLink('cmp-a', 'wb-1', {});

    // Before the fix this threw `Unknown argument 'liveTrackingToken'` — the
    // column did not exist — so no link could ever be generated.
    expect(result.token).toMatch(/^flw_/);
    expect(row.liveTrackingToken).toBe(result.token);
    expect(result.url).toContain(result.token);
  });

  it('resolves a token back to the waybill it was minted for', async () => {
    const { service } = makeHarness();

    const { token } = await service.generateLink('cmp-a', 'wb-1', {});
    const data = await service.getTrackingData(token);

    // The public page is @Public() — this is the round trip a customer's tap
    // makes. It could never complete while the column was missing.
    expect(data).not.toBeNull();
    expect(data?.trackingNumber).toBe('TRK-1');
  });

  it('returns nothing for a token that was never issued', async () => {
    const { service } = makeHarness();
    await expect(service.getTrackingData('flw_notarealtoken')).resolves.toBeNull();
  });

  it('refuses to mint a link for another tenant’s waybill', async () => {
    const { service } = makeHarness();
    await expect(service.generateLink('cmp-b', 'wb-1', {})).rejects.toThrow();
  });

  it('mints and writes the token in one tenant context', async () => {
    const { service, prisma } = makeHarness();

    await service.generateLink('cmp-a', 'wb-1', {});

    // The waybill lookup authorises the write that stores the token, so the
    // two are one unit rather than a read on one connection and a write on
    // another.
    expect(prisma.withTenant).toHaveBeenCalledTimes(1);
    expect(prisma.withTenant).toHaveBeenCalledWith('cmp-a', expect.any(Function));
  });

  it('counts stops ahead only inside the waybill’s own company', async () => {
    const { service, prisma } = makeHarness({
      status: 'OUT_FOR_DELIVERY',
      recipientLat: -26.2049,
      recipientLng: 28.0400,
      shipments: [{
        status: 'IN_TRANSIT',
        driverId: 'drv-1',
        driver: {
          name: 'Sipho', phone: '082', vehicleType: 'VAN',
          lastLat: -26.1900, lastLng: 28.0300, updatedAt: new Date('2026-11-01T10:00:00Z'),
        },
      }],
    });

    const { token } = await service.generateLink('cmp-a', 'wb-1', {});
    const data = await service.getTrackingData(token);

    // The public page has no session, so the only tenant there is is the one
    // the token resolved to. Before this was scoped the count ranged over
    // every company's shipments for that driver id.
    expect(data?.status).toBe('EN_ROUTE');
    expect(data?.eta).toBeDefined();
    expect(prisma.shipment.count).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ companyId: 'cmp-a' }) }),
    );
    expect(prisma.withTenant).toHaveBeenCalledWith('cmp-a', expect.any(Function));
  });
});
