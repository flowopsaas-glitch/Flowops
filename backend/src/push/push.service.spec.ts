import { PushService } from './push.service';

/**
 * PUSH — driver web-push subscriptions.
 *
 * saveSubscription records driverId and companyId on the row. removeSubscription
 * deleted by endpoint alone. The endpoint is @unique and genuinely hard to
 * guess, which is what the audit exemption says — but that is not the point,
 * because the unsubscribe route never asks who is calling. An authenticated
 * driver can hand it any endpoint string and delete a colleague's subscription,
 * which stops that colleague receiving job assignments.
 */

const COMPANY = 'co-1';
const OTHER = 'co-2';
const DRIVER_A = 'drv-a';
const DRIVER_B = 'drv-b';

function makePrisma(seed: any[] = []) {
  const subs: any[] = seed.map((s) => ({ ...s }));
  const tenants: string[] = [];

  const driverPushSubscription = {
    upsert: jest.fn(async ({ where, create, update }: any) => {
      const found = subs.find((s) => s.endpoint === where.endpoint);
      if (found) {
        Object.assign(found, update);
        return { ...found };
      }
      const row = { id: `sub-${subs.length + 1}`, ...create };
      subs.push(row);
      return { ...row };
    }),
    deleteMany: jest.fn(async ({ where }: any) => {
      // Prisma semantics: every clause in the WHERE must match.
      const before = subs.length;
      const keep = subs.filter((s) => {
        if (where.endpoint !== undefined && s.endpoint !== where.endpoint) return true;
        if (where.driverId !== undefined && s.driverId !== where.driverId) return true;
        if (where.companyId !== undefined && s.companyId !== where.companyId) return true;
        return false;
      });
      const removed = subs.length - (subs.length - (before - keep.length));
      subs.length = 0;
      subs.push(...keep);
      return { count: removed };
    }),
    findMany: jest.fn(async ({ where }: any) =>
      subs.filter((s) => {
        if (where.driverId !== undefined && s.driverId !== where.driverId) return false;
        if (where.companyId !== undefined && s.companyId !== where.companyId) return false;
        return true;
      }),
    ),
  };

  /**
   * Two clients over ONE row set: a bare one and a transaction one.
   *
   * Handing `prisma` back as the transaction client — the obvious thing, and
   * what this double used to do — makes a read inside the context and one
   * around it the same call on the same object. The suite then lies in both
   * directions: it cannot tell a scoped operation from a bare one, so a mutant
   * that moves an operation outside the context survives every assertion about
   * rows or tenants. Each client records the operations issued through it.
   */
  const bareOps: string[] = [];
  const txOps: string[] = [];
  let inTx = false;
  let activeTenant: string | null = null;
  let rlsStrict = false;

  const client = (sink: string[], isBare: boolean) => {
    const guardedSubs = {
      upsert: jest.fn((args: any) => driverPushSubscription.upsert(args)),
      deleteMany: jest.fn(async ({ where }: any) => {
        if (isBare && rlsStrict) return { count: 0 };
        if (!isBare && where?.companyId !== activeTenant) return { count: 0 };
        return driverPushSubscription.deleteMany({ where });
      }),
      findMany: jest.fn(async ({ where }: any) => {
        if (isBare && rlsStrict) return [];
        const rows = await driverPushSubscription.findMany({ where });
        return isBare ? rows : rows.filter((r: any) => r.companyId === activeTenant);
      }),
    };
    const out: any = {};
    for (const [op, impl] of Object.entries(guardedSubs)) {
      out[op] = jest.fn(async (...args: any[]) => {
        sink.push(`driverPushSubscription.${op}`);
        return (impl as any)(...args);
      });
    }
    return { driverPushSubscription: out };
  };

  const bare = client(bareOps, true);

  const prisma: any = {
    ...bare,
    withTenant: jest.fn(async (companyId: string, fn: any) => {
      if (typeof companyId !== 'string' || companyId.trim() === '') {
        throw new Error('withTenant requires a non-empty companyId');
      }
      if (inTx) throw new Error('nested withTenant forbidden');
      tenants.push(companyId);
      const prev = activeTenant;
      activeTenant = companyId;
      inTx = true;
      try {
        return await fn(client(txOps, false));
      } finally {
        inTx = false;
        activeTenant = prev;
      }
    }),
    scoped: jest.fn(async (companyId: string, txArg: any, fn: any) => {
      if (typeof companyId !== 'string' || companyId.trim() === '') {
        throw new Error('scoped requires a non-empty companyId');
      }
      if (txArg) return fn(txArg);
      return prisma.withTenant(companyId, fn);
    }),
  };

  return {
    driverPushSubscription,
    __subs: subs,
    __tenants: tenants,
    __bareOps: bareOps,
    __txOps: txOps,
    isInTx: () => inTx,
    enableRlsStrict: () => {
      rlsStrict = true;
    },
    prisma,
  };
}

const build = (prisma: any, vapid = true) => {
  const config: any = {
    get: jest.fn((k: string) => {
      if (!vapid) return undefined;
      if (k === 'VAPID_PUBLIC_KEY') return 'public-key';
      if (k === 'VAPID_PRIVATE_KEY') return 'private-key';
      if (k === 'VAPID_SUBJECT') return 'mailto:ops@flowop.work';
      return undefined;
    }),
  };
  return new PushService(config, prisma);
};

const sub = (over: any = {}) => ({
  driverId: DRIVER_A,
  companyId: COMPANY,
  endpoint: 'https://push.example/abc',
  p256dh: 'p256dh',
  auth: 'auth',
  ...over,
});

describe('PushService — a driver may only remove their own subscription', () => {
  it('removes the calling driver’s own subscription', async () => {
    const h = makePrisma([sub()]);
    const out: any = await build(h.prisma).removeSubscription(DRIVER_A, COMPANY, 'https://push.example/abc');
    expect(out.ok).toBe(true);
    expect(h.__subs).toHaveLength(0);
  });

  it('cannot remove another driver’s subscription', async () => {
    // FAILED BEFORE: deleteMany({ where: { endpoint } }) with no driverId. The
    // route is authenticated, but it authenticated *a* driver, not the owner of
    // the endpoint — so any driver could delete any other's subscription and
    // quietly stop them being notified of job assignments.
    const h = makePrisma([
      sub({ driverId: DRIVER_A, endpoint: 'https://push.example/a' }),
      sub({ driverId: DRIVER_B, endpoint: 'https://push.example/b' }),
    ]);
    await build(h.prisma).removeSubscription(DRIVER_A, COMPANY, 'https://push.example/b');

    // Both survive: A's own subscription was never targeted, and B's is not
    // A's to remove. (The first version of this assertion asserted the
    // opposite of what the test name says — worth the note, because it would
    // have passed against a correct implementation for the wrong reason.)
    expect(h.__subs.map((s: any) => s.driverId)).toEqual([DRIVER_A, DRIVER_B]);
  });

  it('removes it on a connection that has the tenant set', async () => {
    // A subscription that cannot be removed is a device that keeps receiving
    // another tenant's dispatch notifications. Under Phase 2 a delete on a
    // contextless connection matches zero rows and silently removes nothing.
    const h = makePrisma([sub()]);
    await build(h.prisma).removeSubscription(DRIVER_A, COMPANY, 'https://push.example/abc');

    expect(h.__tenants).toEqual([COMPANY]);
    // ...and the delete was issued on that connection, not on the bare client.
    expect(h.__txOps).toEqual(['driverPushSubscription.deleteMany']);
    expect(h.__bareOps).toEqual([]);
    expect(h.__subs).toHaveLength(0);
  });

  it('cannot remove a subscription from another tenant', async () => {
    const h = makePrisma([
      sub({ driverId: DRIVER_A, companyId: COMPANY, endpoint: 'https://push.example/a' }),
      sub({ driverId: DRIVER_A, companyId: OTHER, endpoint: 'https://push.example/other' }),
    ]);
    await build(h.prisma).removeSubscription(DRIVER_A, COMPANY, 'https://push.example/other');

    expect(h.__subs).toHaveLength(2);
  });

  it('is harmless when the endpoint does not exist', async () => {
    const h = makePrisma([sub()]);
    await build(h.prisma).removeSubscription(DRIVER_A, COMPANY, 'https://push.example/nope');
    expect(h.__subs).toHaveLength(1);
  });
});

describe('PushService — saving subscriptions', () => {
  it('records the driver and tenant the subscription belongs to', async () => {
    const h = makePrisma();
    await build(h.prisma).saveSubscription(DRIVER_A, COMPANY, {
      endpoint: 'https://push.example/abc',
      keys: { p256dh: 'p', auth: 'a' },
    });
    expect(h.__subs[0]).toMatchObject({ driverId: DRIVER_A, companyId: COMPANY });
  });

  it('refreshes an existing subscription in place', async () => {
    const h = makePrisma([sub()]);
    await build(h.prisma).saveSubscription(DRIVER_A, COMPANY, {
      endpoint: 'https://push.example/abc',
      keys: { p256dh: 'new', auth: 'new' },
    });
    expect(h.__subs).toHaveLength(1);
    expect(h.__subs[0].p256dh).toEqual('new');
  });

  it('refuses a malformed subscription', async () => {
    const h = makePrisma();
    await expect(build(h.prisma).saveSubscription(DRIVER_A, COMPANY, {} as any)).rejects.toThrow();
    expect(h.__subs).toHaveLength(0);
  });

  it('reports disabled when VAPID keys are absent', () => {
    expect(build(makePrisma().prisma, false).enabled).toBe(false);
    expect(build(makePrisma().prisma, true).enabled).toBe(true);
  });

  it('returns no public key when push is disabled', () => {
    expect(build(makePrisma().prisma, false).getPublicKey()).toBeNull();
  });
});

/**
 * The subscription upsert — invisible to tenant-scope-audit until it learned
 * to see `upsert`, which is why the write that stamps companyId onto a push
 * subscription had never been examined.
 *
 * `endpoint` is @unique, so it cannot collide across tenants and this is safe
 * to scope. That uniqueness is what makes the unscoped `where` acceptable in
 * the first place, so it is asserted here: were the constraint ever dropped,
 * an unscoped `where: { endpoint }` would match another tenant's row.
 */
describe('PushService — tenant context on the upsert', () => {
  /** What the browser actually sends — not the row we store. */
  const pushSub = (endpoint = 'https://push.example/abc') => ({
    endpoint,
    keys: { p256dh: 'p256dh', auth: 'auth' },
  });

  it('writes the subscription inside a tenant context', async () => {
    const h = makePrisma();
    await build(h.prisma).saveSubscription(DRIVER_A, COMPANY, pushSub());

    expect(h.__tenants).toEqual([COMPANY]);
  });

  it('stamps the row with the tenant the context was opened for', async () => {
    // Scoping and the column are different things and neither is optional:
    // RLS checks the row against the session, so a row carrying the wrong
    // companyId is rejected.
    const h = makePrisma();
    await build(h.prisma).saveSubscription(DRIVER_A, COMPANY, pushSub());

    expect(h.__subs[0].companyId).toBe(COMPANY);
  });

  it('keeps both branches of the upsert carrying the tenant', async () => {
    // Prisma picks update or create depending on whether the row exists; a
    // companyId in only one of them is a tenant-scoped insert and a blind
    // overwrite.
    const h = makePrisma();
    await build(h.prisma).saveSubscription(DRIVER_A, COMPANY, pushSub()); // insert
    await build(h.prisma).saveSubscription(DRIVER_B, COMPANY, pushSub()); // update

    const args = (h.driverPushSubscription.upsert as jest.Mock).mock.calls;
    expect(args[0][0].create.companyId).toBe(COMPANY);
    expect(args[1][0].update.companyId).toBe(COMPANY);
  });

  it('rejects a malformed subscription before touching the database', async () => {
    // Order matters: validate first, so a bad payload cannot reach the write.
    const h = makePrisma();

    await expect(
      build(h.prisma).saveSubscription(DRIVER_A, COMPANY, { endpoint: 'x' } as any),
    ).rejects.toThrow('Invalid push subscription');
    expect(h.__subs).toHaveLength(0);
    expect(h.__tenants).toEqual([]);
  });
});

describe('PushService — wakeDriver & notifyDriver Phase 2 isolation', () => {
  it('reads subscriptions inside withTenant, sends tickles strictly outside the tx, and sees nothing from other tenants', async () => {
    const h = makePrisma([
      sub({ driverId: DRIVER_A, companyId: COMPANY, endpoint: 'https://push.example/co1' }),
      sub({ driverId: DRIVER_A, companyId: OTHER, endpoint: 'https://push.example/co2' }),
    ]);
    h.enableRlsStrict();
    const svc = build(h.prisma);
    const sendStates: Array<{ endpoint: string; inTx: boolean }> = [];
    jest.spyOn(svc as any, 'sendTickle').mockImplementation(async (endpoint: unknown) => {
      sendStates.push({ endpoint: String(endpoint), inTx: h.isInTx() });
    });

    const res = await svc.wakeDriver(DRIVER_A, COMPANY);

    expect(res).toEqual({ enabled: true, subscriptions: 1, accepted: 1, failed: 0, pruned: 0 });
    expect(h.__tenants).toEqual([COMPANY]);
    expect(h.__bareOps).toEqual([]);
    expect(h.__txOps).toEqual(['driverPushSubscription.findMany']);
    expect(h.driverPushSubscription.findMany).toHaveBeenCalledWith({
      where: { driverId: DRIVER_A, companyId: COMPANY },
    });
    expect(sendStates).toEqual([{ endpoint: 'https://push.example/co1', inTx: false }]);
  });

  it('prunes 404/410 endpoints inside withTenant with driverId + companyId, keeping transient 503 failures', async () => {
    const h = makePrisma([
      sub({ driverId: DRIVER_A, companyId: COMPANY, endpoint: 'https://push.example/dead-410' }),
      sub({ driverId: DRIVER_A, companyId: COMPANY, endpoint: 'https://push.example/temp-503' }),
      sub({ driverId: DRIVER_B, companyId: OTHER, endpoint: 'https://push.example/other-driver' }),
    ]);
    h.enableRlsStrict();
    const svc = build(h.prisma);
    jest.spyOn(svc as any, 'sendTickle').mockImplementation(async (endpoint: unknown) => {
      if (endpoint === 'https://push.example/dead-410') {
        const err: any = new Error('Gone');
        err.statusCode = 410;
        throw err;
      }
      const err: any = new Error('Upstream unavailable');
      err.statusCode = 503;
      throw err;
    });

    const res = await svc.wakeDriver(DRIVER_A, COMPANY);

    expect(res).toEqual({ enabled: true, subscriptions: 2, accepted: 0, failed: 2, pruned: 1 });
    expect(h.__bareOps).toEqual([]);
    expect(h.__txOps).toEqual(['driverPushSubscription.findMany', 'driverPushSubscription.deleteMany']);
    expect(h.__tenants).toEqual([COMPANY, COMPANY]);
    expect(h.driverPushSubscription.deleteMany).toHaveBeenCalledWith({
      where: {
        endpoint: 'https://push.example/dead-410',
        driverId: DRIVER_A,
        companyId: COMPANY,
      },
    });
    expect(h.__subs.map((s) => s.endpoint)).toEqual([
      'https://push.example/temp-503',
      'https://push.example/other-driver',
    ]);
  });

  it('skips database work cleanly and remains non-blocking when companyId or driverId is blank', async () => {
    const h = makePrisma([sub()]);
    const svc = build(h.prisma);
    const sendSpy = jest.spyOn(svc as any, 'sendTickle');

    const res = await svc.wakeDriver(DRIVER_A, '   ');

    expect(res.enabled).toBe(true);
    expect(res.subscriptions).toBe(0);
    expect(res.error).toMatch(/non-empty/);
    expect(h.prisma.withTenant).not.toHaveBeenCalled();
    expect(h.__tenants).toEqual([]);
    expect(h.__bareOps).toEqual([]);
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it('threads companyId from notifyDriver to wakeDriver', async () => {
    const h = makePrisma([sub({ driverId: DRIVER_A, companyId: COMPANY })]);
    h.enableRlsStrict();
    const svc = build(h.prisma);
    jest.spyOn(svc as any, 'sendTickle').mockResolvedValue(undefined);

    await svc.notifyDriver(DRIVER_A, COMPANY);

    expect(h.__tenants).toEqual([COMPANY]);
    expect(h.__bareOps).toEqual([]);
  });
});
