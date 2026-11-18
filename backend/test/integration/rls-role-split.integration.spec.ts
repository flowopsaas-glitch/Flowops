/**
 * Phase 2 RLS role-split verification against real PostgreSQL.
 *
 * Proves the complete runtime split designed in `scripts/rls-roles.sql` and
 * `src/prisma/platform-prisma.service.ts`:
 *   1. `scripts/rls-roles.sql` converges idempotently on PostgreSQL and
 *      provisions `flowops_app` (`app.rls_strict = 'on'`, NOSUPERUSER NOBYPASSRLS)
 *      and `flowops_platform` (`app.rls_strict = 'off'`, NOSUPERUSER NOBYPASSRLS).
 *   2. `PlatformPrismaService` accepts `flowops_platform` and fails closed on
 *      boot if pointed at a role with `app.rls_strict = 'on'`.
 *   3. `flowops_app` rejects bare tenant reads/writes at PostgreSQL RLS level
 *      and enforces strict cross-tenant isolation inside `withTenant()`.
 *   4. `RailNetworkService` shared presets (`companyId IS NULL`) remain readable
 *      under `flowops_app` (`app_tenant_guard_shared`), while another tenant's
 *      custom network stays hidden.
 *   5. Joined queries (`CodService.getWallet` over `driver_wallets -> drivers`)
 *      work inside `withTenant()` on `flowops_app` and return NotFound cross-tenant.
 *   6. `flowops_platform` handles pre-tenant lookups (`BookingPortalLinkResolver`)
 *      and cross-tenant sweeps (`OutboxService.drain()`), yet STILL enforces
 *      RLS isolation whenever `app.company_id` is set.
 *
 * Prerequisites (CI provides both):
 *   1. `npx prisma generate`
 *   2. A PostgreSQL database (`resolveIntegrationDatabaseUrl()`)
 */

import { NotFoundException } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import { Client } from 'pg';
import { BookingPortalLinkResolver } from '../../src/booking-portal/booking-portal-link.resolver';
import { CodService } from '../../src/cod/cod.service';
import { PlatformPrismaService } from '../../src/prisma/platform-prisma.service';
import { RailNetworkService } from '../../src/rail/rail-network.service';
import { OutboxService } from '../../src/webhooks/outbox.service';
import { seedTenant, truncateAll } from './support/db';
import { resolveIntegrationDatabaseUrl } from './support/env';
import {
  createIntegrationClientForUrl,
  createIntegrationDatabase,
  nativeEngineFile,
  type IntegrationDatabase,
} from './support/prisma-client';

jest.setTimeout(90_000);

const APP_PASSWORD = 'flowops_app_integration_pw';
const PLATFORM_PASSWORD = 'flowops_platform_integration_pw';

function buildRoleUrl(baseUrl: string, username: string, password: string): string {
  const parsed = new URL(baseUrl);
  parsed.username = username;
  parsed.password = password;
  return parsed.toString();
}

function loadRlsRolesSql(): string {
  const sqlPath = path.resolve(__dirname, '../../scripts/rls-roles.sql');
  const raw = fs.readFileSync(sqlPath, 'utf8');
  return raw
    .split(/\r?\n/)
    .filter((line) => !line.trimStart().startsWith('\\'))
    .join('\n');
}

describe('Phase 2 RLS role split (PostgreSQL)', () => {
  let adminDb: IntegrationDatabase;
  let appDb: IntegrationDatabase;
  let platformDb: IntegrationDatabase;
  let appUrl: string;
  let platformUrl: string;
  let originalPlatformUrl: string | undefined;

  beforeAll(async () => {
    originalPlatformUrl = process.env.PLATFORM_DATABASE_URL;
    const adminUrl = resolveIntegrationDatabaseUrl();
    adminDb = await createIntegrationDatabase();

    const rlsRolesSql = loadRlsRolesSql();
    const pgAdmin = new Client({ connectionString: adminUrl });
    await pgAdmin.connect();
    try {
      // Apply twice to prove scripts/rls-roles.sql converges idempotently.
      await pgAdmin.query(rlsRolesSql);
      await pgAdmin.query(rlsRolesSql);

      await pgAdmin.query(`ALTER ROLE flowops_app WITH PASSWORD '${APP_PASSWORD}'`);
      await pgAdmin.query(`ALTER ROLE flowops_platform WITH PASSWORD '${PLATFORM_PASSWORD}'`);
    } finally {
      await pgAdmin.end();
    }

    appUrl = buildRoleUrl(adminUrl, 'flowops_app', APP_PASSWORD);
    platformUrl = buildRoleUrl(adminUrl, 'flowops_platform', PLATFORM_PASSWORD);
    appDb = await createIntegrationClientForUrl(appUrl);
    platformDb = await createIntegrationClientForUrl(platformUrl);
  });

  beforeEach(async () => {
    await truncateAll(adminDb.prisma);
  });

  afterAll(async () => {
    if (originalPlatformUrl === undefined) {
      delete process.env.PLATFORM_DATABASE_URL;
    } else {
      process.env.PLATFORM_DATABASE_URL = originalPlatformUrl;
    }
    await appDb?.shutdown();
    await platformDb?.shutdown();
    await adminDb?.shutdown();
  });

  it('provisions flowops_app (strict=on) and flowops_platform (strict=off) without superuser/bypassrls', async () => {
    const roles = await adminDb.prisma.$queryRaw<
      Array<{
        rolname: string;
        rolsuper: boolean;
        rolbypassrls: boolean;
        rolcreatedb: boolean;
        rolcreaterole: boolean;
        setting: string[] | null;
      }>
    >`
      SELECT r.rolname::text AS rolname,
             r.rolsuper,
             r.rolbypassrls,
             r.rolcreatedb,
             r.rolcreaterole,
             s.setconfig::text[] AS setting
        FROM pg_roles r
        LEFT JOIN pg_db_role_setting s ON s.setrole = r.oid AND s.setdatabase = 0
       WHERE r.rolname IN ('flowops_app', 'flowops_platform')
       ORDER BY r.rolname ASC
    `;

    expect(roles).toHaveLength(2);
    expect(roles[0]).toMatchObject({
      rolname: 'flowops_app',
      rolsuper: false,
      rolbypassrls: false,
      rolcreatedb: false,
      rolcreaterole: false,
    });
    expect(roles[0].setting).toEqual(expect.arrayContaining(['app.rls_strict=on']));

    expect(roles[1]).toMatchObject({
      rolname: 'flowops_platform',
      rolsuper: false,
      rolbypassrls: false,
      rolcreatedb: false,
      rolcreaterole: false,
    });
    expect(roles[1].setting).toEqual(expect.arrayContaining(['app.rls_strict=off']));

    const appSession = await appDb.prisma.$queryRaw<
      Array<{ current_user: string; strict: string | null }>
    >`SELECT current_user::text AS current_user, current_setting('app.rls_strict', true) AS strict`;
    expect(appSession[0]).toEqual({ current_user: 'flowops_app', strict: 'on' });

    const platformSession = await platformDb.prisma.$queryRaw<
      Array<{ current_user: string; strict: string | null }>
    >`SELECT current_user::text AS current_user, current_setting('app.rls_strict', true) AS strict`;
    expect(platformSession[0]).toEqual({ current_user: 'flowops_platform', strict: 'off' });
  });

  it('PlatformPrismaService boots cleanly on flowops_platform and fails closed on app.rls_strict=on', async () => {
    if (!nativeEngineFile()) {
      // PlatformPrismaService instantiates native PrismaClient directly; offline wasm mode skips binary launch.
      return;
    }

    process.env.PLATFORM_DATABASE_URL = platformUrl;
    const validPlatform = new PlatformPrismaService();
    try {
      await expect(validPlatform.onModuleInit()).resolves.toBeUndefined();
    } finally {
      await validPlatform.onModuleDestroy().catch(() => undefined);
    }

    process.env.PLATFORM_DATABASE_URL = appUrl;
    const misconfiguredPlatform = new PlatformPrismaService();
    try {
      await expect(misconfiguredPlatform.onModuleInit()).rejects.toThrow(/app\.rls_strict/i);
    } finally {
      await misconfiguredPlatform.$disconnect().catch(() => undefined);
    }
  });

  it('enforces strict cross-tenant isolation on flowops_app and fails closed for bare queries', async () => {
    const tenantA = await seedTenant(adminDb.prisma, 'Alpha Freight');
    const tenantB = await seedTenant(adminDb.prisma, 'Bravo Haulage');

    const [wbA, wbB] = await Promise.all([
      adminDb.prisma.waybill.create({
        data: {
          trackingNumber: 'WB-ALPHA-001',
          senderName: 'Alpha Sender',
          senderPhone: '+27110000001',
          senderAddress: '1 Alpha Rd, Johannesburg',
          recipientName: 'Alpha Recipient',
          recipientPhone: '+27110000002',
          recipientAddress: '2 Alpha Ave, Pretoria',
          companyId: tenantA.companyId,
        },
      }),
      adminDb.prisma.waybill.create({
        data: {
          trackingNumber: 'WB-BRAVO-001',
          senderName: 'Bravo Sender',
          senderPhone: '+27210000001',
          senderAddress: '1 Bravo Rd, Cape Town',
          recipientName: 'Bravo Recipient',
          recipientPhone: '+27210000002',
          recipientAddress: '2 Bravo Ave, Stellenbosch',
          companyId: tenantB.companyId,
        },
      }),
    ]);

    // Bare flowops_app read fails closed: sees 0 tenant rows.
    const bareReads = await appDb.prisma.waybill.findMany();
    expect(bareReads).toEqual([]);

    // Bare flowops_app write fails closed at PostgreSQL WITH CHECK policy.
    await expect(
      appDb.prisma.waybill.create({
        data: {
          trackingNumber: 'WB-BARE-REJECTED',
          senderName: 'Bare Sender',
          senderPhone: '+27110000003',
          senderAddress: '3 Bare St',
          recipientName: 'Bare Recipient',
          recipientPhone: '+27110000004',
          recipientAddress: '4 Bare St',
          companyId: tenantA.companyId,
        },
      }),
    ).rejects.toThrow();

    // Scoped flowops_app transaction sees ONLY its tenant's rows even without a WHERE filter.
    const scopedReads = await appDb.prisma.withTenant(tenantA.companyId, (tx) =>
      tx.waybill.findMany({ orderBy: { trackingNumber: 'asc' } }),
    );
    expect(scopedReads.map((w) => w.id)).toEqual([wbA.id]);

    // Even direct primary-key lookup of Tenant B fails inside Tenant A context.
    const crossTenantById = await appDb.prisma.withTenant(tenantA.companyId, (tx) =>
      tx.waybill.findUnique({ where: { id: wbB.id } }),
    );
    expect(crossTenantById).toBeNull();
  });

  it('keeps companyId IS NULL shared rail presets accessible under strict flowops_app while isolating tenant networks', async () => {
    const tenantA = await seedTenant(adminDb.prisma, 'Rail Alpha');
    const tenantB = await seedTenant(adminDb.prisma, 'Rail Bravo');

    await adminDb.prisma.railNetwork.createMany({
      data: [
        { code: 'shared-transnet', name: 'Transnet Freight Rail', companyId: null, isDefault: true },
        { code: 'alpha-private', name: 'Alpha Private Siding', companyId: tenantA.companyId, isDefault: true },
        { code: 'bravo-private', name: 'Bravo Private Siding', companyId: tenantB.companyId, isDefault: true },
      ],
    });

    // Bare appDb (app.company_id unset) still exposes only the shared preset.
    const bareVisible = await appDb.prisma.railNetwork.findMany({ orderBy: { code: 'asc' } });
    expect(bareVisible.map((n) => n.code)).toEqual(['shared-transnet']);

    const railNetworkService = new RailNetworkService(appDb.prisma as any);
    const presetDefault = await railNetworkService.defaultNetwork(undefined);
    expect(presetDefault?.code).toBe('shared-transnet');

    const tenantADefault = await railNetworkService.defaultNetwork(tenantA.companyId);
    expect(tenantADefault?.code).toBe('alpha-private');

    const scopedListA = await appDb.prisma.withTenant(tenantA.companyId, (tx) =>
      tx.railNetwork.findMany({ orderBy: { code: 'asc' } }),
    );
    expect(scopedListA.map((n) => n.code)).toEqual(['alpha-private', 'shared-transnet']);
  });

  it('supports joined wallet queries in CodService inside withTenant under flowops_app and blocks cross-tenant access', async () => {
    const tenantA = await seedTenant(adminDb.prisma, 'Cash Alpha');
    const tenantB = await seedTenant(adminDb.prisma, 'Cash Bravo');

    const driverA = await adminDb.prisma.driver.create({
      data: { name: 'Driver Alpha', phone: '+27821111111', companyId: tenantA.companyId },
    });
    const driverB = await adminDb.prisma.driver.create({
      data: { name: 'Driver Bravo', phone: '+27822222222', companyId: tenantB.companyId },
    });

    await adminDb.prisma.driverWallet.create({
      data: { driverId: driverA.id, balance: 450, totalCollected: 450 },
    });
    await adminDb.prisma.driverWallet.create({
      data: { driverId: driverB.id, balance: 999, totalCollected: 999 },
    });

    const codService = new CodService(
      appDb.prisma as any,
      { notifyWaybillStatus: jest.fn() } as any,
      { emitShipmentUpdate: jest.fn() } as any,
      {} as any,
    );

    const walletsA = await codService.listWallets(tenantA.companyId);
    expect(walletsA).toHaveLength(1);
    expect(walletsA[0].driverId).toBe(driverA.id);
    expect(walletsA[0].balance).toBe(450);

    const ownWallet = await codService.getWallet(driverA.id, tenantA.companyId);
    expect(ownWallet.driverId).toBe(driverA.id);

    await expect(codService.getWallet(driverB.id, tenantA.companyId)).rejects.toThrow(
      NotFoundException,
    );
  });

  it('uses flowops_platform for pre-tenant resolution and OutboxService cross-tenant drain while still obeying RLS when app.company_id is set', async () => {
    const tenantA = await seedTenant(adminDb.prisma, 'Portal Alpha');
    const tenantB = await seedTenant(adminDb.prisma, 'Portal Bravo');

    await adminDb.prisma.bookingPortalLink.create({
      data: { token: 'portal-tok-alpha', label: 'Alpha Desk', companyId: tenantA.companyId },
    });
    await adminDb.prisma.waybill.createMany({
      data: [
        {
          trackingNumber: 'WB-OUTBOX-A',
          senderName: 'A',
          senderPhone: '+27110000010',
          senderAddress: 'Addr A',
          recipientName: 'Rec A',
          recipientPhone: '+27110000011',
          recipientAddress: 'Rec Addr A',
          companyId: tenantA.companyId,
        },
        {
          trackingNumber: 'WB-OUTBOX-B',
          senderName: 'B',
          senderPhone: '+27110000020',
          senderAddress: 'Addr B',
          recipientName: 'Rec B',
          recipientPhone: '+27110000021',
          recipientAddress: 'Rec Addr B',
          companyId: tenantB.companyId,
        },
      ],
    });

    // Without platform connection, flowops_app cannot resolve a booking link before tenant is known.
    expect(
      await appDb.prisma.bookingPortalLink.findUnique({ where: { token: 'portal-tok-alpha' } }),
    ).toBeNull();

    // With PlatformPrismaService role (flowops_platform), BookingPortalLinkResolver succeeds.
    const resolver = new BookingPortalLinkResolver(
      appDb.prisma as any,
      platformDb.prisma as any,
    );
    const resolved = await resolver.resolveByToken('portal-tok-alpha');
    expect(resolved?.companyId).toBe(tenantA.companyId);
    expect(resolved?.company?.name).toBe('Portal Alpha');

    // Crucially, flowops_platform holds NO BYPASSRLS: setting app.company_id isolates it too.
    const platformScopedRows = await platformDb.prisma.withTenant(tenantA.companyId, (tx) =>
      tx.waybill.findMany(),
    );
    expect(platformScopedRows.map((w) => w.trackingNumber)).toEqual(['WB-OUTBOX-A']);

    // End-to-end OutboxService: enqueue via strict flowops_app -> sweep via flowops_platform -> claim & process via flowops_app.
    const dispatched: Array<{ companyId: string; event: string; data: unknown }> = [];
    const webhooksStub = {
      dispatch: jest.fn(async (companyId: string, event: string, data: unknown) => {
        dispatched.push({ companyId, event, data });
      }),
    };
    const cronLockStub = {
      run: async <T>(_key: string, _ttlMs: number, fn: () => Promise<T>) => fn(),
    };

    const outbox = new OutboxService(
      appDb.prisma as any,
      webhooksStub as any,
      cronLockStub as any,
      platformDb.prisma as any,
    );

    const evtAId = await outbox.enqueue(null, tenantA.companyId, 'waybill.status_changed', {
      trackingNumber: 'WB-OUTBOX-A',
    });
    const evtBId = await outbox.enqueue(null, tenantB.companyId, 'waybill.status_changed', {
      trackingNumber: 'WB-OUTBOX-B',
    });
    expect(evtAId).toBeTruthy();
    expect(evtBId).toBeTruthy();

    await outbox.drain();

    expect(dispatched).toHaveLength(2);
    expect(dispatched.map((d) => d.companyId).sort()).toEqual(
      [tenantA.companyId, tenantB.companyId].sort(),
    );

    const persisted = await adminDb.prisma.outboxEvent.findMany({
      orderBy: { id: 'asc' },
    });
    expect(persisted.map((r) => r.status)).toEqual(['PROCESSED', 'PROCESSED']);
    expect(persisted.every((r) => r.attempts === 1 && r.processedAt !== null)).toBe(true);
  });
});
