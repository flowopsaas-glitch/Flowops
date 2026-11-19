import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import {
  AfcftaComplianceStatus,
  AfcftaDocumentKind,
  AfcftaOriginRegime,
  PowerOutageSeverity,
  PowerOutageStatus,
} from '@prisma/client';
import { AfcftaComplianceService } from './afcfta-compliance.service';

describe('AfcftaComplianceService', () => {
  const companyId = 'comp-za-1';
  const actor = { id: 'user-1', email: 'ops@flowops.africa' };

  function makeHarness() {
    const tx = {
      afcftaComplianceRecord: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn(),
        update: jest.fn(),
      },
      powerOutageEvent: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn(),
        update: jest.fn(),
      },
      shipmentFile: { findFirst: jest.fn().mockResolvedValue(null) },
      trip: { findFirst: jest.fn().mockResolvedValue(null) },
    };

    const prisma = {
      withTenant: jest.fn((_cid: string, fn: (t: typeof tx) => unknown) => fn(tx)),
      scoped: jest.fn((_cid: string, externalTx: typeof tx | undefined, fn: (t: typeof tx) => unknown) =>
        fn(externalTx ?? tx),
      ),
    };

    const billing = {
      hasFeature: jest.fn().mockResolvedValue(true),
      getEntitlements: jest.fn().mockResolvedValue({ effectivePlan: 'professional' }),
    };
    const gateway = { broadcastToCompany: jest.fn() };
    const audit = { record: jest.fn().mockResolvedValue('audit-1') };
    const outbox = { enqueue: jest.fn().mockResolvedValue('outbox-1') };

    const service = new AfcftaComplianceService(
      prisma as any,
      billing as any,
      gateway as any,
      audit as any,
      outbox as any,
    );

    return { service, tx, prisma, billing, gateway, audit, outbox };
  }

  it('creates an AfCFTA compliance record inside withTenant, checks quota, enqueues outbox, and broadcasts', async () => {
    const { service, tx, gateway, audit, outbox } = makeHarness();
    tx.afcftaComplianceRecord.create.mockResolvedValue({
      id: 'afc-1',
      companyId,
      recordNumber: 'AFC-2026-0001',
      documentKind: AfcftaDocumentKind.CERTIFICATE_OF_ORIGIN,
      originRegime: AfcftaOriginRegime.AFCFTA_PREFERENTIAL,
      status: AfcftaComplianceStatus.PENDING,
      originCountry: 'ZA',
      destinationCountry: 'KE',
    });

    const created = await service.createComplianceRecord(
      companyId,
      {
        originCountry: 'za',
        destinationCountry: 'ke',
        hsCode: '870421',
        documentUrl: 'https://cdn.flowops.africa/co/afc-1.pdf',
        valueAddedPct: 58,
      },
      actor,
    );

    expect(created.recordNumber).toBe('AFC-2026-0001');
    expect(created.eligibility.eligibleForPreference).toBe(true);
    expect(outbox.enqueue).toHaveBeenCalledWith(
      tx,
      companyId,
      'afcfta.compliance.created',
      expect.objectContaining({ recordNumber: 'AFC-2026-0001' }),
    );
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'AFCFTA_COMPLIANCE_CREATED', targetId: 'afc-1' }),
    );
    expect(gateway.broadcastToCompany).toHaveBeenCalledWith(
      companyId,
      'afcfta-compliance-updated',
      expect.objectContaining({ id: 'afc-1' }),
    );
  });

  it('blocks creation when plan lacks afcftaCompliance or quota is exhausted', async () => {
    const { service, billing, tx } = makeHarness();
    billing.hasFeature.mockResolvedValueOnce(false);
    await expect(
      service.createComplianceRecord(
        companyId,
        { originCountry: 'ZA', destinationCountry: 'KE', documentUrl: 'https://cdn.flowops.africa/a.pdf' },
        actor,
      ),
    ).rejects.toThrow(ForbiddenException);

    billing.hasFeature.mockResolvedValueOnce(true);
    billing.getEntitlements.mockResolvedValueOnce({ effectivePlan: 'professional' });
    tx.afcftaComplianceRecord.count.mockResolvedValueOnce(250);
    await expect(
      service.createComplianceRecord(
        companyId,
        { originCountry: 'ZA', destinationCountry: 'KE', documentUrl: 'https://cdn.flowops.africa/a.pdf' },
        actor,
      ),
    ).rejects.toThrow(ForbiddenException);
  });

  it('blocks unsafe XSS document URLs and foreign tenant shipmentFile references', async () => {
    const { service, tx } = makeHarness();
    await expect(
      service.createComplianceRecord(
        companyId,
        { originCountry: 'ZA', destinationCountry: 'KE', documentUrl: 'javascript:alert(1)' },
        actor,
      ),
    ).rejects.toThrow(BadRequestException);

    tx.shipmentFile.findFirst.mockResolvedValueOnce(null);
    await expect(
      service.createComplianceRecord(
        companyId,
        {
          originCountry: 'ZA',
          destinationCountry: 'KE',
          documentUrl: 'https://cdn.flowops.africa/a.pdf',
          shipmentFileId: 'foreign-sf-id',
        },
        actor,
      ),
    ).rejects.toThrow(NotFoundException);
  });

  it('verifies or rejects compliance records and logs + resolves outage broadcasts', async () => {
    const { service, tx, gateway, outbox } = makeHarness();

    tx.afcftaComplianceRecord.findFirst.mockResolvedValueOnce({
      id: 'afc-1',
      companyId,
      recordNumber: 'AFC-2026-0001',
      status: AfcftaComplianceStatus.PENDING,
      certificateRef: null,
      notes: null,
    });
    tx.afcftaComplianceRecord.update.mockResolvedValueOnce({
      id: 'afc-1',
      recordNumber: 'AFC-2026-0001',
      status: AfcftaComplianceStatus.VERIFIED,
      verifiedByUserId: actor.id,
      verifiedAt: new Date(),
      rejectionReason: null,
    });

    const verified = await service.verifyComplianceRecord(
      companyId,
      'afc-1',
      { decision: 'VERIFY', certificateRef: 'SA-AFC-889' },
      actor,
    );
    expect(verified.status).toBe(AfcftaComplianceStatus.VERIFIED);

    await expect(
      service.verifyComplianceRecord(companyId, 'afc-1', { decision: 'REJECT' }, actor),
    ).rejects.toThrow(BadRequestException);

    tx.powerOutageEvent.create.mockResolvedValueOnce({
      id: 'out-1',
      eventCode: 'PWR-2026-0001',
      siteName: 'Beitbridge Gate North',
      severity: PowerOutageSeverity.CRITICAL,
      status: PowerOutageStatus.ACTIVE,
      offlineQueueFallback: true,
    });
    const outage = await service.logOutageEvent(
      companyId,
      { siteName: 'Beitbridge Gate North', severity: PowerOutageSeverity.CRITICAL, utilityStage: 'Stage 6' },
      actor,
    );
    expect(outage.eventCode).toBe('PWR-2026-0001');
    expect(gateway.broadcastToCompany).toHaveBeenCalledWith(
      companyId,
      'afcfta-power-outage',
      expect.objectContaining({ type: 'LOGGED' }),
    );
    expect(outbox.enqueue).toHaveBeenCalledWith(
      tx,
      companyId,
      'afcfta.outage.logged',
      expect.objectContaining({ eventCode: 'PWR-2026-0001' }),
    );

    tx.powerOutageEvent.findFirst.mockResolvedValueOnce({
      id: 'out-1',
      eventCode: 'PWR-2026-0001',
      status: PowerOutageStatus.ACTIVE,
      backupPowerMode: 'GENERATOR',
      offlineQueueFallback: true,
      mitigationNotes: null,
      endTime: null,
      resolvedByUserId: null,
    });
    tx.powerOutageEvent.update.mockResolvedValueOnce({
      id: 'out-1',
      eventCode: 'PWR-2026-0001',
      status: PowerOutageStatus.RESOLVED,
      backupPowerMode: 'GRID_RESTORED',
      offlineQueueFallback: false,
      endTime: new Date(),
    });
    const resolved = await service.resolveOutageEvent(companyId, 'out-1', { status: 'RESOLVED' }, actor);
    expect(resolved.status).toBe(PowerOutageStatus.RESOLVED);
    expect(gateway.broadcastToCompany).toHaveBeenCalledWith(
      companyId,
      'afcfta-power-outage',
      expect.objectContaining({ type: 'RESOLVED' }),
    );
  });

  it('derives recordNumber from the highest existing sequence rather than total count', async () => {
    const { service, tx } = makeHarness();
    const year = new Date().getUTCFullYear();
    tx.afcftaComplianceRecord.count.mockResolvedValueOnce(4);
    tx.afcftaComplianceRecord.findFirst.mockResolvedValueOnce({
      recordNumber: `AFC-${year}-0009`,
    });
    tx.afcftaComplianceRecord.create.mockImplementation(async (args: any) => ({
      id: 'afc-10',
      ...args.data,
    }));

    const created = await service.createComplianceRecord(
      companyId,
      {
        originCountry: 'ZA',
        destinationCountry: 'KE',
        documentUrl: 'https://cdn.flowops.africa/co/afc-10.pdf',
      },
      actor,
    );

    expect(created.recordNumber).toBe(`AFC-${year}-0010`);
  });
});

describe('AfcftaComplianceService — number allocation (P2002 retry)', () => {
  const companyId = 'comp-za-1';
  const actor = { id: 'user-1', email: 'ops@flowops.africa' };
  const complianceDto = {
    originCountry: 'ZA',
    destinationCountry: 'KE',
    documentUrl: 'https://cdn.flowops.africa/co/afc-retry.pdf',
  };
  const outageDto = { siteName: 'Beitbridge Gate North' };

  function makeHarness() {
    const tx = {
      afcftaComplianceRecord: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn(),
        update: jest.fn(),
      },
      powerOutageEvent: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn(),
        update: jest.fn(),
      },
      shipmentFile: { findFirst: jest.fn().mockResolvedValue(null) },
      trip: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const prisma = {
      withTenant: jest.fn((_cid: string, fn: (t: typeof tx) => unknown) => fn(tx)),
    };
    const billing = {
      hasFeature: jest.fn().mockResolvedValue(true),
      getEntitlements: jest.fn().mockResolvedValue({ effectivePlan: 'professional' }),
    };
    const gateway = { broadcastToCompany: jest.fn() };
    const audit = { record: jest.fn().mockResolvedValue('audit-1') };
    const outbox = { enqueue: jest.fn().mockResolvedValue('outbox-1') };
    const service = new AfcftaComplianceService(
      prisma as any,
      billing as any,
      gateway as any,
      audit as any,
      outbox as any,
    );
    return { service, tx };
  }

  it('retries a collided recordNumber instead of failing the request', async () => {
    const { service, tx } = makeHarness();
    tx.afcftaComplianceRecord.create
      .mockRejectedValueOnce(Object.assign(new Error('unique'), { code: 'P2002' }))
      .mockResolvedValueOnce({
        id: 'afc-1',
        companyId,
        recordNumber: `AFC-${new Date().getUTCFullYear()}-0001`,
        status: AfcftaComplianceStatus.PENDING,
      });

    const created = await service.createComplianceRecord(companyId, complianceDto as any, actor);
    expect(created.recordNumber).toBe(`AFC-${new Date().getUTCFullYear()}-0001`);
    expect(tx.afcftaComplianceRecord.create).toHaveBeenCalledTimes(2);
  });

  it('gives up with a 409 rather than looping when every recordNumber attempt collides', async () => {
    const { service, tx } = makeHarness();
    tx.afcftaComplianceRecord.create.mockRejectedValue(
      Object.assign(new Error('unique'), { code: 'P2002' }),
    );
    await expect(
      service.createComplianceRecord(companyId, complianceDto as any, actor),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('does not swallow a real compliance write failure', async () => {
    const { service, tx } = makeHarness();
    tx.afcftaComplianceRecord.create.mockRejectedValue(
      Object.assign(new Error('fk'), { code: 'P2003' }),
    );
    await expect(
      service.createComplianceRecord(companyId, complianceDto as any, actor),
    ).rejects.toThrow(/fk/);
    expect(tx.afcftaComplianceRecord.create).toHaveBeenCalledTimes(1);
  });

  it('retries a collided eventCode instead of failing the request', async () => {
    const { service, tx } = makeHarness();
    tx.powerOutageEvent.create
      .mockRejectedValueOnce(Object.assign(new Error('unique'), { code: 'P2002' }))
      .mockResolvedValueOnce({
        id: 'out-1',
        companyId,
        eventCode: `PWR-${new Date().getUTCFullYear()}-0001`,
        status: PowerOutageStatus.ACTIVE,
      });

    const created = await service.logOutageEvent(companyId, outageDto as any, actor);
    expect(created.eventCode).toBe(`PWR-${new Date().getUTCFullYear()}-0001`);
    expect(tx.powerOutageEvent.create).toHaveBeenCalledTimes(2);
  });

  it('gives up with a 409 rather than looping when every eventCode attempt collides', async () => {
    const { service, tx } = makeHarness();
    tx.powerOutageEvent.create.mockRejectedValue(
      Object.assign(new Error('unique'), { code: 'P2002' }),
    );
    await expect(service.logOutageEvent(companyId, outageDto as any, actor)).rejects.toBeInstanceOf(
      ConflictException,
    );
  });

  it('does not swallow a real outage write failure', async () => {
    const { service, tx } = makeHarness();
    tx.powerOutageEvent.create.mockRejectedValue(Object.assign(new Error('fk'), { code: 'P2003' }));
    await expect(service.logOutageEvent(companyId, outageDto as any, actor)).rejects.toThrow(/fk/);
    expect(tx.powerOutageEvent.create).toHaveBeenCalledTimes(1);
  });
});
