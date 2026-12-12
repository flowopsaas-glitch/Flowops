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

/**
 * Honour `select` the way Prisma does.
 *
 * A double that always returns the whole row cannot tell a missing `select`
 * field from a present one, so `resolveToken` could hand out columns the
 * caller never asked for — including the token itself, which is the one value
 * in this table that must not travel further than it has to.
 */
function pickRow(row: any, select: Record<string, unknown> | undefined): any {
  if (!select) return row;
  const out: any = {};
  for (const key of Object.keys(select)) {
    if (!WAYBILL_COLUMNS.has(key)) {
      throw new Error(`Unknown field '${key}' for select statement on model Waybill.`);
    }
    out[key] = (row as any)[key];
  }
  return out;
}

function makeHarness(waybill: any = {}) {
  const row = {
    id: 'wb-1',
    companyId: 'cmp-a',
    trackingNumber: 'TRK-1',
    recipientName: 'Recipient One',
    recipientPhone: '0820000001',
    status: 'PENDING',
    liveTrackingToken: null as string | null,
    returnToken: null as string | null,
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
      findFirst: jest.fn(async function (this: unknown, ...arguments_: any[]) {
        const { where } = arguments_[0] ?? {};
        for (const [key, value] of Object.entries(where ?? {})) {
          if (!WAYBILL_COLUMNS.has(key)) {
            throw new Error(`Unknown argument '${key}'. Available options are marked with ?.`);
          }
          // Prisma drops `undefined` from a where clause entirely; a real
          // database would then match ANY row. Refuse it here so a caller
          // that tries to look a row up with no key gets an answer that
          // cannot be mistaken for "found".
          if (value === undefined) {
            throw new Error(`Argument '${key}' must not be undefined`);
          }
          if ((row as any)[key] !== value) return null;
        }
        return pickRow(row, (arguments_ as any)?.[0]?.select);
      }),
      // The compare-and-swap behind `ensureToken`. `liveTrackingToken: null`
      // is a real predicate here, not the "no filter" an undefined field
      // would mean — without that distinction the concurrency test below
      // cannot tell a safe mint from a stomping one.
      updateMany: jest.fn(async ({ where, data }: any) => {
        for (const [key, value] of Object.entries(where ?? {})) {
          if (!WAYBILL_COLUMNS.has(key)) {
            throw new Error(`Unknown argument '${key}'. Available options are marked with ?.`);
          }
          if (key === 'liveTrackingToken' && value === null) {
            if (row.liveTrackingToken != null) return { count: 0 };
            continue;
          }
          if ((row as any)[key] !== value) return { count: 0 };
        }
        for (const key of Object.keys(data)) {
          if (!WAYBILL_COLUMNS.has(key)) {
            throw new Error(`Unknown argument '${key}'. Available options are marked with ?.`);
          }
        }
        Object.assign(row, data);
        return { count: 1 };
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
  it('mints a RETURN token that is separate from the tracking token', async () => {
    const { service, row } = makeHarness({ liveTrackingToken: 'flw-trackingaaaaaaaa' });
    const rt = await service.ensureReturnToken('cmp-a', 'wb-1');

    // 256 bits, base64url: 43 characters after the prefix.
    expect(rt).toMatch(/^flw_[A-Za-z0-9_-]{43}$/);
    expect(row.returnToken).toBe(rt);
    // Issuing a return link must not touch the tracking token a customer already holds.
    expect(row.liveTrackingToken).toBe('flw-trackingaaaaaaaa');
    expect(rt).not.toBe('flw-trackingaaaaaaaa');
  });

  it('rotates the return token: the old one stops resolving, the tracking token is untouched', async () => {
    const { service, row } = makeHarness({ liveTrackingToken: 'flw-trackingaaaaaaaa', returnToken: 'flw_OLDOLDOLDOLDOLDOLDOLDOLDOLDOLDOLDOLDOLDOLDOLD' });
    await expect(service.resolveReturnToken('flw_OLDOLDOLDOLDOLDOLDOLDOLDOLDOLDOLDOLDOLDOLDOLD')).resolves.toMatchObject({ id: 'wb-1' });

    await expect(service.rotateReturnToken('cmp-a', 'wb-1')).resolves.toBe('rotated');

    expect(row.returnToken).not.toBe('flw_OLDOLDOLDOLDOLDOLDOLDOLDOLDOLDOLDOLDOLDOLDOLD');
    expect(row.returnToken).toMatch(/^flw_[A-Za-z0-9_-]{43}$/);
    await expect(service.resolveReturnToken('flw_OLDOLDOLDOLDOLDOLDOLDOLDOLDOLDOLDOLDOLDOLDOLD')).resolves.toBeNull();
    expect(row.liveTrackingToken).toBe('flw-trackingaaaaaaaa');
  });

  it('loses cleanly to a concurrent rotation: the swap matches nothing and the result is raced', async () => {
    const { service, row, prisma } = makeHarness({ returnToken: 'flw_RACERACERACERACERACERACERACERACERACERACERAC' });
    // Another request rotated the token between this read and this write.
    prisma.waybill.updateMany.mockImplementationOnce(async () => ({ count: 0 }));

    await expect(service.rotateReturnToken('cmp-a', 'wb-1')).resolves.toBe('raced');
    expect(row.returnToken).toBe('flw_RACERACERACERACERACERACERACERACERACERACERAC');
  });

  it('reports none-issued, not-found and another tenant without changing anything', async () => {
    const none = makeHarness({ returnToken: null });
    await expect(none.service.rotateReturnToken('cmp-a', 'wb-1')).resolves.toBe('none-issued');
    expect(none.row.returnToken).toBeNull();

    const other = makeHarness({ returnToken: 'flw_KEEPKEEPKEEPKEEPKEEPKEEPKEEPKEEPKEEPKEEPKEE' });
    await expect(other.service.rotateReturnToken('cmp-other', 'wb-1')).resolves.toBe('not-found');
    expect(other.row.returnToken).toBe('flw_KEEPKEEPKEEPKEEPKEEPKEEPKEEPKEEPKEEPKEEPKEE');
  });

  it('never resolves a tracking token as a return token', async () => {
    const { service } = makeHarness({ liveTrackingToken: 'flw-trackingaaaaaaaa', returnToken: null });
    await expect(service.resolveReturnToken('flw-trackingaaaaaaaa')).resolves.toBeNull();
  });

  it('resolves a return token to its own waybill', async () => {
    const { service } = makeHarness({ returnToken: 'flw_0123456789abcdef' });
    await expect(service.resolveReturnToken('flw_0123456789abcdef')).resolves.toMatchObject({
      id: 'wb-1', companyId: 'cmp-a',
    });
  });

  it('keeps one return token across repeated staff issues (idempotent reprint)', async () => {
    const { service, row } = makeHarness();
    const a = await service.returnLinkFor('cmp-a', 'wb-1');
    const b = await service.returnLinkFor('cmp-a', 'wb-1');

    expect(a?.url).toMatch(/\/returns\/flw_[A-Za-z0-9_-]{43}$/);
    expect(b?.url).toBe(a?.url);
    expect(row.returnToken).toBe(a?.url?.split('/').pop());
  });

  it('issues no return link for a waybill in another tenant', async () => {
    const { service, row } = makeHarness();
    await expect(service.returnLinkFor('cmp-other', 'wb-1')).resolves.toBeNull();
    expect(row.returnToken).toBeNull();
  });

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
  it('mints a token for a waybill that has none', async () => {
    const { service, row } = makeHarness();

    const token = await service.ensureToken('cmp-a', 'wb-1');

    expect(token).toMatch(/^flw_[0-9a-f]{16}$/);
    expect(row.liveTrackingToken).toBe(token);
  });

  it('never re-mints a token that already exists', async () => {
    // The rotation trap. `liveTrackingToken` is one column serving two
    // artefacts — the live-tracking link and the return label — so rotating
    // it to reprint a return label would break the tracking URL already sent
    // to that customer. `generateLink` rotates deliberately; this must not.
    const { service } = makeHarness();

    const first = await service.ensureToken('cmp-a', 'wb-1');
    const second = await service.ensureToken('cmp-a', 'wb-1');

    expect(second).toBe(first);
  });

  it('agrees with generateLink about what a token looks like', async () => {
    // Two callers minting their own would drift, and the return portal
    // depends on both producing something `resolveToken` can read back.
    const { service } = makeHarness();

    const ensured = await service.ensureToken('cmp-a', 'wb-1');
    const { token } = await service.generateLink('cmp-a', 'wb-1', {});

    expect(ensured).toMatch(/^flw_[0-9a-f]{16}$/);
    expect(token).toMatch(/^flw_[0-9a-f]{16}$/);
  });

  it('converges on one token when two callers mint at once', async () => {
    // Both read "no token" and both try to write. The loser's update matches
    // no row — it is a compare-and-swap — so it re-reads and returns the
    // winner's token rather than its own. Without that, whichever QR code
    // was printed first would resolve to nothing forever.
    const { service, row, prisma } = makeHarness();

    const [a, b] = await Promise.all([
      service.ensureToken('cmp-a', 'wb-1'),
      service.ensureToken('cmp-a', 'wb-1'),
    ]);

    expect(a).toBe(b);
    expect(row.liveTrackingToken).toBe(a);
    expect(prisma.waybill.updateMany).toHaveBeenCalledTimes(2);
  });

  it('mints inside the tenant it was told, and refuses an empty one', async () => {
    const { service, prisma } = makeHarness();

    await service.ensureToken('cmp-a', 'wb-1');

    expect(prisma.withTenant).toHaveBeenCalledWith('cmp-a', expect.any(Function));
    await expect(service.ensureToken('   ', 'wb-1')).rejects.toThrow(/non-empty companyId/);
  });

  it('joins a caller transaction instead of nesting one', async () => {
    // `withTenant` opens a real interactive transaction and Prisma pins it to
    // one pooled connection, so nesting holds two connections for one request
    // and deadlocks under load. Every caller that mints is already inside a
    // transaction, so `ensureToken` must reuse it.
    const { service, prisma } = makeHarness();
    const tx = { waybill: prisma.waybill };

    await service.ensureToken('cmp-a', 'wb-1', tx as any);

    expect(prisma.withTenant).not.toHaveBeenCalled();
    expect(prisma.scoped).toHaveBeenCalledWith('cmp-a', tx, expect.any(Function));
  });

  it('returns nothing for a waybill in another tenant', async () => {
    const { service } = makeHarness();

    expect(await service.ensureToken('cmp-b', 'wb-1')).toBeNull();
  });

  it('refuses to resolve an absent token rather than matching any row', async () => {
    // Prisma reads `where: { liveTrackingToken: undefined }` as NO FILTER, so
    // a caller that forgot the token would be handed an arbitrary waybill —
    // permission over a parcel they never named. `resolveToken` is the gate
    // on a public write, so it has to fail closed.
    const { service, prisma } = makeHarness();

    for (const token of [undefined as any, null as any, '', '   ']) {
      expect(await service.resolveToken(token)).toBeNull();
    }
    expect(prisma.waybill.findFirst).not.toHaveBeenCalled();
  });

  it('resolves a token to the row that owns it, and names its tenant', async () => {
    // Unscoped by construction — the token is the only way in — so what makes
    // it safe is that it is looked up globally and is unique. It returns the
    // tenant as an ANSWER, which is what lets the caller open a context.
    const { service } = makeHarness();
    const token = await service.ensureToken('cmp-a', 'wb-1');

    const resolved = await service.resolveToken(token!);

    expect(resolved).toEqual({
      id: 'wb-1',
      companyId: 'cmp-a',
      trackingNumber: 'TRK-1',
      status: 'PENDING',
      recipientName: 'Recipient One',
    });
  });
});
