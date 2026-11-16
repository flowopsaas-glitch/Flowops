/**
 * Telemetry alerts.
 *
 * The alert lifecycle is small — OPEN → ACKNOWLEDGED → RESOLVED — but the
 * published `rail.telemetry.alert_updated` event is what downstream
 * subscribers act on. Two controllers acknowledging the same alert must not
 * both publish, or the same alert goes out twice carrying different
 * timestamps.
 *
 * Only the transition guarantee is covered here; the pure rules live in
 * `rail-telemetry.rules.spec.ts`.
 */
import { ConflictException, NotFoundException } from '@nestjs/common';
import { FakeTable } from '../../test/support/in-memory-db';
import { guardTables } from '../../test/support/tenant-guard';
import { RailTelemetryService } from './rail-telemetry.service';
import { RailActor } from './rail-audit';

const MANAGER: RailActor = {
  id: 'u-mgr', email: 'mia@toc.co.za', name: 'Mia Manager', role: 'MANAGER' as any,
};

function make(unique?: string[][]) {
  const alerts = new FakeTable('alert');
  // `unique` is a constructor option, so it has to be threaded in rather than
  // assigned afterwards — the fake reads it off the opts it was built with.
  const devices = new FakeTable('dev', unique ? { unique } : {});
  // A real trail table, because ingest writes points as well as updating the
  // device: without it the ingest path cannot be exercised at all, and the
  // context around the point writes goes untested.
  const points = new FakeTable('point');
  // ── Simulated RLS ────────────────────────────────────────────────────────
  // Postgres denies every row to a connection with no app.company_id set.
  // Modelling that is what makes a tenant boundary OBSERVABLE here at all:
  // without it the `companyId` in each where clause does all the work, and
  // these tests pass just as happily against a service that opens no context
  // — which is the exact state they exist to catch.
  //
  // `railDevice.findUnique({ where: { tokenHash } })` in ingestByToken is the
  // deliberate exception: a device looks ITSELF up by its ingest token before
  // any tenant is known, and `companyId` is a column on the row it returns.
  // Guarding it would break the code being proven correct, so the guard is
  // bypassed for that one read below.
  const g = guardTables({ railTelemetryAlert: alerts, railDevice: devices, railTelemetryPoint: points });
  const prisma = {
    $transaction: async (fn: any) => fn(prisma),
    withTenant: g.withTenant,
    scoped: g.scoped,
    railTelemetryAlert: g.guarded.railTelemetryAlert,
    railDevice: g.guarded.railDevice,
    railTelemetryPoint: g.guarded.railTelemetryPoint,
  };
  const billing = { hasFeature: jest.fn().mockResolvedValue(true) };
  const audit = { record: jest.fn().mockResolvedValue('audit-1') };
  const outbox = { enqueue: jest.fn().mockResolvedValue('ob1') };
  const svc = new RailTelemetryService(prisma as any, billing as any, audit as any, outbox as any);

  const seedAlert = (over: Record<string, any> = {}) =>
    alerts.seed({ companyId: 'A', kind: 'GEOFENCE', status: 'OPEN', ...over });

  return {
    svc, prisma, alerts, devices, points, billing, audit, outbox, seedAlert,
    ops: g.ops, tenants: g.tenants, bypass: g.bypass,
  };
}

afterEach(() => jest.restoreAllMocks());

describe('alert transitions', () => {
  it('moves an open alert to acknowledged', async () => {
    const { svc, alerts, seedAlert } = make();
    const a = seedAlert({ status: 'OPEN' });

    await svc.acknowledgeAlert('A', a.id, MANAGER, 'looking into it');

    expect(alerts.rows.find((r: any) => r.id === a.id)!.status).toBe('ACKNOWLEDGED');
  });

  it('constrains the write on the status it read, not on the id alone', async () => {
    const { svc, prisma, seedAlert } = make();
    const a = seedAlert({ status: 'OPEN' });

    await svc.acknowledgeAlert('A', a.id, MANAGER);

    const call = prisma.railTelemetryAlert.updateMany.mock.calls[0][0];
    expect(call.where).toMatchObject({ id: a.id, companyId: 'A', status: 'OPEN' });
  });

  it('emits no event when another controller acknowledged it first', async () => {
    const { svc, prisma, alerts, seedAlert, outbox, audit } = make();
    const a = seedAlert({ status: 'OPEN' });

    // The other controller's ack lands AFTER our guard read, which is the
    // window the compare-and-set exists for. The read now happens inside the
    // context, so the race has to be injected on the read rather than on
    // withTenant — under READ COMMITTED, the updateMany that follows still
    // sees the other transaction's commit, and matches nothing.
    // The double hands `prisma` back out of withTenant, so the client the
    // service reads through IS this object. Grabbing the method and then
    // spyOn-ing it would just recurse — the mock is the same object — so the
    // real implementation has to be lifted off it first.
    const realFind = (prisma.railTelemetryAlert.findFirst as jest.Mock).getMockImplementation()!;
    (prisma.railTelemetryAlert.findFirst as jest.Mock).mockImplementation(async (...args: any[]) => {
      const row = await realFind(...args);
      alerts.rows.find((r: any) => r.id === a.id)!.status = 'ACKNOWLEDGED';
      return row;
    });

    await expect(svc.acknowledgeAlert('A', a.id, MANAGER)).rejects.toThrow(ConflictException);

    expect(outbox.enqueue).not.toHaveBeenCalled();
    // No audit entry either: nobody acknowledged this alert twice.
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('emits exactly one event on a clean acknowledgement', async () => {
    const { svc, seedAlert, outbox } = make();
    const a = seedAlert({ status: 'OPEN' });

    await svc.acknowledgeAlert('A', a.id, MANAGER);

    expect(outbox.enqueue).toHaveBeenCalledTimes(1);
    expect(outbox.enqueue.mock.calls[0][2]).toBe('rail.telemetry.alert_updated');
  });

  it('resolves from acknowledged', async () => {
    const { svc, alerts, seedAlert } = make();
    const a = seedAlert({ status: 'ACKNOWLEDGED' });

    await svc.resolveAlert('A', a.id, MANAGER, 'closed out');

    expect(alerts.rows.find((r: any) => r.id === a.id)!.status).toBe('RESOLVED');
  });

  describe('device status changes', () => {
    it('claims the status it read when the change is published', async () => {
      const { svc, prisma, devices } = make();
      const d = devices.seed({ companyId: 'A', deviceCode: 'DEV-1', status: 'ACTIVE', kind: 'GPS' });

      await svc.updateDevice('A', d.id, { status: 'MAINTENANCE' } as any, MANAGER);

      const call = prisma.railDevice.updateMany.mock.calls[0][0];
      expect(call.where).toMatchObject({ id: d.id, companyId: 'A', status: 'ACTIVE' });
    });

    it('emits no event when another operator changed the status first', async () => {
      const { svc, prisma, devices, outbox } = make();
      const d = devices.seed({ companyId: 'A', deviceCode: 'DEV-1', status: 'ACTIVE', kind: 'GPS' });

      // Same window as the alert case above: the other operator's change
      // lands after our guard read and before our compare-and-set, so the
      // update matches nothing and no event is published.
      const realFind = (prisma.railDevice.findFirst as jest.Mock).getMockImplementation()!;
      (prisma.railDevice.findFirst as jest.Mock).mockImplementation(async (...args: any[]) => {
        const row = await realFind(...args);
        devices.rows.find((r: any) => r.id === d.id)!.status = 'RETIRED';
        return row;
      });

      await expect(
        svc.updateDevice('A', d.id, { status: 'MAINTENANCE' } as any, MANAGER),
      ).rejects.toThrow(ConflictException);

      // The tracker must not be told the device moved to a state it never
      // settled in.
      expect(outbox.enqueue).not.toHaveBeenCalled();
    });

    it('emits exactly one event on a clean status change', async () => {
      const { svc, devices, outbox } = make();
      const d = devices.seed({ companyId: 'A', deviceCode: 'DEV-1', status: 'ACTIVE', kind: 'GPS' });

      await svc.updateDevice('A', d.id, { status: 'MAINTENANCE' } as any, MANAGER);

      expect(outbox.enqueue).toHaveBeenCalledTimes(1);
      expect(outbox.enqueue.mock.calls[0][2]).toBe('rail.telemetry.device_status_changed');
    });

    it('does not emit an event when the status is unchanged', async () => {
      const { svc, devices, outbox } = make();
      const d = devices.seed({ companyId: 'A', deviceCode: 'DEV-1', status: 'ACTIVE', kind: 'GPS' });

      await svc.updateDevice('A', d.id, { status: 'ACTIVE' } as any, MANAGER);

      expect(outbox.enqueue).not.toHaveBeenCalled();
    });
  });

  it('will not touch another tenant’s alert', async () => {
    const { svc, seedAlert } = make();
    const a = seedAlert({ companyId: 'B', status: 'OPEN' });

    await expect(svc.acknowledgeAlert('A', a.id, MANAGER)).rejects.toThrow(NotFoundException);
  });
});

describe('RailTelemetryService tenant isolation', () => {
  /**
   * The aggregate. One query can be scoped by accident; the whole service
   * cannot — and with RLS simulated in the double, a query made with no
   * app.company_id set returns nothing, so a missing boundary shows up as
   * wrong answers rather than as a missing assertion.
   */
  it('leaves no tenant-table query outside a context, across every method', async () => {
    const { svc, devices, seedAlert, ops, tenants, bypass } = make();
    const a = seedAlert({ status: 'OPEN' });
    const d = devices.seed({
      companyId: 'A', deviceCode: 'DEV-1', status: 'ACTIVE', kind: 'GPS',
    });

    await svc.createDevice('A', { deviceCode: 'DEV-0', kind: 'GPS' } as any, MANAGER);
    await svc.listDevices('A');
    await svc.listAlerts('A');
    await svc.points('A', d.id, {});
    await svc.summary('A', d.id, 24);
    await svc.deviceOrThrow('A', d.id);
    await svc.ingestBulk('A', [{ deviceCode: 'DEV-1', lat: -26.2, lng: 28.0, recordedAt: new Date() }] as any, MANAGER);
    await svc.updateDevice('A', d.id, { label: 'Locomotive 12' } as any, MANAGER);
    await svc.rotateToken('A', d.id, MANAGER);
    await svc.acknowledgeAlert('A', a.id, MANAGER, 'on it');
    await svc.resolveAlert('A', a.id, MANAGER, 'closed');
    // The pre-tenant token lookup is the one deliberate escape, and it is
    // recorded as such rather than simply going unguarded. A FRESH device is
    // seeded for it, because rotateToken above has already replaced DEV-1's
    // credential — its old hash no longer resolves to anything.
    devices.seed({
      companyId: 'A', deviceCode: 'DEV-2', status: 'ACTIVE', kind: 'GPS', tokenHash: '1a7674eb4ee78df7e1ac439a93c3fa8e3c945784d4dec9fd8e3011738b2f1d62',
    });
    await bypass('railDevice', 'findUnique', () => svc.ingestByToken('tok', [
      { lat: -26.2, lng: 28.0, recordedAt: new Date() } as any,
    ]));

    expect(ops.length).toBeGreaterThan(0);
    expect(ops.every((o) => o.inTenant)).toBe(true);
    expect(tenants.every((t) => t === 'A' || t === null)).toBe(true);
  });

  it('refuses an empty tenant rather than matching every company', async () => {
    // A boundary that cannot establish a tenant must fail, never quietly
    // proceed with isolation switched off.
    const { svc, tenants } = make();
    await expect(svc.listDevices('')).rejects.toThrow(/non-empty companyId/);
    await expect(svc.listAlerts('')).rejects.toThrow(/non-empty companyId/);
    expect(tenants).toEqual([]);
  });

  it('will not read another tenant\'s device through a scoped method', async () => {
    // Behaviour, not argument-matching: tenant B's device really is invisible
    // to tenant A's calls, because the context denies it at the row level.
    const { svc, devices } = make();
    const theirs = devices.seed({ companyId: 'B', deviceCode: 'DEV-B', status: 'ACTIVE', kind: 'GPS' });

    await expect(svc.deviceOrThrow('A', theirs.id)).rejects.toThrow(NotFoundException);
    await expect(svc.points('A', theirs.id, {})).rejects.toThrow(NotFoundException);
    await expect(svc.summary('A', theirs.id, 24)).rejects.toThrow(NotFoundException);
  });
});

describe('device token ingest', () => {
  it('scopes everything after the token lookup to the company the token named', async () => {
    // The lookup itself has no tenant to set; the ingest it authorises does,
    // and that is where the isolation actually lives.
    const { svc, devices, bypass, tenants } = make();
    devices.seed({ companyId: 'A', deviceCode: 'DEV-1', status: 'ACTIVE', kind: 'GPS', tokenHash: '1a7674eb4ee78df7e1ac439a93c3fa8e3c945784d4dec9fd8e3011738b2f1d62' });

    await bypass('railDevice', 'findUnique', () => svc.ingestByToken('tok', [
      { lat: -26.2, lng: 28.0, recordedAt: new Date() } as any,
    ]));

    expect(tenants).toEqual(['A']);
  });

  it('refuses an unknown token', async () => {
    const { svc, bypass } = make();
    await bypass('railDevice', 'findUnique', async () => {
      await expect(svc.ingestByToken('not-a-token', [])).rejects.toThrow(/Unknown device token/);
    });
  });

  it('refuses ingest from a device that is not active', async () => {
    const { svc, devices, bypass } = make();
    devices.seed({ companyId: 'A', deviceCode: 'DEV-9', status: 'RETIRED', kind: 'GPS', tokenHash: '1a7674eb4ee78df7e1ac439a93c3fa8e3c945784d4dec9fd8e3011738b2f1d62' });
    await bypass('railDevice', 'findUnique', async () => {
      await expect(svc.ingestByToken('tok', [])).rejects.toThrow(/ingest refused/);
    });
  });
});

describe('device registry', () => {
  const dto = (over: Record<string, any> = {}) => ({ deviceCode: 'DEV-1', kind: 'GPS', ...over });

  it('registers a device inside a tenant context and returns the token once', async () => {
    const { svc, devices, outbox, tenants, ops } = make();
    const { device: created, ingestToken } = await svc.createDevice('A', dto() as any, MANAGER);

    expect(devices.rows).toHaveLength(1);
    expect(devices.rows[0].companyId).toBe('A');
    expect(devices.rows[0].deviceCode).toBe('DEV-1');
    // The row stores only the hash: the plaintext exists in this one return
    // value and nowhere else, so a leaked database does not leak credentials.
    expect(devices.rows[0].tokenHash).not.toBe(ingestToken);
    expect(ingestToken).toBeTruthy();
    expect(tenants).toEqual(['A']);
    expect(ops.every((o) => o.inTenant)).toBe(true);
    expect(outbox.enqueue).toHaveBeenCalledTimes(1);
    expect(created.deviceCode).toBe('DEV-1');
  });

  it('refuses a duplicate device code on the same tenant', async () => {
    // The unique key is (companyId, deviceCode), so the same code on a
    // different tenant is fine — which is the whole point of it being
    // compound rather than global.
    const { svc } = make([['companyId', 'deviceCode']]);
    await svc.createDevice('A', dto() as any, MANAGER);
    await expect(svc.createDevice('A', dto() as any, MANAGER))
      .rejects.toThrow(/already exists on this tenant/);
  });

  it('allows the same device code on a different tenant', async () => {
    const { svc, devices } = make([['companyId', 'deviceCode']]);
    await svc.createDevice('A', dto() as any, MANAGER);
    await expect(svc.createDevice('B', dto() as any, MANAGER)).resolves.toBeTruthy();
    expect(devices.rows.filter((r: any) => r.companyId === 'B')).toHaveLength(1);
  });
});
