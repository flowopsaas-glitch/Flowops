#!/usr/bin/env node
/**
 * Seeds a clean, disposable PostgreSQL database for the live full-stack
 * Playwright E2E job (`fullstack-e2e`). Must only target disposable CI/local
 * databases (`_test`, `_ci`, `_ephemeral`).
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { PrismaClient } = require('@prisma/client');
const bcrypt = require('bcrypt');
const pg = require('pg');

const __dirname = dirname(fileURLToPath(import.meta.url));
// Every name this seeder will TRUNCATE and rewrite.
//
// `_rehearsal` and `_clone` are here because migrate-rehearsal.mjs — the tool
// that exists to rehearse against a populated clone — creates exactly those
// names. Without them the rehearsal harness could not seed its own clone, and
// the failure surfaced as "the seed could not run", which reads like a broken
// fixture rather than a suffix list that had drifted from its consumer's.
//
// Kept identical to DISPOSABLE_SUFFIXES in migrate-rehearsal.mjs: two lists that
// must agree, where disagreement is silent. A test asserts they match.
const ALLOWED_SUFFIXES = ['_clone', '_rehearsal', '_test', '_ci', '_ephemeral', '_shadow'];

const adminUrl = process.env.ADMIN_DATABASE_URL || process.env.DATABASE_URL;
if (!adminUrl) {
  console.error('ADMIN_DATABASE_URL or DATABASE_URL is required');
  process.exit(1);
}

const parsed = new URL(adminUrl);
const dbName = parsed.pathname.replace(/^\//, '');
if (!ALLOWED_SUFFIXES.some((s) => dbName.endsWith(s))) {
  console.error(`Refusing to truncate/seed non-disposable database "${dbName}"`);
  process.exit(1);
}

const sqlPath = resolve(__dirname, 'rls-roles.sql');
const rlsSql = readFileSync(sqlPath, 'utf8')
  .split(/\r?\n/)
  .filter((line) => !line.trimStart().startsWith('\\'))
  .join('\n');

const pgClient = new pg.Client({ connectionString: adminUrl });
await pgClient.connect();
try {
  await pgClient.query(rlsSql);
  const appPw = process.env.E2E_APP_PASSWORD || 'flowops_app_live_e2e_pw';
  const platformPw = process.env.E2E_PLATFORM_PASSWORD || 'flowops_platform_live_e2e_pw';
  await pgClient.query(`ALTER ROLE flowops_app WITH PASSWORD '${appPw.replace(/'/g, "''")}'`);
  await pgClient.query(`ALTER ROLE flowops_platform WITH PASSWORD '${platformPw.replace(/'/g, "''")}'`);
} finally {
  await pgClient.end();
}

const prisma = new PrismaClient({ datasources: { db: { url: adminUrl } } });
try {
  const tables = await prisma.$queryRaw`
    SELECT tablename::text AS tablename FROM pg_tables
    WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'
  `;
  if (tables.length > 0) {
    const quoted = tables.map((r) => `"public"."${r.tablename.replace(/"/g, '""')}"`).join(', ');
    await prisma.$executeRawUnsafe(`TRUNCATE TABLE ${quoted} RESTART IDENTITY CASCADE`);
  }

  const pwHash = await bcrypt.hash('FlowOpsLive!2026', 6);
  const pinHash = await bcrypt.hash('4242', 6);
  const nextYear = new Date(Date.now() + 365 * 86_400_000);

  const company = await prisma.company.create({
    data: {
      name: 'Alpha Live Logistics',
      plan: 'enterprise',
      currency: 'ZAR',
      country: 'ZA',
      isActive: true,
    },
  });

  const branch = await prisma.branch.create({
    data: {
      name: 'Cape Town Depot',
      address: '1 Harbour Rd, Cape Town',
      companyId: company.id,
    },
  });

  await prisma.user.create({
    data: {
      email: 'admin@live-e2e.test',
      passwordHash: pwHash,
      name: 'Live E2E Admin',
      role: 'ADMIN',
      emailVerified: true,
      companyId: company.id,
    },
  });

  await prisma.user.create({
    data: {
      email: 'dispatch@live-e2e.test',
      passwordHash: pwHash,
      name: 'Live E2E Dispatch',
      role: 'DISPATCH',
      emailVerified: true,
      companyId: company.id,
    },
  });

  await prisma.rateCard.createMany({
    data: [
      {
        companyId: company.id,
        name: 'NATIONAL-STD',
        basePrice: 80,
        pricePerKg: 15,
        currency: 'ZAR',
        isActive: true,
      },
      {
        companyId: company.id,
        name: 'ACME-CORRIDOR',
        fromZone: 'Johannesburg',
        toZone: 'Cape Town',
        basePrice: 120,
        pricePerKg: 25,
        currency: 'ZAR',
        isActive: true,
      },
    ],
  });

  // Only the id is asked back. A default create returns every column, including any the
  // migrations under review have not yet added to the released schema, so the rehearsal
  // seed would fail before the migration it is meant to test.
  await prisma.driver.create({
    select: { id: true },
    data: {
      name: 'Sipho LiveDriver',
      phone: '+27829990001',
      vehicleType: 'van',
      vehicleReg: 'CA-999-LIVE',
      status: 'AVAILABLE',
      isActive: true,
      driverPin: pinHash,
      companyId: company.id,
      branchId: branch.id,
      currentKm: 12_000,
      nextServiceKm: 40_000,
      nextServiceDate: nextYear,
      licenseExpiry: nextYear,
      insuranceExpiry: nextYear,
      backgroundCheckExpiry: nextYear,
    },
  });

  await prisma.shipmentFile.create({
    data: {
      companyId: company.id,
      fileNumber: 'IMP-2026-LIVE-001',
      mode: 'ROAD',
      direction: 'IMPORT',
      loadType: 'FCL',
      status: 'BOOKED',
      goodsDescription: 'Live Multimodal Switchboard Test Cargo',
      grossWeightKg: 18_000,
      pol: 'ZAJNB',
      pod: 'ZADUR',
      carrierName: 'Road Line ZA',
      charges: {
        create: [
          {
            description: 'Road Corridor Linehaul',
            currency: 'ZAR',
            cost: 16_500,
            sell: 19_200,
          },
        ],
      },
    },
  });

  console.log(`Seeded fullstack E2E tenant ${company.id} (Alpha Live Logistics / ZAR)`);
} finally {
  await prisma.$disconnect();
}
