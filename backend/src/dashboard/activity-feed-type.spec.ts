import { DashboardService } from './dashboard.service';

/**
 * `getActivities` built its notification rows as `{ type: 'notification', ...n }`.
 *
 * `n` is a notification row selected WITH `type: true` (see the `select` in
 * `getActivities`), so the spread put the notification's own category back on
 * top of the literal. Every notification therefore left this endpoint labelled
 * with whatever the notification row was (`INFO`, `SLA_BREACH`, ...) instead of
 * the `notification` discriminator the feed contract promises — and waybills
 * and collections, which have no `type` column, correctly carried their
 * literal. So one of the three feed sources was silently different from the
 * other two.
 *
 * This is a TS2783 ("'type' is specified more than once, so this usage will be
 * overwritten") — a bug that TypeScript reports at ANY strictness setting and
 * that no test caught.
 */
const COMPANY = 'co-1';

function makeService() {
  const prisma: any = {
    withTenant: jest.fn((_companyId: string, fn: (tx: any) => unknown) => fn(prisma)),
    // Required by scripts/prisma-double-parity.test.mjs: a double that defines
    // `withTenant` must also define `scoped`, reusing the caller's tx when one
    // is given. Without it, a service that adopts `scoped` would throw "scoped
    // is not a function" from inside this fake — and where that call sits in a
    // try/catch the failure is invisible, showing up as a phantom domain bug.
    scoped: jest.fn((_companyId: string, tx: any, fn: (db: any) => unknown) =>
      fn(tx ?? prisma),
    ),
    waybill: {
      findMany: jest.fn().mockResolvedValue([
        { id: 'w1', trackingNumber: 'TRK-1', status: 'IN_TRANSIT', updatedAt: new Date('2026-01-01T00:00:00Z'), recipientName: 'A' },
      ]),
    },
    collection: {
      findMany: jest.fn().mockResolvedValue([
        { id: 'c1', clientName: 'Acme', status: 'PENDING', updatedAt: new Date('2026-01-02T00:00:00Z') },
      ]),
    },
    notification: {
      findMany: jest.fn().mockResolvedValue([
        { id: 'n1', title: 'SLA breach', type: 'SLA_BREACH', createdAt: new Date('2026-01-03T00:00:00Z') },
      ]),
    },
  };
  const service = new DashboardService(prisma, {} as any);
  return { service, prisma };
}

describe('DashboardService.getActivities — feed discriminator', () => {
  it('labels EVERY source with its own discriminator, including notifications', async () => {
    const { service } = makeService();
    const feed = await service.getActivities(COMPANY);

    const byId = Object.fromEntries(feed.map((f: any) => [f.id, f]));
    expect(byId['w1'].type).toBe('waybill');
    expect(byId['c1'].type).toBe('collection');
    // The regression: this was 'SLA_BREACH', the row's own category, because
    // the spread overwrote the literal.
    expect(byId['n1'].type).toBe('notification');
  });

  it('does not lose the notification category — it moves to its own field', async () => {
    const { service } = makeService();
    const feed = await service.getActivities(COMPANY);
    const notification = feed.find((f: any) => f.id === 'n1') as any;

    // The feed contract needs BOTH: which kind of feed entry this is, and what
    // the notification was about. Overwriting was silently discarding one.
    expect(notification.type).toBe('notification');
    expect(notification.notificationType).toBe('SLA_BREACH');
  });

  it('keeps the feed ordered newest-first across all three sources', async () => {
    const { service } = makeService();
    const feed = await service.getActivities(COMPANY);
    expect(feed.map((f: any) => f.id)).toEqual(['n1', 'c1', 'w1']);
  });
});
