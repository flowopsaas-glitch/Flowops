import { BadRequestException, NotFoundException } from '@nestjs/common';
import { WebhooksService } from './webhooks.service';

/**
 * Soft delete for webhook endpoints.
 *
 * THE BUG THESE TESTS PIN DOWN
 * ---------------------------
 * `WebhookDelivery.endpoint` is declared `onDelete: Cascade`, and `remove()` was a
 * hard `tx.webhookEndpoint.delete(...)`. Deleting an endpoint therefore destroyed
 * every delivery record it had ever produced — the tenant's integration audit
 * trail, and the only account of what was delivered and what failed.
 *
 * It was also the tenant's ONLY off-switch: there was no route to edit or
 * deactivate an endpoint, so a mistyped URL could only be corrected by deleting,
 * which took the history with it.
 *
 * These tests are written against the observable contract, not the implementation:
 * the row survives, the history stays readable, and every tenant-facing read stops
 * showing the endpoint.
 */

/** Minimal in-memory stand-in for the tenant-scoped Prisma surface. */
function makeService() {
  const endpoints = new Map<string, any>();
  const deliveries: any[] = [];

  const endpoint = (over: Record<string, any> = {}) => ({
    id: 'ep-1',
    companyId: 'co-1',
    url: 'https://example.com/hook',
    secret: 'whsec_x',
    events: ['waybill.status_changed'],
    active: true,
    createdAt: new Date(),
    removedAt: null,
    ...over,
  });

  const tx = {
    webhookEndpoint: {
      findMany: async (args: any) => {
        let rows = [...endpoints.values()];
        const w = args?.where ?? {};
        if (w.companyId !== undefined) rows = rows.filter((r) => r.companyId === w.companyId);
        if (w.active !== undefined) rows = rows.filter((r) => r.active === w.active);
        // Mirror Prisma's `removedAt: null` semantics.
        if ('removedAt' in w) rows = rows.filter((r) => (w.removedAt === null ? r.removedAt == null : r.removedAt !== null));
        if (w.events?.has) rows = rows.filter((r) => r.events.includes(w.events.has));
        return rows;
      },
      findFirst: async (args: any) => {
        const w = args?.where ?? {};
        return [...endpoints.values()].find(
          (r) => r.id === w.id && (w.companyId === undefined || r.companyId === w.companyId),
        ) ?? null;
      },
      update: async (args: any) => {
        const row = endpoints.get(args.where.id);
        if (!row) throw new Error('not found');
        const next = { ...row, ...args.data };
        endpoints.set(args.where.id, next);
        return next;
      },
      // Atomic compare-and-set. The predicates in `where` are what make
      // remove()/update() race-safe, so the double must honour all of them —
      // a permissive stub would pass the very test meant to catch a lost guard.
      updateMany: async (args: any) => {
        const w = args?.where ?? {};
        const matches = [...endpoints.values()].filter((r) => {
          if (w.id !== undefined && r.id !== w.id) return false;
          if (w.companyId !== undefined && r.companyId !== w.companyId) return false;
          if ('removedAt' in w) {
            if (w.removedAt === null ? r.removedAt != null : r.removedAt == null) return false;
          }
          return true;
        });
        for (const r of matches) endpoints.set(r.id, { ...r, ...args.data });
        return { count: matches.length };
      },
      create: async (args: any) => {
        const row = { ...endpoint(), ...args.data, id: args.data.id ?? 'ep-new' };
        endpoints.set(row.id, row);
        return row;
      },
      // Present so a test can prove it is never called.
      delete: jest.fn(async (args: any) => {
        endpoints.delete(args.where.id);
        return {};
      }),
    },
    webhookDelivery: {
      findMany: async (args: any) => {
        const w = args?.where ?? {};
        const tenant = w.endpoint?.companyId;
        return deliveries.filter((d) => {
          const ep = endpoints.get(d.endpointId);
          return tenant === undefined || ep?.companyId === tenant;
        });
      },
    },
  };

  const svc: any = Object.create(WebhooksService.prototype);
  svc.logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
  svc.prisma = {
    withTenant: async (_companyId: string, fn: (db: any) => Promise<any>) => fn(tx),

    // scoped mirrors PrismaService.scoped: reuse the tx a caller already holds,
    // otherwise open one. The double-parity guard requires it next to withTenant,
    // because a service that adopts `scoped` would otherwise fail with
    // "scoped is not a function" — invisibly, inside a try/catch.
    scoped: async (_companyId: string, externalTx: any, fn: (db: any) => Promise<any>) =>
      fn(externalTx ?? tx),
  };
  svc.shuttingDown = false;
  svc.inFlight = new Set();
  svc.track = (p: any) => p;
  svc.deliveryDispatcher = {};

  return { svc, endpoints, deliveries, tx, endpoint };
}

describe('remove() is a soft delete', () => {
  it('keeps the row and marks it removed', async () => {
    const { svc, endpoints, endpoint } = makeService();
    endpoints.set('ep-1', endpoint());

    await svc.remove('ep-1', 'co-1');

    expect(endpoints.has('ep-1')).toBe(true);
    expect(endpoints.get('ep-1').removedAt).toBeInstanceOf(Date);
  });

  it('never issues a DELETE', async () => {
    // The cascade is the whole bug. If this ever fails, removing an endpoint
    // destroys its delivery history again.
    const { svc, endpoints, endpoint, tx } = makeService();
    endpoints.set('ep-1', endpoint());

    await svc.remove('ep-1', 'co-1');

    expect(tx.webhookEndpoint.delete).not.toHaveBeenCalled();
  });

  it('clears active, so a query that forgets the predicate still will not deliver', async () => {
    const { svc, endpoints, endpoint } = makeService();
    endpoints.set('ep-1', endpoint({ active: true }));

    await svc.remove('ep-1', 'co-1');

    expect(endpoints.get('ep-1').active).toBe(false);
  });

  it('is idempotent — a retry does not 404', async () => {
    // A dropped connection on the first DELETE means the client retries. Returning
    // 404 would say "already gone", which is a confusing thing to show for a
    // request that did exactly what was asked.
    const { svc, endpoints, endpoint } = makeService();
    endpoints.set('ep-1', endpoint());

    await svc.remove('ep-1', 'co-1');
    const first = endpoints.get('ep-1').removedAt;
    await expect(svc.remove('ep-1', 'co-1')).resolves.toEqual({ deleted: true });
    expect(endpoints.get('ep-1').removedAt).toBe(first);
  });

  it('still 404s for an endpoint that never existed', async () => {
    const { svc } = makeService();
    await expect(svc.remove('nope', 'co-1')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('cannot remove another tenant’s endpoint', async () => {
    const { svc, endpoints, endpoint } = makeService();
    endpoints.set('ep-1', endpoint({ companyId: 'co-other' }));
    await expect(svc.remove('ep-1', 'co-1')).rejects.toBeInstanceOf(NotFoundException);
    expect(endpoints.get('ep-1').removedAt).toBeNull();
  });
});

describe('the delivery history survives the delete', () => {
  it('keeps deliveries attached and readable', async () => {
    // THE reason this change exists.
    const { svc, endpoints, deliveries, endpoint } = makeService();
    endpoints.set('ep-1', endpoint());
    deliveries.push({ id: 'd-1', endpointId: 'ep-1', status: 'DELIVERED' });
    deliveries.push({ id: 'd-2', endpointId: 'ep-1', status: 'FAILED' });

    await svc.remove('ep-1', 'co-1');

    const log = await svc.listDeliveries('co-1');
    expect(log).toHaveLength(2);
  });

  it('hides the endpoint from list()', async () => {
    const { svc, endpoints, endpoint } = makeService();
    endpoints.set('ep-1', endpoint());

    await svc.remove('ep-1', 'co-1');

    expect(await svc.list('co-1')).toHaveLength(0);
  });

  it('stops delivery to it', async () => {
    const { svc, endpoints, endpoint } = makeService();
    endpoints.set('ep-1', endpoint({ active: true }));
    await svc.remove('ep-1', 'co-1');

    const before = endpoints.get('ep-1');
    expect(before.active).toBe(false);
  });

  it('leaves other tenants’ history untouched', async () => {
    const { svc, endpoints, deliveries, endpoint } = makeService();
    endpoints.set('ep-1', endpoint({ companyId: 'co-1' }));
    endpoints.set('ep-2', endpoint({ id: 'ep-2', companyId: 'co-2' }));
    deliveries.push({ id: 'd-1', endpointId: 'ep-1' });
    deliveries.push({ id: 'd-2', endpointId: 'ep-2' });

    await svc.remove('ep-1', 'co-1');

    expect(await svc.listDeliveries('co-2')).toHaveLength(1);
  });
});

describe('update()', () => {
  it('pauses and resumes without touching the secret', async () => {
    // Before this route existed, the only way to pause was to delete, which minted
    // a new secret and broke every receiver the tenant had configured.
    const { svc, endpoints, endpoint } = makeService();
    endpoints.set('ep-1', endpoint({ active: true, secret: 'whsec_keep' }));

    await svc.update('ep-1', 'co-1', { active: false });
    expect(endpoints.get('ep-1').active).toBe(false);
    expect(endpoints.get('ep-1').secret).toBe('whsec_keep');

    await svc.update('ep-1', 'co-1', { active: true });
    expect(endpoints.get('ep-1').active).toBe(true);
  });

  it('rejects an unsafe URL', async () => {
    // Repointing is exactly as dangerous as creating. Without this check a tenant
    // could create a safe URL and then PATCH it to an internal address, defeating
    // the create-time validation entirely.
    const { svc, endpoints, endpoint } = makeService();
    endpoints.set('ep-1', endpoint());

    await expect(
      svc.update('ep-1', 'co-1', { url: 'http://169.254.169.254/latest/meta-data/' }),
    ).rejects.toBeDefined();
    // And nothing was written.
    expect(endpoints.get('ep-1').url).toBe('https://example.com/hook');
  });

  it('rejects an event list with nothing known in it', async () => {
    const { svc, endpoints, endpoint } = makeService();
    endpoints.set('ep-1', endpoint());

    await expect(
      svc.update('ep-1', 'co-1', { events: ['not.a.real.event'] }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('keeps only known events', async () => {
    const { svc, endpoints, endpoint } = makeService();
    endpoints.set('ep-1', endpoint());

    await svc.update('ep-1', 'co-1', {
      events: ['waybill.status_changed', 'not.a.real.event'],
    });
    expect(endpoints.get('ep-1').events).toEqual(['waybill.status_changed']);
  });

  it('returns the written value for `active: false`, not the previous one', async () => {
    // `data.active ?? ep.active` — `??` not `||`. With `||`, the falsy `false`
    // would fall back to the old value and the response would claim the endpoint
    // is still active after it had just been paused.
    const { svc, endpoints, endpoint } = makeService();
    endpoints.set('ep-1', endpoint({ active: true }));

    const out = await svc.update('ep-1', 'co-1', { active: false });

    expect(out.active).toBe(false);
    expect(endpoints.get('ep-1').active).toBe(false);
  });

  it('does not write when given an empty body', async () => {
    const { svc, endpoints, endpoint, tx } = makeService();
    endpoints.set('ep-1', endpoint());
    const spy = jest.spyOn(tx.webhookEndpoint, 'update');

    const out = await svc.update('ep-1', 'co-1', {});

    expect(spy).not.toHaveBeenCalled();
    expect(out.id).toBe('ep-1');
  });

  it('refuses to edit a removed endpoint', async () => {
    // Resurrecting one via `active: true` would silently restart delivery to a
    // destination the tenant believed was gone.
    const { svc, endpoints, endpoint } = makeService();
    endpoints.set('ep-1', endpoint({ removedAt: new Date(), active: false }));

    await expect(svc.update('ep-1', 'co-1', { active: true })).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('cannot land an edit on an endpoint removed mid-flight', async () => {
    // The race the guarded write exists for. Between update()'s read and its
    // write, a concurrent DELETE commits. Without `removedAt: null` in the UPDATE
    // predicate, this PATCH would resurrect delivery to a destination the tenant
    // had just deleted.
    const { svc, endpoints, endpoint } = makeService();
    endpoints.set('ep-1', endpoint({ active: true }));

    // Simulate the interleaving: the row is removed after update()'s read.
    const original = svc.prisma.withTenant;
    svc.prisma.withTenant = async (companyId: string, fn: any) =>
      original(companyId, async (tx: any) => {
        const findFirst = tx.webhookEndpoint.findFirst;
        tx.webhookEndpoint.findFirst = async (args: any) => {
          const found = await findFirst(args);
          // The concurrent DELETE lands here, after the read, before the write.
          endpoints.set('ep-1', { ...endpoints.get('ep-1'), removedAt: new Date(), active: false });
          return found;
        };
        return fn(tx);
      });

    await expect(svc.update('ep-1', 'co-1', { active: true })).rejects.toBeInstanceOf(
      NotFoundException,
    );
    // And it really did not resurrect delivery.
    expect(endpoints.get('ep-1').active).toBe(false);
    expect(endpoints.get('ep-1').removedAt).toBeInstanceOf(Date);
  });

  it('refuses a null `active` at the service, not only at the DTO', async () => {
    // Defence in depth, and the only layer a direct service caller passes
    // through. `!== undefined` would let a null through to a non-nullable column;
    // the e2e cannot prove this because the DTO rejects the request first.
    const { svc, endpoints, endpoint } = makeService();
    endpoints.set('ep-1', endpoint({ active: true }));

    const out = await svc.update('ep-1', 'co-1', { active: null } as any);

    expect(endpoints.get('ep-1').active).toBe(true);
    expect(out.active).toBe(true);
  });

  it('treats a non-array `events` as no change instead of throwing', async () => {
    // `{ events: null }` used to reach `.filter` and throw, turning a malformed
    // request into a 500.
    const { svc, endpoints, endpoint } = makeService();
    endpoints.set('ep-1', endpoint({ events: ['waybill.status_changed'] }));

    await expect(
      svc.update('ep-1', 'co-1', { events: null } as any),
    ).resolves.toBeDefined();
    expect(endpoints.get('ep-1').events).toEqual(['waybill.status_changed']);
  });

  it('survives a completely absent body', async () => {
    // A PATCH with no body arrives as `undefined`, not `{}`. Dereferencing it
    // directly is a 500 waiting for the first caller that skips the DTO.
    const { svc, endpoints, endpoint } = makeService();
    endpoints.set('ep-1', endpoint({ active: true }));

    await expect(svc.update('ep-1', 'co-1', undefined as any)).resolves.toMatchObject({
      id: 'ep-1',
      active: true,
    });
  });

  it('cannot edit another tenant’s endpoint', async () => {
    const { svc, endpoints, endpoint } = makeService();
    endpoints.set('ep-1', endpoint({ companyId: 'co-other' }));
    await expect(svc.update('ep-1', 'co-1', { active: false })).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});
