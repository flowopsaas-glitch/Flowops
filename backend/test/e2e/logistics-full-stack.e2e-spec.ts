/**
 * Full-stack HTTP E2E suite against real NestJS AppModule + PostgreSQL 16 +
 * Redis + Phase 2 RLS role split (`flowops_app` strict='on', `flowops_platform`
 * strict='off') + RBAC_STRICT='true'.
 *
 * Proves the complete logistics chain over real TCP HTTP requests:
 *   1. Health & auth posture: /health 200, unauthenticated /api/v1/waybills 401.
 *   2. Real tenant user login (`POST /api/v1/auth/login`) and RBAC separation
 *      (`DISPATCH` denied `POST /api/v1/rate-cards` & `POST /api/v1/invoices`).
 *   3. Contract rate-card seeding + corridor/blanket quote ranking for
 *      `DISPATCH` (`POST /api/v1/rate-cards/calculate`).
 *   4. Waybill booking (`POST /api/v1/waybills`) -> Manifest loadability
 *      gate rejects `PENDING` (`400`) -> Hub intake (`AT_ORIGIN_HUB`) ->
 *      Manifest creation (`MAN-00001`) -> Linehaul receive (`AT_DESTINATION_HUB`).
 *   5. Driver login + tenant currency propagation (`ZAR` vs `USD`) across
 *      `POST /api/v1/driver-portal/login` and `GET /api/v1/driver-portal/me`.
 *   6. Driver custody & POD lifecycle:
 *      - Unassigned `DRIVER` blocked (`403`) on `GET /api/v1/waybills/:id`,
 *        `POST /api/v1/waybills/:id/deliver`, and `POST /api/v1/driver-portal/pod`.
 *      - Premature POD capture on an `AT_ORIGIN_HUB` parcel fails fast (`422`/`400`).
 *      - Assigned driver completes POD (`POST /api/v1/driver-portal/pod` and
 *        `POST /api/v1/waybills/:id/deliver`), updating Waybill + Shipment to
 *        `DELIVERED`; duplicate POD replay rejects with `409 Conflict`.
 *   7. COD cash collection (`POST /api/v1/cod/collect/:id`) & wallet balance.
 *   8. Invoicing (`GET /api/v1/invoices/unbilled-waybills` -> `POST /api/v1/invoices`
 *      -> `GET /api/v1/invoices/:id/print-html`).
 *   9. Strict cross-tenant isolation under `flowops_app` (`app.rls_strict='on'`).
 */

import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as bcrypt from 'bcrypt';
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { Client } from 'pg';
import { fetch as undiciFetch } from 'undici';
import { AppModule } from '../../src/app.module';
import { HttpExceptionFilter } from '../../src/common/filters/http-exception.filter';
import { GLOBAL_PREFIX_EXCLUDE } from '../../src/common/health/health-routes';
import { TransformInterceptor } from '../../src/common/interceptors/transform.interceptor';
import { truncateAll } from '../integration/support/db';
import { resolveIntegrationDatabaseUrl } from '../integration/support/env';
import {
  createIntegrationClientForUrl,
  type IntegrationDatabase,
} from '../integration/support/prisma-client';

jest.setTimeout(120_000);

const APP_PASSWORD = 'flowops_app_e2e_pw';
const PLATFORM_PASSWORD = 'flowops_platform_e2e_pw';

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

interface HttpResult<T = unknown> {
  status: number;
  text: string;
  json: T | null;
  data: T | null;
}

async function apiReq<T = any>(
  baseUrl: string,
  method: string,
  reqPath: string,
  opts: { token?: string; body?: unknown } = {},
): Promise<HttpResult<T>> {
  const headers: Record<string, string> = {
    'User-Agent': 'FlowOps-E2E/1.0',
  };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';

  const res = await undiciFetch(`${baseUrl}${reqPath}`, {
    method,
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  const data = json && typeof json === 'object' && 'data' in json ? json.data : json;
  return { status: res.status, text, json, data };
}

describe('Logistics full-stack HTTP E2E (AppModule + PostgreSQL 16 + RLS split)', () => {
  let adminDb: IntegrationDatabase;
  let app: INestApplication;
  let baseUrl = '';
  let originalDbUrl: string | undefined;
  let originalPlatformUrl: string | undefined;
  let originalRbacStrict: string | undefined;
  let originalJwtSecret: string | undefined;

  beforeAll(async () => {
    originalDbUrl = process.env.DATABASE_URL;
    originalPlatformUrl = process.env.PLATFORM_DATABASE_URL;
    originalRbacStrict = process.env.RBAC_STRICT;
    originalJwtSecret = process.env.JWT_SECRET;

    const adminUrl = resolveIntegrationDatabaseUrl();
    adminDb = await createIntegrationClientForUrl(adminUrl);

    const pgAdmin = new Client({ connectionString: adminUrl });
    await pgAdmin.connect();
    try {
      const sql = loadRlsRolesSql();
      await pgAdmin.query(sql);
      await pgAdmin.query(`ALTER ROLE flowops_app WITH PASSWORD '${APP_PASSWORD}'`);
      await pgAdmin.query(`ALTER ROLE flowops_platform WITH PASSWORD '${PLATFORM_PASSWORD}'`);
    } finally {
      await pgAdmin.end();
    }

    const appUrl = buildRoleUrl(adminUrl, 'flowops_app', APP_PASSWORD);
    const platformUrl = buildRoleUrl(adminUrl, 'flowops_platform', PLATFORM_PASSWORD);

    process.env.DATABASE_URL = appUrl;
    process.env.PLATFORM_DATABASE_URL = platformUrl;
    process.env.RBAC_STRICT = 'true';
    if (!process.env.JWT_SECRET) {
      process.env.JWT_SECRET = 'e2e-test-jwt-secret-0123456789abcdef0123';
    }

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        transform: true,
        forbidNonWhitelisted: false,
        transformOptions: { enableImplicitConversion: true },
      }),
    );
    app.useGlobalFilters(new HttpExceptionFilter());
    app.useGlobalInterceptors(new TransformInterceptor());
    app.setGlobalPrefix('api/v1', {
      exclude: [...GLOBAL_PREFIX_EXCLUDE],
    });

    await app.listen(0, '127.0.0.1');
    const rawUrl = await app.getUrl();
    baseUrl = rawUrl.replace('[::1]', '127.0.0.1');
  });

  beforeEach(async () => {
    await truncateAll(adminDb.prisma);
  });

  afterAll(async () => {
    await app?.close();
    await adminDb?.shutdown();
    if (originalDbUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalDbUrl;
    if (originalPlatformUrl === undefined) delete process.env.PLATFORM_DATABASE_URL;
    else process.env.PLATFORM_DATABASE_URL = originalPlatformUrl;
    if (originalRbacStrict === undefined) delete process.env.RBAC_STRICT;
    else process.env.RBAC_STRICT = originalRbacStrict;
    if (originalJwtSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = originalJwtSecret;
  });

  it('executes full logistics lifecycle over HTTP with RLS isolation, custody gates, currency propagation, COD & invoicing', async () => {
    const pwHash = await bcrypt.hash('FlowOpsE2E!2026', 4);
    const pinHash = await bcrypt.hash('4242', 4);
    const nextYear = new Date(Date.now() + 365 * 86_400_000);

    // Seed Tenant A (ZAR) & Tenant B (USD) via admin client
    const companyA = await adminDb.prisma.company.create({
      data: { name: 'Alpha Freight ZAR', plan: 'enterprise', currency: 'ZAR', isActive: true },
    });
    const companyB = await adminDb.prisma.company.create({
      data: { name: 'Beta Cargo USD', plan: 'enterprise', currency: 'USD', isActive: true },
    });

    const branchA = await adminDb.prisma.branch.create({
      data: { name: 'Cape Town Hub', address: '1 Harbour Rd, Cape Town', companyId: companyA.id },
    });

    await adminDb.prisma.user.create({
      data: {
        email: 'admin-a@alpha.test',
        passwordHash: pwHash,
        name: 'Alpha Admin',
        role: 'ADMIN',
        emailVerified: true,
        companyId: companyA.id,
      },
    });
    await adminDb.prisma.user.create({
      data: {
        email: 'dispatch-a@alpha.test',
        passwordHash: pwHash,
        name: 'Alpha Dispatch',
        role: 'DISPATCH',
        emailVerified: true,
        companyId: companyA.id,
      },
    });
    const driverUserA1 = await adminDb.prisma.user.create({
      data: {
        email: 'driver-a1@alpha.test',
        passwordHash: pwHash,
        name: 'Sipho Driver',
        role: 'DRIVER',
        emailVerified: true,
        companyId: companyA.id,
      },
    });
    const driverUserA2 = await adminDb.prisma.user.create({
      data: {
        email: 'driver-a2@alpha.test',
        passwordHash: pwHash,
        name: 'Thabo OtherDriver',
        role: 'DRIVER',
        emailVerified: true,
        companyId: companyA.id,
      },
    });
    await adminDb.prisma.user.create({
      data: {
        email: 'admin-b@beta.test',
        passwordHash: pwHash,
        name: 'Beta Admin',
        role: 'ADMIN',
        emailVerified: true,
        companyId: companyB.id,
      },
    });

    const driverA1 = await adminDb.prisma.driver.create({
      data: {
        name: 'Sipho Driver',
        phone: '+27821112233',
        vehicleType: 'van',
        vehicleReg: 'CA-101-GP',
        status: 'AVAILABLE',
        isActive: true,
        driverPin: pinHash,
        userId: driverUserA1.id,
        companyId: companyA.id,
        currentKm: 12_000,
        nextServiceKm: 40_000,
        nextServiceDate: nextYear,
        licenseExpiry: nextYear,
        insuranceExpiry: nextYear,
        backgroundCheckExpiry: nextYear,
      },
    });
    const driverA2 = await adminDb.prisma.driver.create({
      data: {
        name: 'Thabo OtherDriver',
        phone: '+27824445566',
        vehicleType: 'van',
        vehicleReg: 'CA-202-GP',
        status: 'AVAILABLE',
        isActive: true,
        driverPin: pinHash,
        userId: driverUserA2.id,
        companyId: companyA.id,
        currentKm: 15_000,
        nextServiceKm: 45_000,
        nextServiceDate: nextYear,
        licenseExpiry: nextYear,
        insuranceExpiry: nextYear,
        backgroundCheckExpiry: nextYear,
      },
    });
    expect(driverA2.id).not.toBe(driverA1.id);
    await adminDb.prisma.driver.create({
      data: {
        name: 'Grace BetaDriver',
        phone: '+27827778899',
        vehicleType: 'van',
        vehicleReg: 'US-777-NY',
        status: 'AVAILABLE',
        isActive: true,
        driverPin: pinHash,
        companyId: companyB.id,
        currentKm: 8_000,
        nextServiceKm: 30_000,
        nextServiceDate: nextYear,
        licenseExpiry: nextYear,
        insuranceExpiry: nextYear,
        backgroundCheckExpiry: nextYear,
      },
    });

    // 1. Health & Unauthenticated Check
    const health = await apiReq(baseUrl, 'GET', '/health');
    expect(health.status).toBe(200);
    const unauth = await apiReq(baseUrl, 'GET', '/api/v1/waybills');
    expect(unauth.status).toBe(401);

    // 2. Real User & Driver Logins (PlatformPrismaService lookup -> PrismaService session update)
    const loginAdminA = await apiReq(baseUrl, 'POST', '/api/v1/auth/login', {
      body: { email: 'admin-a@alpha.test', password: 'FlowOpsE2E!2026' },
    });
    expect(loginAdminA.status).toBe(200);
    const adminAToken = loginAdminA.data.access_token as string;

    const loginDispatchA = await apiReq(baseUrl, 'POST', '/api/v1/auth/login', {
      body: { email: 'dispatch-a@alpha.test', password: 'FlowOpsE2E!2026' },
    });
    expect(loginDispatchA.status).toBe(200);
    const dispatchAToken = loginDispatchA.data.access_token as string;

    const loginDriverUserA1 = await apiReq(baseUrl, 'POST', '/api/v1/auth/login', {
      body: { email: 'driver-a1@alpha.test', password: 'FlowOpsE2E!2026' },
    });
    expect(loginDriverUserA1.status).toBe(200);
    const driverUserA1Token = loginDriverUserA1.data.access_token as string;

    const loginDriverUserA2 = await apiReq(baseUrl, 'POST', '/api/v1/auth/login', {
      body: { email: 'driver-a2@alpha.test', password: 'FlowOpsE2E!2026' },
    });
    expect(loginDriverUserA2.status).toBe(200);
    const driverUserA2Token = loginDriverUserA2.data.access_token as string;

    const loginAdminB = await apiReq(baseUrl, 'POST', '/api/v1/auth/login', {
      body: { email: 'admin-b@beta.test', password: 'FlowOpsE2E!2026' },
    });
    expect(loginAdminB.status).toBe(200);
    const adminBToken = loginAdminB.data.access_token as string;

    // Driver portal logins + currency propagation
    const portalLoginA1 = await apiReq(baseUrl, 'POST', '/api/v1/driver-portal/login', {
      body: { phone: '0821112233', pin: '4242' },
    });
    expect([200, 201]).toContain(portalLoginA1.status);
    expect(portalLoginA1.data.driver.currency).toBe('ZAR');
    const portalA1Token = portalLoginA1.data.access_token as string;

    const portalLoginA2 = await apiReq(baseUrl, 'POST', '/api/v1/driver-portal/login', {
      body: { phone: '0824445566', pin: '4242' },
    });
    expect([200, 201]).toContain(portalLoginA2.status);
    const portalA2Token = portalLoginA2.data.access_token as string;

    const portalLoginB = await apiReq(baseUrl, 'POST', '/api/v1/driver-portal/login', {
      body: { phone: '0827778899', pin: '4242' },
    });
    expect([200, 201]).toContain(portalLoginB.status);
    expect(portalLoginB.data.driver.currency).toBe('USD');
    const portalBToken = portalLoginB.data.access_token as string;

    const meB = await apiReq(baseUrl, 'GET', '/api/v1/driver-portal/me', { token: portalBToken });
    expect(meB.status).toBe(200);
    expect(meB.data).toMatchObject({ companyName: 'Beta Cargo USD', currency: 'USD' });

    // 3. Rate Cards RBAC + Contract Corridor Calculation
    const dispatchCreateCard = await apiReq(baseUrl, 'POST', '/api/v1/rate-cards', {
      token: dispatchAToken,
      body: { name: 'UNAUTHORIZED', basePrice: 50 },
    });
    expect(dispatchCreateCard.status).toBe(403);

    const blanketCard = await apiReq(baseUrl, 'POST', '/api/v1/rate-cards', {
      token: adminAToken,
      body: { name: 'NATIONAL-STD', basePrice: 80, pricePerKg: 15, currency: 'ZAR' },
    });
    expect(blanketCard.status).toBe(201);

    const corridorCard = await apiReq(baseUrl, 'POST', '/api/v1/rate-cards', {
      token: adminAToken,
      body: {
        name: 'ACME-CORRIDOR',
        fromZone: 'Johannesburg',
        toZone: 'Cape Town',
        basePrice: 120,
        pricePerKg: 25,
        currency: 'ZAR',
      },
    });
    expect(corridorCard.status).toBe(201);

    // DISPATCH can quote contracts without owning RateCard write permissions
    const quote = await apiReq(baseUrl, 'POST', '/api/v1/rate-cards/calculate', {
      token: dispatchAToken,
      body: { weight: 5, fromZone: 'Johannesburg', toZone: 'Cape Town', contractCode: 'acme-corridor' },
    });
    expect([200, 201]).toContain(quote.status);
    expect(quote.data).toMatchObject({
      price: 245,
      rateCardName: 'ACME-CORRIDOR',
      currency: 'ZAR',
    });

    // 4. Waybill Creation -> Manifest Chain-of-Custody Load Gate -> Hub Intake -> Manifest -> Linehaul Receive
    const wb1Res = await apiReq(baseUrl, 'POST', '/api/v1/waybills', {
      token: dispatchAToken,
      body: {
        senderName: 'Alice Sender',
        senderPhone: '+27820001000',
        senderAddress: '10 Sandton Dr, Johannesburg',
        recipientName: 'Thandi Mokoena',
        recipientPhone: '+27820002000',
        recipientAddress: '20 Long St, Cape Town',
        weight: 5,
        totalAmount: quote.data.price,
        codAmount: 1500,
      },
    });
    expect(wb1Res.status).toBe(201);
    const wb1 = wb1Res.data;

    // Second waybill to test `/waybills/:id/deliver` directly as `UserRole.DRIVER`
    const wb2Res = await apiReq(baseUrl, 'POST', '/api/v1/waybills', {
      token: dispatchAToken,
      body: {
        senderName: 'Bob Sender',
        senderPhone: '+27820003000',
        senderAddress: '12 Rosebank Ave, Johannesburg',
        recipientName: 'Kagiso Receiver',
        recipientPhone: '+27820004000',
        recipientAddress: '88 Kloof St, Cape Town',
        weight: 2,
        totalAmount: 110,
      },
    });
    expect(wb2Res.status).toBe(201);
    const wb2 = wb2Res.data;

    // Attempting to load PENDING waybill onto a linehaul manifest MUST be blocked
    const prematureManifest = await apiReq(baseUrl, 'POST', '/api/v1/manifests/create', {
      token: dispatchAToken,
      body: { waybillIds: [wb1.id], branchId: branchA.id, driverId: driverA1.id },
    });
    expect(prematureManifest.status).toBe(400);

    // Hub intake moves PENDING -> AT_ORIGIN_HUB
    const intake1 = await apiReq(baseUrl, 'POST', `/api/v1/waybills/${wb1.id}/hub-intake`, {
      token: dispatchAToken,
      body: { location: 'JHB Origin Hub' },
    });
    expect([200, 201]).toContain(intake1.status);

    // Assign driver to wb1 BEFORE linehaul/last-mile dispatch; while still AT_ORIGIN_HUB,
    // premature driver-portal POD must fail immediately with 400 (never silently queued).
    const assign1 = await apiReq(baseUrl, 'POST', `/api/v1/waybills/${wb1.id}/assign`, {
      token: dispatchAToken,
      body: { driverId: driverA1.id },
    });
    expect([200, 201]).toContain(assign1.status);

    const earlyPod = await apiReq(baseUrl, 'POST', '/api/v1/driver-portal/pod', {
      token: portalA1Token,
      body: { waybillId: wb1.id, recipientName: 'Thandi Mokoena' },
    });
    expect([400, 422]).toContain(earlyPod.status);

    // Load manifest MAN-00001 -> verify allocation -> arrive at destination branch (AT_DESTINATION_HUB)
    const manifestCreate = await apiReq(baseUrl, 'POST', '/api/v1/manifests/create', {
      token: dispatchAToken,
      body: { waybillIds: [wb1.id], branchId: branchA.id, driverId: driverA1.id },
    });
    expect(manifestCreate.status).toBe(201);
    expect(manifestCreate.data.code).toBe('MAN-00001');
    const manifestId = manifestCreate.data.id as string;

    const linehaulArrive = await apiReq(baseUrl, 'POST', `/api/v1/branches/manifest/${manifestId}/receive`, {
      token: dispatchAToken,
    });
    expect([200, 201]).toContain(linehaulArrive.status);

    // Move wb1 -> OUT_FOR_DELIVERY; prep wb2 -> AT_ORIGIN_HUB -> assign driverA1 -> OUT_FOR_DELIVERY
    const ofd1 = await apiReq(baseUrl, 'PATCH', `/api/v1/waybills/${wb1.id}`, {
      token: dispatchAToken,
      body: { status: 'OUT_FOR_DELIVERY' },
    });
    expect(ofd1.status).toBe(200);

    await apiReq(baseUrl, 'POST', `/api/v1/waybills/${wb2.id}/hub-intake`, {
      token: dispatchAToken,
      body: { location: 'JHB Origin Hub' },
    });
    await apiReq(baseUrl, 'POST', `/api/v1/waybills/${wb2.id}/assign`, {
      token: dispatchAToken,
      body: { driverId: driverA1.id },
    });
    await apiReq(baseUrl, 'PATCH', `/api/v1/waybills/${wb2.id}`, {
      token: dispatchAToken,
      body: { status: 'OUT_FOR_DELIVERY' },
    });

    // 5. Driver Custody Enforcement (assigned passes, unassigned rejected with 403)
    const unassignedPortalPod = await apiReq(baseUrl, 'POST', '/api/v1/driver-portal/pod', {
      token: portalA2Token,
      body: { waybillId: wb1.id, recipientName: 'Intruder' },
    });
    expect(unassignedPortalPod.status).toBe(403);

    const unassignedUserRead = await apiReq(baseUrl, 'GET', `/api/v1/waybills/${wb2.id}`, {
      token: driverUserA2Token,
    });
    expect(unassignedUserRead.status).toBe(403);

    const unassignedUserDeliver = await apiReq(baseUrl, 'POST', `/api/v1/waybills/${wb2.id}/deliver`, {
      token: driverUserA2Token,
      body: { recipient: 'Intruder' },
    });
    expect(unassignedUserDeliver.status).toBe(403);

    // Assigned driver (`UserRole.DRIVER`) can read & deliver `/waybills/:id`
    const assignedUserRead = await apiReq(baseUrl, 'GET', `/api/v1/waybills/${wb2.id}`, {
      token: driverUserA1Token,
    });
    expect(assignedUserRead.status).toBe(200);

    // The trip the proof is captured on: the live shipment the driver can see.
    const liveTrip = (assignedUserRead.data.shipments ?? []).find(
      (sh: any) => sh.status === 'PENDING' || sh.status === 'IN_TRANSIT',
    );
    expect(liveTrip?.id).toBeDefined();

    // A driver's delivery must say when the proof was captured. Without it the server
    // refuses, and nothing is written, so the parcel is still out for delivery.
    const deliverWithoutCapture = await apiReq(baseUrl, 'POST', `/api/v1/waybills/${wb2.id}/deliver`, {
      token: driverUserA1Token,
      body: { recipient: 'Kagiso Receiver', scannedCodes: [wb2.trackingNumber], shipmentId: liveTrip.id },
    });
    expect(deliverWithoutCapture.status).toBe(400);
    const stillOut = await apiReq(baseUrl, 'GET', `/api/v1/waybills/${wb2.id}`, { token: dispatchAToken });
    expect(stillOut.data.status).not.toBe('DELIVERED');

    const assignedUserDeliver = await apiReq(baseUrl, 'POST', `/api/v1/waybills/${wb2.id}/deliver`, {
      token: driverUserA1Token,
      body: {
        recipient: 'Kagiso Receiver',
        scannedCodes: [wb2.trackingNumber],
        capturedAt: new Date().toISOString(),
        shipmentId: liveTrip.id,
      },
    });
    expect([200, 201]).toContain(assignedUserDeliver.status);
    expect(assignedUserDeliver.data.status).toBe('DELIVERED');

    // The trip the wb1 proof is captured on: the live shipment the driver can see for wb1.
    const wb1Read = await apiReq(baseUrl, 'GET', `/api/v1/waybills/${wb1.id}`, { token: driverUserA1Token });
    expect(wb1Read.status).toBe(200);
    const wb1Trip = (wb1Read.data.shipments ?? []).find(
      (sh: any) => sh.status === 'PENDING' || sh.status === 'IN_TRANSIT',
    );
    expect(wb1Trip?.id).toBeDefined();

    // Assigned driver completes wb1 ePOD via driver-portal + CAS idempotency guard rejects duplicate (409)
    const portalPod1 = await apiReq(baseUrl, 'POST', '/api/v1/driver-portal/pod', {
      token: portalA1Token,
      body: {
        waybillId: wb1.id,
        shipmentId: wb1Trip.id,
        recipientName: 'Thandi Mokoena',
        notes: 'COD collected (CASH: R1500.00)',
      },
    });
    expect([200, 201]).toContain(portalPod1.status);

    const duplicatePod = await apiReq(baseUrl, 'POST', '/api/v1/driver-portal/pod', {
      token: portalA1Token,
      body: { waybillId: wb1.id, recipientName: 'Thandi Mokoena' },
    });
    expect(duplicatePod.status).toBe(409);

    // 6. Billing Evidence Guard -> Invoicing RBAC -> Unbilled -> Invoice -> Print HTML
    const unbilled = await apiReq(baseUrl, 'GET', '/api/v1/invoices/unbilled-waybills', {
      token: dispatchAToken,
    });
    expect(unbilled.status).toBe(200);
    const unbilledIds = (unbilled.data as Array<{ id: string }>).map((w) => w.id);
    expect(unbilledIds).toContain(wb1.id);

    // COD settlement requires an active billing line first (409 until invoiced)
    const prematureCod = await apiReq(baseUrl, 'POST', `/api/v1/cod/collect/${wb1.id}`, {
      token: dispatchAToken,
      body: { collectedAmount: 1500, note: 'Premature settlement check' },
    });
    expect(prematureCod.status).toBe(409);

    const dispatchCreateInv = await apiReq(baseUrl, 'POST', '/api/v1/invoices', {
      token: dispatchAToken,
      body: {
        clientName: 'ACME Corp',
        items: [{ description: `Freight ${wb1.trackingNumber}`, quantity: 1, unitPrice: 245, waybillId: wb1.id }],
      },
    });
    expect(dispatchCreateInv.status).toBe(403);

    const adminCreateInv = await apiReq(baseUrl, 'POST', '/api/v1/invoices', {
      token: adminAToken,
      body: {
        clientName: 'ACME Corp',
        taxRate: 15,
        items: [{ description: `Freight ${wb1.trackingNumber}`, quantity: 1, unitPrice: 245, waybillId: wb1.id }],
      },
    });
    expect(adminCreateInv.status).toBe(201);
    const invoiceId = adminCreateInv.data.id as string;

    const printHtml = await apiReq(baseUrl, 'GET', `/api/v1/invoices/${invoiceId}/print-html`, {
      token: adminAToken,
    });
    expect(printHtml.status).toBe(200);
    expect(printHtml.text).toContain('ACME Corp');

    // 7. COD Collection + CAS Idempotency + Wallet Credit + Driver Settlement
    const outstandingCod = await apiReq(baseUrl, 'GET', '/api/v1/cod/outstanding', {
      token: dispatchAToken,
    });
    expect(outstandingCod.status).toBe(200);
    expect((outstandingCod.data as Array<{ id: string }>).some((w) => w.id === wb1.id)).toBe(true);

    const collectCod = await apiReq(baseUrl, 'POST', `/api/v1/cod/collect/${wb1.id}`, {
      token: dispatchAToken,
      body: { collectedAmount: 1500, note: 'Collected CASH on doorstep' },
    });
    expect([200, 201]).toContain(collectCod.status);

    const duplicateCod = await apiReq(baseUrl, 'POST', `/api/v1/cod/collect/${wb1.id}`, {
      token: dispatchAToken,
      body: { collectedAmount: 1500, note: 'Duplicate replay' },
    });
    expect(duplicateCod.status).toBe(409);

    const walletBeforeSettle = await apiReq(baseUrl, 'GET', `/api/v1/cod/wallets/${driverA1.id}`, {
      token: dispatchAToken,
    });
    expect(walletBeforeSettle.status).toBe(200);
    expect(Number(walletBeforeSettle.data.balance)).toBe(1500);

    const dispatchSettleBlocked = await apiReq(baseUrl, 'POST', `/api/v1/cod/settle/${driverA1.id}`, {
      token: dispatchAToken,
      body: { amount: 1500, idempotencyKey: randomUUID(), note: 'Unauthorized settle' },
    });
    expect(dispatchSettleBlocked.status).toBe(403);

    const adminSettle = await apiReq(baseUrl, 'POST', `/api/v1/cod/settle/${driverA1.id}`, {
      token: adminAToken,
      body: { amount: 1500, idempotencyKey: randomUUID(), note: 'End-of-shift cash handover' },
    });
    expect([200, 201]).toContain(adminSettle.status);

    const walletAfterSettle = await apiReq(baseUrl, 'GET', `/api/v1/cod/wallets/${driverA1.id}`, {
      token: adminAToken,
    });
    expect(walletAfterSettle.status).toBe(200);
    expect(Number(walletAfterSettle.data.balance)).toBe(0);

    // 8. Cross-Tenant Isolation Under flowops_app (app.rls_strict = 'on')
    const crossReadWb = await apiReq(baseUrl, 'GET', `/api/v1/waybills/${wb1.id}`, {
      token: adminBToken,
    });
    expect(crossReadWb.status).toBe(404);

    const crossManifest = await apiReq(baseUrl, 'GET', `/api/v1/manifests/${manifestId}`, {
      token: adminBToken,
    });
    expect(crossManifest.status).toBe(404);

    const crossWallet = await apiReq(baseUrl, 'GET', `/api/v1/cod/wallets/${driverA1.id}`, {
      token: adminBToken,
    });
    expect(crossWallet.status).toBe(404);

    const crossInvoice = await apiReq(baseUrl, 'GET', `/api/v1/invoices/${invoiceId}`, {
      token: adminBToken,
    });
    expect(crossInvoice.status).toBe(404);

    // 9. Inland Waterways, Fuel-Shock Telemetry, 1-Click Multimodal Switch & Rollback
    const sfRes = await apiReq(baseUrl, 'POST', '/api/v1/forwarding/files', {
      token: adminAToken,
      body: {
        mode: 'ROAD',
        direction: 'IMPORT',
        loadType: 'FCL',
        carrierName: 'Road Line Alpha',
        pol: 'Johannesburg Hub',
        pod: 'Richards Bay Port',
        grossWeightKg: 24000,
      },
    });
    expect([200, 201]).toContain(sfRes.status);
    const sfAId = sfRes.data.id as string;

    const dispatchTerminalBlocked = await apiReq(
      baseUrl,
      'POST',
      '/api/v1/multimodal/waterway-terminals',
      {
        token: dispatchAToken,
        body: {
          code: 'ZA-TUG-01',
          name: 'Tugela River Basin Port',
          waterwayName: 'Tugela Canal',
          maxDraftMeters: 2.5,
        },
      },
    );
    expect(dispatchTerminalBlocked.status).toBe(403);

    const wtRes = await apiReq(baseUrl, 'POST', '/api/v1/multimodal/waterway-terminals', {
      token: adminAToken,
      body: {
        code: 'ZA-RBY-CANAL',
        name: 'Richards Bay Canal Barge Berth',
        waterwayName: 'Natal Inland Canal',
        country: 'ZA',
        maxDraftMeters: 2.5,
        currentWaterDepthMeters: 1.7, // Below required draft initially
        lockDelayMinutes: 15,
        railConnected: true,
        roadGateAvailable: true,
        electrifiedShorePower: true,
      },
    });
    expect([200, 201]).toContain(wtRes.status);
    const wtId = wtRes.data.id as string;

    const slotRes = await apiReq(baseUrl, 'POST', '/api/v1/multimodal/standby-slots', {
      token: adminAToken,
      body: {
        code: 'E2E-BARGE-01',
        corridorName: 'JHB Road -> Natal Canal Barge',
        originHub: 'Johannesburg Hub',
        destinationHub: 'Richards Bay Canal Berth',
        fromMode: 'ROAD',
        toMode: 'INLAND_WATERWAY',
        propulsion: 'MARINE_GAS_OIL',
        terminalName: 'Richards Bay Canal Barge Berth',
        waterwayTerminalId: wtId,
        carrierName: 'Zululand Barge Co',
        serviceFrequency: 'Every 6h',
        capacityTeu: 4,
        requiredDraftMeters: 2.2,
        baseFreightRate: 7200,
        modalTransferFee: 400,
        fuelComponentRatio: 0.14,
        co2GramsPerTonneKm: 31,
        handoffLeadHours: 3,
        cutoffLeadHours: 2,
        nextWindowStart: new Date(Date.now() + 8 * 3_600_000).toISOString(),
        nextWindowEnd: new Date(Date.now() + 18 * 3_600_000).toISOString(),
        autoSwitchThresholdPct: 15,
        currency: 'ZAR',
      },
    });
    expect([200, 201]).toContain(slotRes.status);
    const standbySlotId = slotRes.data.id as string;

    const fuelRes = await apiReq(baseUrl, 'POST', '/api/v1/multimodal/fuel-indices', {
      token: dispatchAToken,
      body: {
        corridorCode: 'NATAL',
        fuelType: 'DIESEL',
        unitPrice: 28.75,
        baselineUnitPrice: 23.0,
        currency: 'ZAR',
        unitLabel: 'L',
        provenance: 'TENANT_OBSERVED',
        sourceLabel: 'Fleet Diesel Settlement',
      },
    });
    expect([200, 201]).toContain(fuelRes.status);
    expect(fuelRes.data.shockDeltaPct).toBe(25);

    const droughtBlocked = await apiReq(baseUrl, 'POST', '/api/v1/multimodal/switches/execute', {
      token: dispatchAToken,
      body: {
        targetKind: 'SHIPMENT_FILE',
        targetId: sfAId,
        standbySlotId,
        triggerKind: 'FUEL_SHOCK',
        triggerReason: 'Diesel spike +25%',
      },
    });
    expect(droughtBlocked.status).toBe(409);

    const depthUpd = await apiReq(
      baseUrl,
      'PATCH',
      `/api/v1/multimodal/waterway-terminals/${wtId}/depth`,
      {
        token: dispatchAToken,
        body: { currentWaterDepthMeters: 3.1 },
      },
    );
    expect(depthUpd.status).toBe(200);

    const execSwitch = await apiReq(baseUrl, 'POST', '/api/v1/multimodal/switches/execute', {
      token: dispatchAToken,
      body: {
        targetKind: 'SHIPMENT_FILE',
        targetId: sfAId,
        standbySlotId,
        triggerKind: 'FUEL_SHOCK',
        triggerReason: 'Diesel spike +25% — barge navigable at 3.1m',
      },
    });
    expect([200, 201]).toContain(execSwitch.status);
    const switchOrderId = execSwitch.data.order.id as string;
    expect(execSwitch.data.order.toMode).toBe('INLAND_WATERWAY');

    const crossTenantOverview = await apiReq(baseUrl, 'GET', '/api/v1/multimodal/overview', {
      token: adminBToken,
    });
    expect(crossTenantOverview.status).toBe(200);
    expect(crossTenantOverview.data.waterwayTerminals).toHaveLength(0);
    expect(crossTenantOverview.data.recentSwitches).toHaveLength(0);

    const crossRollback = await apiReq(
      baseUrl,
      'POST',
      `/api/v1/multimodal/switches/${switchOrderId}/rollback`,
      { token: adminBToken, body: { reason: 'Cross-tenant attempt' } },
    );
    expect(crossRollback.status).toBe(404);

    const rollbackOk = await apiReq(
      baseUrl,
      'POST',
      `/api/v1/multimodal/switches/${switchOrderId}/rollback`,
      { token: dispatchAToken, body: { reason: 'E2E verification rollback' } },
    );
    expect([200, 201]).toContain(rollbackOk.status);
    expect(rollbackOk.data.status).toBe('ROLLED_BACK');
  });
});
