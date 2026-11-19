/**
 * AfCFTA Compliance & Power-Outage Resilience — end to end against PostgreSQL 16 + RLS.
 */

import { ForbiddenException, NotFoundException } from '@nestjs/common';
import {
  AfcftaComplianceStatus,
  AfcftaDocumentKind,
  AfcftaOriginRegime,
  PowerOutageSeverity,
  PowerOutageStatus,
} from '@prisma/client';
import { AfcftaComplianceService } from '../../src/afcfta-compliance/afcfta-compliance.service';
import { seedTenant, truncateAll } from './support/db';
import {
  createIntegrationDatabase,
  type IntegrationDatabase,
  type TenantAwarePrismaClient,
} from './support/prisma-client';

jest.setTimeout(90_000);

describe('AfcftaComplianceService (PostgreSQL)', () => {
  let db: IntegrationDatabase;
  let prisma: TenantAwarePrismaClient;
  let service: AfcftaComplianceService;

  const billing = {
    hasFeature: jest.fn().mockResolvedValue(true),
    getEntitlements: jest.fn().mockResolvedValue({ effectivePlan: 'professional' }),
  };
  const gateway = { broadcastToCompany: jest.fn() };
  const audit = { record: jest.fn().mockResolvedValue('audit-1') };
  const outbox = { enqueue: jest.fn().mockResolvedValue('outbox-1') };

  beforeAll(async () => {
    db = await createIntegrationDatabase();
    prisma = db.prisma;
    service = new AfcftaComplianceService(
      prisma as any,
      billing as any,
      gateway as any,
      audit as any,
      outbox as any,
    );
  });

  beforeEach(async () => {
    await truncateAll(prisma);
    jest.clearAllMocks();
    billing.hasFeature.mockResolvedValue(true);
    billing.getEntitlements.mockResolvedValue({ effectivePlan: 'professional' });
  });

  afterAll(async () => {
    await db.shutdown();
  });

  it('persists AfCFTA compliance records, verifies them, and isolates tenants via RLS', async () => {
    const tenantA = await seedTenant(prisma, 'Cape Corridor Logistics');
    const tenantB = await seedTenant(prisma, 'Nairobi Freight Co');

    const created = await service.createComplianceRecord(
      tenantA.companyId,
      {
        documentKind: AfcftaDocumentKind.CERTIFICATE_OF_ORIGIN,
        originRegime: AfcftaOriginRegime.AFCFTA_PREFERENTIAL,
        originCountry: 'ZA',
        destinationCountry: 'KE',
        corridorCode: 'NS-BEITBRIDGE-NAIROBI',
        hsCode: '870421',
        documentUrl: 'https://cdn.flowops.africa/docs/coo-001.pdf',
        valueAddedPct: 64,
        estimatedDutySaving: 42500,
      },
      { id: 'u-a', email: 'ops@capecorridor.co.za' },
    );

    expect(created.recordNumber).toBe('AFC-2026-0001');
    expect(created.status).toBe(AfcftaComplianceStatus.PENDING);

    // Tenant B cannot see or verify Tenant A's record
    const listB = await service.listComplianceRecords(tenantB.companyId);
    expect(listB).toHaveLength(0);
    await expect(
      service.getComplianceRecord(tenantB.companyId, created.id),
    ).rejects.toThrow(NotFoundException);

    const verified = await service.verifyComplianceRecord(
      tenantA.companyId,
      created.id,
      { decision: 'VERIFY', certificateRef: 'SA-SARS-AFC-1192' },
      { id: 'u-mgr', email: 'mgr@capecorridor.co.za' },
    );
    expect(verified.status).toBe(AfcftaComplianceStatus.VERIFIED);
    expect(verified.certificateRef).toBe('SA-SARS-AFC-1192');
  });

  it('enforces plan quota limits and persists + resolves power outage events', async () => {
    const tenant = await seedTenant(prisma, 'Gauteng Grid Freight');
    billing.getEntitlements.mockResolvedValueOnce({ effectivePlan: 'expired' });
    await expect(
      service.createComplianceRecord(
        tenant.companyId,
        {
          originCountry: 'ZA',
          destinationCountry: 'ZM',
          documentUrl: 'https://cdn.flowops.africa/docs/coo-002.pdf',
        },
        { id: 'u-1', email: 'ops@gauteng.co.za' },
      ),
    ).rejects.toThrow(ForbiddenException);

    const outage = await service.logOutageEvent(
      tenant.companyId,
      {
        siteName: 'City Deep Rail Gate',
        borderPostCode: 'ZA-JNB-CD',
        regionCountry: 'ZA',
        utilityStage: 'Stage 6 Eskom',
        severity: PowerOutageSeverity.CRITICAL,
        backupPowerMode: 'GENERATOR',
        offlineQueueFallback: true,
        affectedSystems: ['WEIGHBRIDGE', 'GATE_SCANNER'],
      },
      { id: 'u-1', email: 'ops@gauteng.co.za' },
    );

    expect(outage.status).toBe(PowerOutageStatus.ACTIVE);
    expect(gateway.broadcastToCompany).toHaveBeenCalledWith(
      tenant.companyId,
      'afcfta-power-outage',
      expect.objectContaining({ type: 'LOGGED' }),
    );

    const resolved = await service.resolveOutageEvent(
      tenant.companyId,
      outage.id,
      { status: 'RESOLVED', mitigationNotes: 'Grid restored after feeder switch' },
      { id: 'u-1', email: 'ops@gauteng.co.za' },
    );
    expect(resolved.status).toBe(PowerOutageStatus.RESOLVED);
    expect(resolved.endTime).toBeInstanceOf(Date);
  });
});
