import { BadRequestException } from '@nestjs/common';
import { BillingService } from './billing.service';
import { PrismaService } from '../prisma/prisma.service';

/**
 * Plan upgrade requests — one open request per company.
 *
 * `createUpgradeRequest` is check-then-insert: it reads for a PENDING row and
 * then creates one in a separate transaction. Two submissions arriving
 * together both read nothing and both insert, because at READ COMMITTED
 * neither transaction can see the other's uncommitted row. Putting both
 * statements in one transaction does not help, for the same reason.
 *
 * What does help is the partial unique index on ("companyId") WHERE
 * status = 'PENDING' (migration 20261119090000_partial_unique_integrity) plus
 * catching the violation. These tests drive both paths to the same message,
 * because a tenant who double-clicks the button must not be told one thing by
 * the check and another by the database.
 */

const COMPANY = 'co-1';

/** A Prisma unique-violation error, as Prisma throws it. */
const uniqueViolation = (constraint: string) =>
  Object.assign(new Error('Unique constraint failed'), { code: 'P2002', meta: { target: constraint } });

function makePrisma(over: { pending?: any[]; plan?: string; company?: any } = {}) {
  const requests: any[] = over.pending ? [...over.pending] : [];
  const events: any[] = [];
  const tenants: string[] = [];

  const tx = {
    planUpgradeRequest: {
      findFirst: jest.fn(async ({ where }: any) => {
        const hit = requests.find((r) =>
          Object.entries(where ?? {}).every(([k, v]) => (r as any)[k] === v),
        );
        return hit ?? null;
      }),
      create: jest.fn(async ({ data }: any) => {
        const row = { id: `pur-${requests.length + 1}`, createdAt: new Date(), ...data };
        requests.push(row);
        return row;
      }),
    },
    aiEvent: {
      create: jest.fn(async ({ data }: any) => {
        events.push(data);
        return { id: `ev-${events.length}`, ...data };
      }),
    },
  };

  const withTenant = jest.fn(async (companyId: string, fn: any) => {
    tenants.push(companyId);
    return fn({ ...tx, company: prisma.company });
  });

  const prisma: any = {
    ...tx,
    company: {
      findUnique: jest.fn(async () =>
        over.company === null ? null : { name: 'Acme', plan: over.plan ?? 'starter', ...(over.company ?? {}) },
      ),
    },
    withTenant,
    /**
     * Sits next to `withTenant` on purpose. A double that defines one without
     * the other is a trap: a service that adopts `scoped` throws "scoped is
     * not a function", and inside a try/catch the effect simply never happens
     * — so the test reports a domain bug instead of a missing stub. The repo's
     * parity check fails the build on exactly that.
     */
    scoped: async (companyId: string, txOrNull: any, fn: any) =>
      txOrNull ? fn(txOrNull) : withTenant(companyId, fn),
    __requests: requests,
    __events: events,
    __tenants: tenants,
  };
  return prisma;
}

const build = (prisma: any) => new BillingService(prisma as unknown as PrismaService);

const USER = { id: 'u-1', email: 'admin@acme.test' };

describe('BillingService — one open upgrade request per company', () => {
  it('creates a request when the company has none pending', async () => {
    const prisma = makePrisma();
    const svc = build(prisma);

    const request = await svc.createUpgradeRequest(COMPANY, USER, 'professional', 'please');

    expect(request).toMatchObject({ companyId: COMPANY, status: 'PENDING', requestedPlan: 'professional' });
    expect(prisma.__requests).toHaveLength(1);
  });

  it('the pre-check rejects a second request while one is pending', async () => {
    const prisma = makePrisma({
      pending: [{ id: 'pur-1', companyId: COMPANY, status: 'PENDING', requestedPlan: 'professional' }],
    });
    const svc = build(prisma);

    await expect(svc.createUpgradeRequest(COMPANY, USER, 'enterprise')).rejects.toThrow(
      /already have an upgrade request awaiting approval/,
    );
    expect(prisma.__requests).toHaveLength(1);
  });

  it('a request that loses the race gets the SAME message, not a 500', async () => {
    // The pre-check saw no PENDING row; the insert collided with one created
    // in between. The database is enforcing the invariant now, and the tenant
    // must be told what the pre-check would have told them — not shown a
    // constraint name, and not given a second open request.
    const prisma = makePrisma();
    (prisma.planUpgradeRequest.create as jest.Mock).mockImplementationOnce(async () => {
      throw uniqueViolation('plan_upgrade_requests_companyId_pending_key');
    });
    const svc = build(prisma);

    const error = await svc
      .createUpgradeRequest(COMPANY, USER, 'enterprise')
      .then(() => null, (e: unknown) => e);

    expect(error).toBeInstanceOf(BadRequestException);
    expect((error as Error).message).toMatch(/already have an upgrade request awaiting approval/);
    // And critically: no request was created, so the tenant does not end up
    // with the two open requests the index exists to prevent.
    expect(prisma.__requests).toHaveLength(0);
  });

  it('does not swallow a failure that is not the constraint', async () => {
    // A connection error must reach the caller as itself. Catching P2002 and
    // rethrowing everything else is the whole contract — a catch that maps any
    // error to "you already have a request" would hide an outage behind a
    // lie the tenant cannot act on.
    const prisma = makePrisma();
    (prisma.planUpgradeRequest.create as jest.Mock).mockImplementationOnce(async () => {
      throw new Error('connection reset');
    });
    const svc = build(prisma);

    await expect(svc.createUpgradeRequest(COMPANY, USER, 'enterprise')).rejects.toThrow(
      /connection reset/,
    );
  });

  it('history is not constrained: a company with only decided requests can raise a new one', async () => {
    const prisma = makePrisma({
      pending: [
        { id: 'pur-1', companyId: COMPANY, status: 'APPROVED', requestedPlan: 'professional' },
        { id: 'pur-2', companyId: COMPANY, status: 'REJECTED', requestedPlan: 'enterprise' },
      ],
    });
    const svc = build(prisma);

    const request = await svc.createUpgradeRequest(COMPANY, USER, 'enterprise');

    expect(request).toMatchObject({ status: 'PENDING' });
    expect(prisma.__requests).toHaveLength(3);
  });

  it('rejects a request for the plan the company is already on', async () => {
    const prisma = makePrisma({ plan: 'professional' });
    const svc = build(prisma);

    await expect(svc.createUpgradeRequest(COMPANY, USER, 'professional')).rejects.toThrow(
      /already on the/,
    );
    expect(prisma.__requests).toHaveLength(0);
  });

  it('alerts the owner console, and a failure to do so does not lose the request', async () => {
    const prisma = makePrisma();
    (prisma.aiEvent.create as jest.Mock).mockImplementationOnce(async () => {
      throw new Error('ai events down');
    });
    const svc = build(prisma);

    const request = await svc.createUpgradeRequest(COMPANY, USER, 'enterprise');

    // Best-effort by design: the request exists, so the alert must not take it
    // down with it — an owner who misses the notification can still see the
    // queue, whereas a lost request is invisible.
    expect(request).toMatchObject({ status: 'PENDING' });
    expect(prisma.__requests).toHaveLength(1);
  });
});
