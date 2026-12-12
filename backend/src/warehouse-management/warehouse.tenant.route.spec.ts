import 'reflect-metadata';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { WarehouseController } from './warehouse.controller';
import { WarehouseManagementService } from './warehouse-management.service';
import { WarehouseAnalyticsService } from './warehouse-analytics.service';

/**
 * P0-08 at the HTTP layer: a signed-in tenant cannot read or change another
 * tenant's warehouse, stock or pick orders by sending the other tenant's ids.
 *
 * What is real: the WarehouseController routes, the production ValidationPipe
 * settings, the global prefix, and WarehouseManagementService with its real
 * scoping code. What is replaced: PrismaService, by a small in-memory store that
 * honours `where` filters the way Postgres does for equality conditions. It
 * does NOT model RLS. The database policies are proven by the integration
 * suite and by migration 20261207093000_wms_child_tenant_rls, which needs a
 * real Postgres to run.
 *
 * Auth: no guards are registered, so roles are not enforced here. A middleware
 * sets req.user from headers, which is what the CurrentUser decorator reads.
 */

type Row = Record<string, any>;

function matches(row: Row, where: Row): boolean {
  for (const key of Object.keys(where)) {
    const want = where[key];
    const have = row[key];
    if (want && typeof want === 'object' && !(want instanceof Date) && !Array.isArray(want)) {
      if (!have || typeof have !== 'object' || !matches(have, want)) return false;
    } else if (have !== want) {
      return false;
    }
  }
  return true;
}

function makeStore() {
  const tables: Record<string, Row[]> = {
    warehouse: [], inventoryItem: [], stockMovement: [], pickOrder: [],
  };

  const delegate = (name: string) => {
    const rows = () => tables[name];
    const pick = (where: Row = {}) => rows().find((r) => matches(r, where));
    return {
      findFirst: jest.fn(async ({ where }: { where?: Row } = {}) => {
        const r = pick(where);
        return r ? { ...r } : null;
      }),
      update: jest.fn(async ({ where, data }: { where: Row; data: Row }) => {
        const r = pick(where);
        if (!r) {
          const err: any = new Error('No record found for update');
          err.code = 'P2025';
          throw err;
        }
        Object.assign(r, data);
        return { ...r };
      }),
      updateMany: jest.fn(async ({ where, data }: { where: Row; data: Row }) => {
        const hit = rows().filter((r) => matches(r, where));
        hit.forEach((r) => Object.assign(r, data));
        return { count: hit.length };
      }),
      create: jest.fn(async ({ data }: { data: Row }) => {
        const r = { id: `${name}-${rows().length + 1}`, ...data };
        rows().push(r);
        return { ...r };
      }),
    };
  };

  const tx: Record<string, any> = {};
  for (const name of Object.keys(tables)) tx[name] = delegate(name);

  const prisma = {
    withTenant: jest.fn(async (companyId: string, fn: (t: any) => Promise<any>) => {
      if (!companyId) throw new Error('withTenant called without a company');
      return fn(tx);
    }),
    scoped: jest.fn(async (_companyId: string, t: any, fn: (t: any) => Promise<any>) => fn(t ?? tx)),
  };

  return { tables, tx, prisma };
}

const COMPANY_A = 'co-a';
const COMPANY_B = 'co-b';

function seed(tables: Record<string, Row[]>) {
  tables.warehouse.push(
    { id: 'wh-a', companyId: COMPANY_A, name: 'A DC' },
    { id: 'wh-b', companyId: COMPANY_B, name: 'B DC' },
  );
  tables.inventoryItem.push(
    { id: 'item-a', companyId: COMPANY_A, binId: 'bin-a', sku: 'SKU-A', quantityOnHand: 10, quantityAllocated: 0, quantityAvailable: 10 },
    { id: 'item-b', companyId: COMPANY_B, binId: 'bin-b', sku: 'SKU-B', quantityOnHand: 50, quantityAllocated: 0, quantityAvailable: 50 },
  );
  tables.pickOrder.push(
    { id: 'pick-a', companyId: COMPANY_A, status: 'OPEN', assignedTo: null },
    { id: 'pick-b', companyId: COMPANY_B, status: 'OPEN', assignedTo: null },
  );
}

describe('WMS tenant isolation over HTTP (P0-08)', () => {
  let app: INestApplication;
  let baseUrl: string;
  let store: ReturnType<typeof makeStore>;
  let service: WarehouseManagementService;

  beforeAll(async () => {
    store = makeStore();
    seed(store.tables);

    const moduleRef = await Test.createTestingModule({
      controllers: [WarehouseController],
      providers: [
        {
          provide: WarehouseManagementService,
          useFactory: () => new WarehouseManagementService(store.prisma as any, { get: () => undefined } as any),
        },
        { provide: WarehouseAnalyticsService, useValue: {} },
      ],
    }).compile();

    service = moduleRef.get(WarehouseManagementService);

    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: false,
      transformOptions: { enableImplicitConversion: true },
    }));
    app.use((req: any, _res: any, next: () => void) => {
      const companyId = req.headers['x-test-company'];
      req.user = companyId ? { id: `user-${companyId}`, companyId, role: 'MANAGER' } : undefined;
      next();
    });
    await app.listen(0, '127.0.0.1');
    const addr = app.getHttpServer().address();
    baseUrl = `http://127.0.0.1:${addr.port}/api/v1/wms`;
  });

  afterAll(async () => {
    await app?.close();
  });

  async function call(method: string, path: string, company: string, body?: unknown) {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-test-company': company },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  }

  beforeEach(() => {
    // Reset the store to the seed so each test starts from the same state.
    for (const k of Object.keys(store.tables)) store.tables[k].length = 0;
    seed(store.tables);
    jest.clearAllMocks();
  });

  it('GET /wms/warehouses/:id: tenant A gets 404 for tenant B\'s warehouse and 200 for its own', async () => {
    const foreign = await call('GET', '/warehouses/wh-b', COMPANY_A);
    expect(foreign.status).toBe(404);

    const own = await call('GET', '/warehouses/wh-a', COMPANY_A);
    expect(own.status).toBe(200);
    expect(own.body).toEqual(expect.objectContaining({ id: 'wh-a', companyId: COMPANY_A }));
  });

  it('POST /wms/inventory/adjust: tenant A cannot change tenant B\'s stock, and no movement is written for B', async () => {
    const foreign = await call('POST', '/inventory/adjust', COMPANY_A, {
      binId: 'bin-b', sku: 'SKU-B', quantity: -5, reason: 'cross-tenant probe',
    });
    expect(foreign.status).toBe(404);

    const b = store.tables.inventoryItem.find((r) => r.id === 'item-b');
    expect(b?.quantityOnHand).toBe(50);
    expect(store.tables.stockMovement.filter((m) => m.companyId === COMPANY_B)).toHaveLength(0);
    expect(store.tables.stockMovement).toHaveLength(0);
  });

  it('POST /wms/inventory/adjust: tenant A can still adjust its own stock, and the movement is written under A', async () => {
    const own = await call('POST', '/inventory/adjust', COMPANY_A, {
      binId: 'bin-a', sku: 'SKU-A', quantity: -3, reason: 'count',
    });
    expect(own.status).toBeLessThan(300);

    expect(store.tables.inventoryItem.find((r) => r.id === 'item-a')?.quantityOnHand).toBe(7);
    expect(store.tables.inventoryItem.find((r) => r.id === 'item-b')?.quantityOnHand).toBe(50);
    expect(store.tables.stockMovement).toEqual([
      expect.objectContaining({ companyId: COMPANY_A, sku: 'SKU-A' }),
    ]);
  });

  it('PATCH /wms/picks/:id/assign: tenant A cannot assign tenant B\'s pick order', async () => {
    const foreign = await call('PATCH', '/picks/pick-b/assign', COMPANY_A, { userId: 'user-a' });
    expect(foreign.status).toBe(404);

    expect(store.tables.pickOrder.find((r) => r.id === 'pick-b')).toEqual(
      expect.objectContaining({ assignedTo: null, status: 'OPEN' }),
    );
  });

  it('PATCH /wms/picks/:id/assign: tenant A can assign its own pick order', async () => {
    const own = await call('PATCH', '/picks/pick-a/assign', COMPANY_A, { userId: 'user-a' });
    expect(own.status).toBe(200);
    expect(store.tables.pickOrder.find((r) => r.id === 'pick-a')).toEqual(
      expect.objectContaining({ assignedTo: 'user-a', status: 'ASSIGNED' }),
    );
  });

  it('adjustStock: the write itself is scoped by company, so a read that slipped scope still changes nothing of B\'s', async () => {
    // Simulate a regression where the scoped read returns another tenant's row.
    // The update must still refuse it, because its where clause names the caller's company.
    const itemB = store.tables.inventoryItem.find((r) => r.id === 'item-b')!;
    store.tx.inventoryItem.findFirst.mockResolvedValueOnce({ ...itemB });

    await expect(
      service.adjustStock(COMPANY_A, { binId: 'bin-b', sku: 'SKU-B', quantity: -5, reason: 'probe' }),
    ).rejects.toMatchObject({ code: 'P2025' });

    expect(store.tx.inventoryItem.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'item-b', companyId: COMPANY_A },
    }));
    expect(store.tables.inventoryItem.find((r) => r.id === 'item-b')?.quantityOnHand).toBe(50);
  });
});
