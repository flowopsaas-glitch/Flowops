import { cronLockStub } from '../testing/cron-lock-double';
import { readFileSync } from 'fs';
import { join } from 'path';
import { AiAutonomyService } from './ai-autonomy.service';
import { tenantAware } from '../testing/tenant-double';

/**
 * Column names read out of the real schema, so this list cannot drift from the
 * database. The defect this file exists to catch was that the promotion spread
 * the AI extractor's own field names into `waybill.create`; a double that
 * accepted any key would have passed against it.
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

describe('AiAutonomyService — email to waybill promotion', () => {
  const COMPANY = 'cmp-a';

  function makeHarness(items: any[]) {
    for (const item of items) if (item.resolved === undefined) item.resolved = false;
    const waybills: any[] = [];
    const hubWrites: any[] = [];

    const prisma: any = {
      emailHubItem: {
        findMany: jest.fn(async () => items),
        updateMany: jest.fn(async ({ where, data }: any) => {
          const row = items.find((i) => i.id === where.id);
          if (!row) return { count: 0 };
          for (const key of Object.keys(data)) {
            if (!['resolved', 'needsOpsAction', 'status'].includes(key)) {
              throw new Error(`Unknown argument '${key}'`);
            }
          }
          Object.assign(row, data);
          hubWrites.push({ id: where.id, data });
          return { count: 1 };
        }),
        update: jest.fn(async ({ where, data }: any) => {
          const row = items.find((i) => i.id === where.id);
          if (!row) throw new Error('no such emailHubItem');
          for (const key of Object.keys(data)) {
            if (!['resolved', 'needsOpsAction', 'status'].includes(key)) {
              throw new Error(`Unknown argument '${key}'`);
            }
          }
          Object.assign(row, data);
          hubWrites.push({ id: where.id, data });
          return row;
        }),
      },
      waybill: {
        create: jest.fn(async ({ data }: any) => {
          // Behave like Prisma: reject a field the model does not have.
          for (const key of Object.keys(data)) {
            if (!WAYBILL_COLUMNS.has(key)) {
              throw new Error(
                `Unknown argument '${key}'. Available options are marked with ?.`,
              );
            }
          }
          // trackingNumber is required and has no default.
          if (!data.trackingNumber) throw new Error('Argument `trackingNumber` is missing');
          // @@unique([trackingNumber, companyId])
          const clash = waybills.some(
            (w) => w.trackingNumber === data.trackingNumber && w.companyId === data.companyId,
          );
          if (clash) {
            const err: any = new Error('Unique constraint failed');
            err.code = 'P2002';
            throw err;
          }
          const row = { id: `wb-${waybills.length + 1}`, ...data };
          waybills.push(row);
          return row;
        }),
      },
    };
    // withTenant replaces $transaction: the sweep now names the owning tenant
    // for the waybill create and the hub update. The double is its own
    // transaction client, so the mocks asserted below are the ones called.
    tenantAware(prisma, prisma);

    const discovery: any = {
      // Pull the reference out of the body so each seeded item promotes to its
      // own tracking number.
      extractLogisticsData: jest.fn(async (body: string) => {
        const match = body.match(/ref\s+([A-Z0-9-]+)/);
        return {
          pickupAddress: '1 Origin Street, Johannesburg',
          closingTime: '15:00',
          pallets: 4,
          referenceNumber: match ? match[1] : 'MATCH-000',
          receiverCity: 'Gaborone',
        };
      }),
    };

    const service = new AiAutonomyService(
      prisma,
      discovery,
      { capture: jest.fn() } as any,
      { get: () => '' } as any,
      cronLockStub(),
    );

    return { service, prisma, discovery, waybills, hubWrites, items };
  }

  /** auditEmailLogistics is private; the sweep is the entry point under test. */
  const runSweep = (svc: AiAutonomyService) => (svc as any).auditEmailLogistics();

  it('reads the Waybill model out of schema.prisma', () => {
    // Guard the guard: if this ever throws, the contract test below is vacuous.
    expect(WAYBILL_COLUMNS.has('trackingNumber')).toBe(true);
    expect(WAYBILL_COLUMNS.has('referenceNumber')).toBe(false);
    expect(WAYBILL_COLUMNS.has('pickupAddress')).toBe(false);
    expect(WAYBILL_COLUMNS.has('pallets')).toBe(false);
    expect(WAYBILL_COLUMNS.has('closingTime')).toBe(false);
    expect(WAYBILL_COLUMNS.has('receiverCity')).toBe(false);
  });

  it('promotes an extracted email into a waybill using real column names', async () => {
    const { service, waybills, items } = makeHarness([
      {
        id: 'hub-1',
        companyId: COMPANY,
        body: 'Please collect 4 pallets, ref MATCH-202.',
        senderName: 'Acme Logistics',
        senderEmail: 'ops@acme.example',
        recipientEmail: 'depot@example.co.za',
      },
    ]);

    await runSweep(service);

    // Before the fix this threw `Unknown argument 'referenceNumber'` and no
    // waybill was ever created.
    expect(waybills).toHaveLength(1);
    expect(waybills[0].trackingNumber).toBe('MATCH-202');
    expect(waybills[0].companyId).toBe(COMPANY);
    // Whatever the source email actually knew is carried across rather than
    // thrown away.
    expect(waybills[0].senderName).toBe('Acme Logistics');
    expect(waybills[0].senderEmail).toBe('ops@acme.example');
    expect(waybills[0].recipientEmail).toBe('depot@example.co.za');
    expect(items[0].resolved).toBe(true);
  });

  it('keeps the details that have no column of their own', async () => {
    const { service, waybills } = makeHarness([
      { id: 'hub-1', companyId: COMPANY, body: 'ref MATCH-202' },
    ]);

    await runSweep(service);

    // Pallets, closing time and city have nowhere to go on a Waybill. Dropping
    // them would lose the operator's detail, so they ride in `description`.
    expect(waybills[0].description).toContain('Pallets: 4');
    expect(waybills[0].description).toContain('Closing time: 15:00');
    expect(waybills[0].description).toContain('Receiver city: Gaborone');
  });

  it('does not let one failing item stop the rest of the batch', async () => {
    const { service, prisma, waybills, items } = makeHarness([
      { id: 'hub-1', companyId: COMPANY, body: 'ref MATCH-202' },
      { id: 'hub-2', companyId: COMPANY, body: 'ref MATCH-303' },
      { id: 'hub-3', companyId: COMPANY, body: 'ref MATCH-404' },
    ]);
    // The second item's write blows up for an unrelated reason.
    const real = prisma.waybill.create;
    prisma.waybill.create = jest.fn(async (args: any) => {
      if (args.data.trackingNumber === 'MATCH-303') throw new Error('database on fire');
      return real(args);
    });

    await runSweep(service);

    // The old try/catch wrapped the whole loop, so the first failure silently
    // skipped every item after it.
    expect(waybills.map((w) => w.trackingNumber)).toEqual(['MATCH-202', 'MATCH-404']);
    expect(items[1].resolved).toBe(false);
  });

  it('treats a duplicate tracking number as already promoted', async () => {
    const { service, prisma, items } = makeHarness(
      [{ id: 'hub-1', companyId: COMPANY, body: 'ref MATCH-202' }],
    );
    // The waybill from this email already exists, created by an earlier sweep.
    prisma.waybill.create = jest
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('unique'), { code: 'P2002' }))
      .mockResolvedValueOnce({ id: 'wb-1' });

    await runSweep(service);

    // The item is still marked handled. Otherwise the sweep re-promotes - and
    // re-runs the LLM on - the same email every four hours, forever.
    expect(items[0].resolved).toBe(true);
  });
});
