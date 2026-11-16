import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { ManifestsService } from './manifests.service';

/**
 * MANIFESTS — linehaul loads.
 *
 * A manifest says "these waybills left on this truck". Two things go wrong in
 * create(): the code is allocated by counting, and the loadability check reads
 * the waybills before the insert rather than during it.
 */

const COMPANY = 'co-1';
const OTHER = 'co-2';

function makePrisma(opts: { waybills?: any[] } = {}) {
  const manifests: any[] = [];
  let seq = 0;
  const tenants: string[] = [];
  const ops: string[] = [];
  const lockChains = new Map<string, Promise<void>>();
  const released: Array<() => void> = [];
  let manifestCountCalls = 0;

  const waybills: any[] = (opts.waybills ?? []).map((w) => ({ ...w }));

  const manifestModel = {
    count: jest.fn(async () => {
      manifestCountCalls += 1;
      ops.push('count');
      return manifests.length;
    }),
    create: jest.fn(async ({ data }: any) => {
      ops.push('create');
      const row = { id: `man-${++seq}`, ...data };
      manifests.push(row);
      return { ...row, waybills: [] };
    }),
    findFirst: jest.fn(async ({ where }: any) => {
      ops.push('findFirst');
      return (
        manifests.find(
          (m) =>
            m.id === where.id &&
            (where.companyId === undefined || m.companyId === where.companyId),
        ) ?? null
      );
    }),
    findMany: jest.fn(async ({ where }: any = {}) => {
      ops.push('findMany');
      return manifests
        .filter((m) => where?.companyId === undefined || m.companyId === where.companyId)
        .filter((m) => where?.dispatched === undefined || Boolean(m.dispatched) === Boolean(where.dispatched))
        .map((m) => ({ ...m }));
    }),
    updateMany: jest.fn(async ({ where, data }: any) => {
      ops.push('updateMany');
      let n = 0;
      for (const m of manifests) {
        if (m.id === where.id && m.companyId === where.companyId) {
          Object.assign(m, data);
          n += 1;
        }
      }
      return { count: n };
    }),
  };

  const waybillModel = {
    findMany: jest.fn(async ({ where }: any) => {
      ops.push('waybill.findMany');
      return waybills.filter(
        (w) => where.id.in.includes(w.id) && (where.companyId ? w.companyId === where.companyId : true),
      );
    }),
    updateMany: jest.fn(async ({ where, data }: any) => {
      ops.push('waybill.updateMany');
      let n = 0;
      for (const w of waybills) {
        if (where.id.in.includes(w.id) && w.companyId === where.companyId) {
          Object.assign(w, data);
          n += 1;
        }
      }
      return { count: n };
    }),
  };

  const tx: any = {
    manifest: manifestModel,
    waybill: waybillModel,
    $executeRaw: jest.fn(async (strings: any, ...values: any[]) => {
      const sql = String(strings?.sql ?? strings?.raw?.[0] ?? strings ?? '');
      if (!/pg_advisory_xact_lock/.test(sql)) return [];
      const key = String(values[0] ?? 'default');
      const prev = lockChains.get(key) ?? Promise.resolve();
      let release!: () => void;
      const held = new Promise<void>((r) => {
        release = r;
      });
      lockChains.set(key, prev.then(() => held));
      await prev;
      released.push(release);
      return [];
    }),
  };

  const prisma: any = {
    manifest: manifestModel,
    waybill: waybillModel,
    withTenant: jest.fn(async (companyId: string, fn: any) => {
      tenants.push(companyId);
      try {
        return await fn(tx);
      } finally {
        released.splice(0).forEach((r) => r());
      }
    }),
    /**
     * Mirrors the real `scoped`: hand a transaction in and the query joins it;
     * omit it and one is opened.
     *
     * Note it records a tenant ONLY in the second case. `tenants` therefore
     * counts transactions *opened*, which is what makes the nesting
     * assertions below mean anything — a helper that opened a second
     * transaction inside a caller's would show up as an extra entry.
     */
    scoped: jest.fn(async (companyId: string, txArg: any, fn: any) => {
      if (txArg) return fn(txArg);
      tenants.push(companyId);
      try {
        return await fn(tx);
      } finally {
        released.splice(0).forEach((r) => r());
      }
    }),
    __manifests: manifests,
    __waybills: waybills,
    __tenants: tenants,
    __ops: ops,
    __countCalls: () => manifestCountCalls,
  };
  return prisma;
}

const build = (prisma: any) => new ManifestsService(prisma);

const readyWaybills = (ids: string[], companyId = COMPANY) =>
  ids.map((id) => ({ id, companyId, trackingNumber: `WB-${id}`, status: 'AT_ORIGIN_HUB' }));

describe('ManifestsService — create', () => {
  it('allocates distinct manifest codes', async () => {
    const prisma = makePrisma({ waybills: readyWaybills(['wb-1', 'wb-2']) });
    const a = await build(prisma).create(COMPANY, { waybillIds: ['wb-1'] });
    const b = await build(prisma).create(COMPANY, { waybillIds: ['wb-2'] });
    expect(a.code).not.toEqual(b.code);
  });

  it('never issues the same code to two manifests created together', async () => {
    // FAILED BEFORE: `count` then `count + 1`. Two creates in flight saw the same
    // count and produced two manifests both called MAN-00001. There is no unique
    // constraint to catch it, so two trucks leave with indistinguishable
    // paperwork — the code is what a depot quotes when it asks where a load is.
    const prisma = makePrisma({ waybills: readyWaybills(['wb-1', 'wb-2', 'wb-3']) });
    const svc = build(prisma);

    const [a, b] = await Promise.all([
      svc.create(COMPANY, { waybillIds: ['wb-1'] }),
      svc.create(COMPANY, { waybillIds: ['wb-2'] }),
    ]);

    expect(a.code).not.toEqual(b.code);
  });

  it('allocates the code inside the tenant transaction', async () => {
    const prisma = makePrisma({ waybills: readyWaybills(['wb-1']) });
    await build(prisma).create(COMPANY, { waybillIds: ['wb-1'] });
    expect(prisma.__tenants).toContain(COMPANY);
  });

  it('refuses to load a waybill that is not at the origin hub', async () => {
    const prisma = makePrisma({ waybills: [{ id: 'wb-1', companyId: COMPANY, trackingNumber: 'WB-1', status: 'CREATED' }] });
    await expect(build(prisma).create(COMPANY, { waybillIds: ['wb-1'] })).rejects.toThrow(BadRequestException);
  });

  it('refuses to load another tenant’s waybill', async () => {
    const prisma = makePrisma({ waybills: readyWaybills(['wb-1'], OTHER) });
    await expect(build(prisma).create(COMPANY, { waybillIds: ['wb-1'] })).rejects.toThrow(BadRequestException);
    expect(prisma.__manifests).toHaveLength(0);
  });

  it('does not create the manifest when the loadability check fails', async () => {
    const prisma = makePrisma({ waybills: [{ id: 'wb-1', companyId: COMPANY, trackingNumber: 'WB-1', status: 'DELIVERED' }] });
    await expect(build(prisma).create(COMPANY, { waybillIds: ['wb-1'] })).rejects.toThrow(BadRequestException);
    expect(prisma.__manifests).toHaveLength(0);
  });
});

describe('ManifestsService — update / receiveManifest', () => {
  it('update cannot re-home a manifest into another tenant', async () => {
    const prisma = makePrisma();
    await build(prisma).create(COMPANY, { waybillIds: [] }).catch(() => undefined);
    prisma.__manifests.push({ id: 'man-1', companyId: COMPANY, code: 'MAN-00001' });

    await build(prisma).update('man-1', COMPANY, { companyId: OTHER, destination: 'Joburg' });
    expect(prisma.__manifests.find((m) => m.id === 'man-1').companyId).toEqual(COMPANY);
  });

  it('update on another tenant’s manifest is not found', async () => {
    const prisma = makePrisma();
    prisma.__manifests.push({ id: 'man-1', companyId: OTHER, code: 'MAN-00001' });
    await expect(build(prisma).update('man-1', COMPANY, {})).rejects.toThrow(NotFoundException);
  });

  it('receiveManifest moves parcels to the destination hub, not backwards to collected', async () => {
    const prisma = makePrisma({ waybills: readyWaybills(['wb-1']) });
    prisma.__manifests.push({
      id: 'man-1',
      companyId: COMPANY,
      code: 'MAN-00001',
      waybills: [{ waybillId: 'wb-1' }],
    });

    await build(prisma).receiveManifest('man-1', COMPANY);

    expect(prisma.__waybills.find((w) => w.id === 'wb-1').status).toEqual('AT_DESTINATION_HUB');
  });

  it('receiveManifest is tenant-scoped', async () => {
    const prisma = makePrisma({ waybills: readyWaybills(['wb-1'], OTHER) });
    prisma.__manifests.push({
      id: 'man-1',
      companyId: OTHER,
      code: 'MAN-00001',
      waybills: [{ waybillId: 'wb-1' }],
    });

    await expect(build(prisma).receiveManifest('man-1', COMPANY)).rejects.toThrow(NotFoundException);
    expect(prisma.__waybills.find((w) => w.id === 'wb-1').status).toEqual('AT_ORIGIN_HUB');
  });
});

describe('ManifestsService — a code that is already taken', () => {
  // (companyId, code) became unique in migration
  // 20261113090000_unique_business_references. The advisory lock stops two
  // concurrent creates colliding, but the code is COUNT()+1 — so deleting a
  // manifest lowers the count and reissues a code that is still on a live row.
  // Before the constraint that produced two manifests sharing a printed code;
  // with the constraint it produces a P2002, which has to be translated or it
  // surfaces as a 500 that looks like an outage.

  const p2002 = () => Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });

  it('reports a reused code as a conflict, not a server error', async () => {
    const prisma = makePrisma({ waybills: readyWaybills(['wb-1']) });
    prisma.manifest.create.mockRejectedValueOnce(p2002());

    await expect(build(prisma).create(COMPANY, { waybillIds: ['wb-1'] })).rejects.toThrow(
      ConflictException,
    );
  });

  it('names the code and says nothing was created', async () => {
    const prisma = makePrisma({ waybills: readyWaybills(['wb-1']) });
    prisma.manifest.create.mockRejectedValueOnce(p2002());

    await expect(build(prisma).create(COMPANY, { waybillIds: ['wb-1'] })).rejects.toThrow(
      /MAN-00001.*no manifest was created/s,
    );
  });

  it('does not swallow any other database error', async () => {
    // Over-catching would turn a dead database into a polite 409.
    const prisma = makePrisma({ waybills: readyWaybills(['wb-1']) });
    prisma.manifest.create.mockRejectedValueOnce(new Error('connection terminated'));

    await expect(build(prisma).create(COMPANY, { waybillIds: ['wb-1'] })).rejects.toThrow(
      'connection terminated',
    );
  });
});

/**
 * Tenant context on the paths `create` did not already cover.
 *
 * The assertions that matter here are about *how many* transactions get
 * opened, not merely that one does. These helpers are called from inside other
 * wrapped methods, and the naive conversion — `withTenant` everywhere — makes
 * each of those calls nest: a second transaction, a second pooled connection,
 * and a deadlock once the pool is saturated. So `findOne`, `update` and
 * `assertLoadable` take a handle and join one when they are given one.
 *
 * `tenants` counts transactions OPENED, so a helper that started nesting again
 * shows up here as an extra entry rather than passing silently.
 */
describe('ManifestsService — tenant context on the remaining paths', () => {
  it.each([
    ['findAll', (svc: ManifestsService) => svc.findAll(COMPANY)],
    ['findOne', (svc: ManifestsService) => svc.findOne('man-1', COMPANY).catch(() => undefined)],
    ['getInboundManifests', (svc: ManifestsService) => svc.getInboundManifests(COMPANY)],
    ['update', (svc: ManifestsService) => svc.update('man-1', COMPANY, {}).catch(() => undefined)],
  ])('runs %s inside a tenant context', async (_name, act) => {
    const prisma = makePrisma();
    prisma.__manifests.push({
      id: 'man-1', companyId: COMPANY, code: 'MAN-00001', waybills: [], createdAt: new Date(),
    });

    await act(build(prisma));

    expect(prisma.__tenants).toEqual([COMPANY]);
  });

  it('receiveManifest opens ONE transaction for the whole arrival', async () => {
    // findOne + waybill.updateMany + update are three statements that used to
    // be three transactions. Nested the naive way they would open three
    // connections; done in one, the arrival is atomic.
    const prisma = makePrisma({ waybills: readyWaybills(['wb-1']) });
    prisma.__manifests.push({
      id: 'man-1', companyId: COMPANY, code: 'MAN-00001', waybills: [{ waybillId: 'wb-1' }],
    });

    await build(prisma).receiveManifest('man-1', COMPANY);

    expect(prisma.__tenants).toEqual([COMPANY]);
  });

  it('does the update and its read-back in one transaction', async () => {
    // Read back in a second transaction, the row could be one someone else had
    // just changed — the caller's own write would look like it had not landed.
    const prisma = makePrisma();
    prisma.__manifests.push({ id: 'man-1', companyId: COMPANY, code: 'MAN-00001' });

    const before = [...prisma.__ops];
    await build(prisma).update('man-1', COMPANY, { destination: 'Joburg' });
    const during = prisma.__ops.slice(before.length);

    expect(prisma.__tenants).toEqual([COMPANY]);
    expect(during).toContain('updateMany');
    expect(during).toContain('findFirst');
  });

  it('joins a caller transaction instead of opening a second one', async () => {
    // The `db` handle is what keeps conversion order-independent: a shared
    // helper must not force its callers to be unwrapped.
    const prisma = makePrisma();
    prisma.__manifests.push({ id: 'man-1', companyId: COMPANY, code: 'MAN-00001' });

    const outer = await prisma.withTenant(COMPANY, async (tx: any) => {
      const before = prisma.__tenants.length;
      const m = await build(prisma).findOne('man-1', COMPANY, tx);
      return { m, opened: prisma.__tenants.length - before };
    });

    expect(outer.opened).toBe(0);
    expect(outer.m.id).toBe('man-1');
  });

  it('still protects the loadability check when no transaction is handed in', async () => {
    // assertLoadable's `db` used to default to the service's own Prisma
    // handle. Left that way, `scoped` would read it as "a caller already gave
    // me one" and run with no context at all — the trap this default avoids.
    const prisma = makePrisma({ waybills: readyWaybills(['wb-1']) });
    const svc = build(prisma);

    await (svc as any).assertLoadable(COMPANY, ['wb-1']);

    expect(prisma.__tenants).toEqual([COMPANY]);
  });
});
