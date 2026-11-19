/**
 * Driver-portal chat, end to end against a real (in CI: PostgreSQL 16 + RLS) database.
 *
 * Proves real unique-constraint retry reconciliation across fresh tenant
 * transactions (no aborted-transaction 25P02 cascade), bi-directional delivery
 * and read receipts, persisted follow-up + journey-stage linkage, and strict
 * cross-tenant isolation.
 */

import { ConflictException, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { DriverPortalService } from '../../src/driver-portal/driver-portal.service';
import { seedTenant, truncateAll } from './support/db';
import {
  createIntegrationDatabase,
  type IntegrationDatabase,
  type TenantAwarePrismaClient,
} from './support/prisma-client';

jest.setTimeout(90_000);

describe('DriverPortalService chat (PostgreSQL)', () => {
  let db: IntegrationDatabase;
  let prisma: TenantAwarePrismaClient;
  let service: DriverPortalService;

  const notifications = {
    notifyWaybillStatus: jest.fn().mockResolvedValue(undefined),
    sendRatingRequest: jest.fn().mockResolvedValue(undefined),
  };
  const gateway = { emitShipmentUpdate: jest.fn() };
  const safety = {};
  const epod = { capture: jest.fn() };
  const compliance = { filterDispatchable: jest.fn(), assertDispatchable: jest.fn() };
  const audit = { record: jest.fn().mockResolvedValue('audit-1') };
  const outbox = { enqueue: jest.fn() };

  beforeAll(async () => {
    db = await createIntegrationDatabase();
    prisma = db.prisma;
    service = new DriverPortalService(
      prisma as any,
      notifications as any,
      gateway as any,
      safety as any,
      epod as any,
      compliance as any,
      audit as any,
      outbox as any,
    );
  });

  beforeEach(async () => {
    await truncateAll(prisma);
  });

  afterAll(async () => {
    await db.shutdown();
  });

  it('dispatchSend persists clientMessageId + journeyStageLabel and deduplicates identical UUID retries', async () => {
    const { companyId } = await seedTenant(prisma, 'Chat Dispatch Co');
    const driver = await prisma.driver.create({
      data: { name: 'Ace Driver', phone: '+27820000001', companyId, isActive: true },
    });
    const key = randomUUID();

    const first = await service.dispatchSend(
      driver.id,
      companyId,
      'Hold at bay 4',
      key,
      'hub-arrival',
    );
    const second = await service.dispatchSend(
      driver.id,
      companyId,
      'Hold at bay 4',
      key.toUpperCase(),
      'hub-arrival',
    );

    expect(second.id).toBe(first.id);
    expect(first.clientMessageId).toBe(key);
    expect(first.journeyStageLabel).toBe('hub-arrival');
    expect(first.deliveredAt).toBeNull();
    expect(first.readAt).toBeNull();

    const count = await prisma.driverChatMessage.count({
      where: { driverId: driver.id, companyId, clientMessageId: key },
    });
    expect(count).toBe(1);

    await expect(
      service.dispatchSend(driver.id, companyId, 'Different instruction', key, 'hub-arrival'),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('sendMessage is idempotent for driver retries and reconciles P2002 outside aborted tx', async () => {
    const { companyId } = await seedTenant(prisma, 'Chat Driver Co');
    const driver = await prisma.driver.create({
      data: { name: 'Beitbridge Haulier', phone: '+27820000002', companyId, isActive: true },
    });
    const key = randomUUID();

    const first = await service.sendMessage(
      driver.id,
      companyId,
      'Customs queue 45 mins',
      'driver',
      undefined,
      undefined,
      key,
      'border-crossing-1',
    );
    const retry = await service.sendMessage(
      driver.id,
      companyId,
      'Customs queue 45 mins',
      'driver',
      undefined,
      undefined,
      key,
      'border-crossing-1',
    );

    expect(retry.id).toBe(first.id);
    expect(retry.journeyStageLabel).toBe('border-crossing-1');
    await expect(
      service.sendMessage(driver.id, companyId, 'Altered message', 'driver', undefined, undefined, key, 'border-crossing-1'),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('tracks deliveredAt, readAt, and follow-up status across driver and dispatch paths', async () => {
    const { companyId } = await seedTenant(prisma, 'Receipts Co');
    const driver = await prisma.driver.create({
      data: { name: 'Corridor Driver', phone: '+27820000003', companyId, isActive: true },
    });

    const fromDispatch = await service.dispatchSend(driver.id, companyId, 'Send CMR copy', randomUUID());
    const fromDriver = await service.sendMessage(driver.id, companyId, 'Uploaded CMR', 'driver', undefined, undefined, randomUUID());

    // Driver device marks dispatch messages delivered + read
    const driverDelivered = await service.markAsDelivered(driver.id, companyId, [fromDispatch.id], 'dispatch');
    expect(driverDelivered.marked).toBe(1);
    const driverRead = await service.markRead(driver.id, companyId);
    expect(driverRead).toMatchObject({ ok: true, marked: 1 });

    // Dispatch device marks driver messages delivered + read
    const dispatchDelivered = await service.markAsDelivered(driver.id, companyId, [fromDriver.id], 'driver');
    expect(dispatchDelivered.marked).toBe(1);
    const dispatchRead = await service.markDriverMessagesReadByDispatch(driver.id, companyId);
    expect(dispatchRead.marked).toBe(1);

    // Follow-up request & resolve persisted on server
    const requested = await service.updateMessageFollowUp(
      driver.id,
      companyId,
      fromDriver.id,
      'REQUEST',
      'dispatch@co.za',
    );
    expect(requested?.followUpStatus).toBe('REQUESTED');
    expect(requested?.followUpRequestedBy).toBe('dispatch@co.za');

    const resolved = await service.updateMessageFollowUp(
      driver.id,
      companyId,
      fromDriver.id,
      'RESOLVE',
      'dispatch@co.za',
    );
    expect(resolved?.followUpStatus).toBe('RESOLVED');
    expect(resolved?.followUpResolvedAt).not.toBeNull();
  });

  it('enforces tenant isolation across conversations, delivery markers, and follow-up updates', async () => {
    const { companyId: companyA } = await seedTenant(prisma, 'Tenant Alpha');
    const { companyId: companyB } = await seedTenant(prisma, 'Tenant Beta');
    const driver = await prisma.driver.create({
      data: { name: 'Alpha Driver', phone: '+27820000004', companyId: companyA, isActive: true },
    });

    const msg = await service.sendMessage(driver.id, companyA, 'Border delay', 'driver', undefined, undefined, randomUUID());

    const convosB = await service.getDriverConversations(companyB);
    expect(convosB).toHaveLength(0);

    const convosA = await service.getDriverConversations(companyA);
    expect(convosA).toHaveLength(1);
    expect(convosA[0].id).toBe(driver.id);
    expect(convosA[0].unreadCount).toBe(1);
    expect(convosA[0].lastMessage).toBe('Border delay');

    const crossDeliver = await service.markAsDelivered(driver.id, companyB, [msg.id], 'driver');
    expect(crossDeliver.marked).toBe(0);

    await expect(
      service.dispatchSend(driver.id, companyB, 'Unauthorized', randomUUID()),
    ).rejects.toBeInstanceOf(NotFoundException);

    await expect(
      service.updateMessageFollowUp(driver.id, companyB, msg.id, 'REQUEST', 'attacker@b.test'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});
