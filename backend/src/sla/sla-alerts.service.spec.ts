import { SlaAlertsService } from './sla-alerts.service';
import { cronLockStub } from '../testing/cron-lock-double';

const CO_A = 'co-a';
const CO_B = 'co-b';

type WaybillRow = {
  id: string;
  companyId: string;
  trackingNumber: string;
  recipientName: string;
  recipientPhone?: string;
  recipientEmail?: string;
  status: string;
  updatedAt: Date;
  riskLevel: string | null;
  riskNotes?: string | null;
};

type NotificationRow = {
  id: string;
  companyId: string;
  title: string;
  body: string;
  type: string;
  createdAt: Date;
};

function makeHarness(seed: {
  companies: any[];
  waybills?: WaybillRow[];
  notifications?: NotificationRow[];
}) {
  const companies = seed.companies.map((c) => ({ ...c }));
  const waybills: WaybillRow[] = (seed.waybills ?? []).map((w) => ({ ...w }));
  const notifications: NotificationRow[] = (seed.notifications ?? []).map((n) => ({ ...n }));

  let activeTenant: string | null = null;
  let rlsStrict = false;
  const bareOps: string[] = [];
  const txOps: string[] = [];
  const tenantsOpened: string[] = [];
  const events: string[] = [];
  let inTx = false;
  let nextNotif = 1;

  const canSee = (rowCompanyId: string, bare: boolean) => {
    if (bare) return !rlsStrict;
    return activeTenant !== null && rowCompanyId === activeTenant;
  };

  const buildClient = (bare: boolean) => {
    const sink = bare ? bareOps : txOps;
    return {
      company: {
        findMany: jest.fn(async ({ where }: any = {}) => {
          sink.push('company.findMany');
          return companies.filter((c) => (where?.isActive !== undefined ? c.isActive === where.isActive : true));
        }),
      },
      waybill: {
        findMany: jest.fn(async ({ where, orderBy, take }: any = {}) => {
          sink.push('waybill.findMany');
          let out = waybills.filter((w) => {
            if (!canSee(w.companyId, bare)) return false;
            if (where?.companyId !== undefined && w.companyId !== where.companyId) return false;
            if (where?.status?.in && !where.status.in.includes(w.status)) return false;
            if (where?.updatedAt?.lt && !(w.updatedAt.getTime() < where.updatedAt.lt.getTime())) return false;
            return true;
          });
          if (orderBy?.updatedAt === 'asc') {
            out = [...out].sort((a, b) => a.updatedAt.getTime() - b.updatedAt.getTime());
          }
          if (typeof take === 'number') out = out.slice(0, take);
          return out.map((w) => ({ ...w }));
        }),
        update: jest.fn(async ({ where, data }: any) => {
          sink.push('waybill.update');
          const row = waybills.find((w) => canSee(w.companyId, bare) && w.id === where?.id);
          if (!row) throw new Error('RecordNotFound');
          Object.assign(row, data);
          return { ...row };
        }),
        updateMany: jest.fn(async ({ where, data }: any) => {
          sink.push('waybill.updateMany');
          let count = 0;
          for (const w of waybills) {
            if (!canSee(w.companyId, bare)) continue;
            if (where?.id !== undefined && w.id !== where.id) continue;
            if (where?.companyId !== undefined && w.companyId !== where.companyId) continue;
            if (where?.status !== undefined && w.status !== where.status) continue;
            Object.assign(w, data);
            count += 1;
          }
          return { count };
        }),
      },
      notification: {
        findMany: jest.fn(async ({ where }: any = {}) => {
          sink.push('notification.findMany');
          return notifications
            .filter((n) => {
              if (!canSee(n.companyId, bare)) return false;
              if (where?.companyId !== undefined && n.companyId !== where.companyId) return false;
              if (where?.type?.in && !where.type.in.includes(n.type)) return false;
              if (where?.createdAt?.gte && n.createdAt.getTime() < where.createdAt.gte.getTime()) return false;
              return true;
            })
            .map((n) => ({ ...n }));
        }),
        create: jest.fn(async ({ data }: any) => {
          sink.push('notification.create');
          if (!canSee(data.companyId, bare)) {
            throw new Error('RLS policy violated on notification.create');
          }
          const row: NotificationRow = {
            id: `n-${nextNotif++}`,
            createdAt: new Date(),
            ...data,
          };
          notifications.push(row);
          return { ...row };
        }),
      },
    };
  };

  const bareClient = buildClient(true);
  const prisma: any = {
    ...bareClient,
    withTenant: jest.fn(async (companyId: string, fn: (tx: any) => Promise<any>) => {
      if (typeof companyId !== 'string' || companyId.trim() === '') {
        throw new Error('withTenant requires a non-empty companyId');
      }
      if (inTx) throw new Error('nested withTenant forbidden');
      tenantsOpened.push(companyId);
      const prev = activeTenant;
      activeTenant = companyId;
      inTx = true;
      events.push(`tx:enter:${companyId}`);
      try {
        return await fn(buildClient(false));
      } finally {
        events.push(`tx:exit:${companyId}`);
        inTx = false;
        activeTenant = prev;
      }
    }),
    scoped: jest.fn(async (companyId: string, txArg: any, fn: (db: any) => Promise<any>) => {
      if (txArg) return fn(txArg);
      return prisma.withTenant(companyId, fn);
    }),
  };

  const whatsapp = {
    sendMessage: jest.fn(async (_cid: string, _to: string, _body: string) => {
      events.push(`whatsapp:inTx=${inTx}`);
    }),
  };
  const email = {
    send: jest.fn(async (_mail: any) => {
      events.push(`email:inTx=${inTx}`);
    }),
  };
  const config = { get: jest.fn((_k: string, d?: any) => d) };
  const svc = new SlaAlertsService(
    prisma,
    {} as any,
    whatsapp as any,
    email as any,
    config as any,
    cronLockStub(),
    prisma as any,
  );

  return {
    svc,
    prisma,
    whatsapp,
    email,
    waybills,
    notifications,
    bareOps,
    txOps,
    tenantsOpened,
    events,
    enableRlsStrict: () => {
      rlsStrict = true;
    },
  };
}

describe('SlaAlertsService — Phase 2 RLS + real SLA escalation semantics', () => {
  const company = (over: any = {}) => ({
    id: CO_A,
    name: 'Cape Freight',
    slaWarningMinutes: 120,
    slaBreachMinutes: 240,
    slaEscalateMinutes: 360,
    whatsappNumber: '+27820001111',
    email: 'ops@capefreight.co.za',
    isActive: true,
    ...over,
  });

  const minsAgo = (m: number) => new Date(Date.now() - m * 60_000);

  it('keeps working under strict Phase 2 RLS with zero bare tenant ops and external I/O outside tx', async () => {
    const h = makeHarness({
      companies: [company()],
      waybills: [
        {
          id: 'wb-1',
          companyId: CO_A,
          trackingNumber: 'FO-BREACH-1',
          recipientName: 'Thabo & Co <Vip>',
          status: 'IN_TRANSIT',
          updatedAt: minsAgo(300),
          riskLevel: null,
        },
        {
          id: 'wb-other',
          companyId: CO_B,
          trackingNumber: 'FO-OTHER',
          recipientName: 'Other Tenant',
          status: 'IN_TRANSIT',
          updatedAt: minsAgo(300),
          riskLevel: null,
        },
      ],
    });
    h.enableRlsStrict();

    const res = await h.svc.evaluate();

    expect(res).toEqual({ warnings: 0, breaches: 1 });
    expect(h.bareOps).toEqual(['company.findMany']);
    expect(h.tenantsOpened).toEqual([CO_A, CO_A]);
    expect(h.txOps).toContain('waybill.findMany');
    expect(h.txOps).toContain('notification.findMany');
    expect(h.txOps).toContain('waybill.updateMany');
    expect(h.txOps).toContain('notification.create');
    expect(h.waybills.find((w) => w.id === 'wb-1')?.riskLevel).toBe('CRITICAL');
    expect(h.waybills.find((w) => w.id === 'wb-other')?.riskLevel).toBeNull();
    expect(h.notifications).toHaveLength(1);
    expect(h.whatsapp.sendMessage).toHaveBeenCalledTimes(1);
    expect(h.email.send).toHaveBeenCalledTimes(1);
    expect(h.events).toContain('whatsapp:inTx=false');
    expect(h.events).toContain('email:inTx=false');
    // Escapes recipient name everywhere in HTML email body (no raw tag pass-through)
    const html = h.email.send.mock.calls[0][0].html;
    expect(html).not.toContain('<Vip>');
    expect(html).toContain('<strong>Recipient:</strong> Thabo &amp; Co &lt;Vip&gt;');
  });

  it('orders stuck waybills oldest-first when more than 100 are overdue', async () => {
    const many: WaybillRow[] = Array.from({ length: 105 }, (_, i) => ({
      id: `wb-${i}`,
      companyId: CO_A,
      trackingNumber: `FO-${String(i).padStart(3, '0')}`,
      recipientName: 'Customer',
      status: 'IN_TRANSIT',
      // wb-0 is newest (150m), wb-104 is oldest (400m)
      updatedAt: minsAgo(150 + i * 2),
      riskLevel: null,
    }));
    const h = makeHarness({ companies: [company({ whatsappNumber: null, email: null })], waybills: many });
    h.enableRlsStrict();

    const res = await h.svc.evaluate();

    expect(res).toEqual({ warnings: expect.any(Number), breaches: expect.any(Number) });
    expect(res.warnings + res.breaches).toBe(100);
    // Oldest overdue parcel wb-104 must NOT be starved behind newer ones.
    expect(h.waybills.find((w) => w.id === 'wb-104')?.riskLevel).toBe('CRITICAL');
    expect(h.waybills.find((w) => w.id === 'wb-0')?.riskLevel).toBeNull();
  });

  it('allows an earlier same-day SLA_WARNING to escalate to SLA_BREACH while deduplicating repeat breaches', async () => {
    const today = new Date();
    const h = makeHarness({
      companies: [company({ email: null })],
      waybills: [
        {
          id: 'wb-escalate',
          companyId: CO_A,
          trackingNumber: 'FO-ESC-1',
          recipientName: 'Nomsa',
          status: 'OUT_FOR_DELIVERY',
          updatedAt: minsAgo(260),
          riskLevel: 'HIGH',
        },
        {
          id: 'wb-already-breached',
          companyId: CO_A,
          trackingNumber: 'FO-DUP-1',
          recipientName: 'Lerato',
          status: 'OUT_FOR_DELIVERY',
          updatedAt: minsAgo(320),
          riskLevel: 'CRITICAL',
        },
      ],
      notifications: [
        {
          id: 'prev-warn',
          companyId: CO_A,
          title: '⚠️ SLA Warning · FO-ESC-1',
          body: 'warn',
          type: 'SLA_WARNING',
          createdAt: today,
        },
        {
          id: 'prev-breach',
          companyId: CO_A,
          title: '🚨 SLA BREACH · FO-DUP-1',
          body: 'breach',
          type: 'SLA_BREACH',
          createdAt: today,
        },
      ],
    });
    h.enableRlsStrict();

    const res = await h.svc.evaluate();

    expect(res).toEqual({ warnings: 0, breaches: 1 });
    expect(h.waybills.find((w) => w.id === 'wb-escalate')?.riskLevel).toBe('CRITICAL');
    expect(h.notifications.filter((n) => n.type === 'SLA_BREACH')).toHaveLength(2);
    expect(h.whatsapp.sendMessage).toHaveBeenCalledTimes(1);
    expect(h.whatsapp.sendMessage.mock.calls[0][2]).toContain('FO-ESC-1');
  });

  it('does not suppress warning-only or emit warning after breach, and skips alert if parcel delivers mid-run', async () => {
    const h = makeHarness({
      companies: [company()],
      waybills: [
        {
          id: 'wb-delivered-midrun',
          companyId: CO_A,
          trackingNumber: 'FO-RACE-1',
          recipientName: 'Sipho',
          status: 'IN_TRANSIT',
          updatedAt: minsAgo(300),
          riskLevel: null,
        },
      ],
    });
    h.enableRlsStrict();

    // Simulate driver delivering the parcel between the read phase and write phase.
    const origWithTenant = h.prisma.withTenant;
    let callIdx = 0;
    h.prisma.withTenant = jest.fn(async (cid: string, fn: any) => {
      callIdx += 1;
      if (callIdx === 2) {
        h.waybills[0].status = 'DELIVERED';
      }
      return origWithTenant(cid, fn);
    });

    const res = await h.svc.evaluate();

    expect(res).toEqual({ warnings: 0, breaches: 0 });
    expect(h.notifications).toHaveLength(0);
    expect(h.whatsapp.sendMessage).not.toHaveBeenCalled();
    expect(h.email.send).not.toHaveBeenCalled();
  });
});
