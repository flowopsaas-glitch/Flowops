import { JourneyStatus } from '@prisma/client';
import { NotFoundException } from '@nestjs/common';
import { JourneyService } from './journey.service';

/**
 * Every model call appends its name to `log`, and `withTenant` wraps its
 * callback in `begin`/`end`. That makes the log a transcript of which
 * statements ran inside a tenant context and which ran outside it — so
 * "the read and the write share a context" is asserted as an ordering, not
 * as a call count. A bare `expect(withTenant).toHaveBeenCalledTimes(1)`
 * looks like the same assertion but is not: moving the read outside the
 * closure leaves the count at one and passes.
 */
/**
 * The double keeps two views of the same model implementations: one reached
 * through the plain client, one reached through the transaction handle that
 * `withTenant` hands to its callback. Both delegate to identical code, so an
 * assertion about arguments holds either way, but each writes its own marker
 * to `log` — a call made on the plain client is recorded with a leading `!`.
 *
 * That is what lets a test assert that a read and the write it authorises
 * really share one tenant context. Counting `withTenant` calls cannot do it:
 * a read moved out of the closure but left inside the wrapper keeps the count
 * at one and passes, and so does a read that reaches past the handle to the
 * client while still sitting inside the callback.
 */
function makeService(journeyOverrides: Record<string, unknown> = {}) {
  const journey = {
    id: 'journey-1',
    status: JourneyStatus.PLANNED,
    actualStart: null,
    actualEnd: null,
    driver: { id: 'driver-1', name: 'A Driver' },
    ...journeyOverrides,
  };
  const log: string[] = [];
  // Rows are served from `state` rather than through `mockResolvedValueOnce`,
  // because that replaces a mock's implementation — and with it the wrapper
  // that writes the log. Stubbing a row the usual way would silently stop
  // recording the very call the test is trying to prove happened.
  const state: { journey: unknown; journeyUpdate: unknown } = { journey, journeyUpdate: null };

  const impl = {
    journey: {
      findFirst: async () => state.journey,
      findMany: async () => [journey],
      create: async ({ data }: any) => ({ id: 'journey-1', ...data }),
      update: async ({ data }: any) => ({ ...journey, ...data }),
    },
    journeyStage: {
      // Two callers, two predicates: addStage asks whether a stage number is
      // already taken (answer: no), sendUpdate asks whether a stage id belongs
      // to the journey (answer: yes). A single canned null would let the
      // second one throw and the test would stop before reaching the read it
      // is there to cover.
      findFirst: async ({ where }: any) =>
        where?.stageNumber !== undefined ? null : { id: 'stage-1' },
      create: async ({ data }: any) => ({ id: 'stage-1', ...data }),
    },
    driver: { findFirst: async () => ({ id: 'driver-1' }) },
    journeyUpdate: {
      findMany: async () => [{ id: 'update-1', journeyId: journey.id, stage: null }],
      findFirst: async () => state.journeyUpdate,
      update: async ({ data }: any) => ({ id: 'update-1', ...data }),
      create: async ({ data }: any) => ({ id: 'update-1', ...data }),
    },
  };

  const view = (unscoped: boolean) => {
    const wrap = (name: string, fn: (...args: any[]) => Promise<unknown>) =>
      jest.fn(async (...args: any[]) => {
        log.push(unscoped ? `!${name}` : name);
        return fn(...args);
      });
    return {
      journey: {
        findFirst: wrap('journey.findFirst', impl.journey.findFirst),
        findMany: wrap('journey.findMany', impl.journey.findMany),
        create: wrap('journey.create', impl.journey.create),
        update: wrap('journey.update', impl.journey.update),
      },
      journeyStage: {
        findFirst: wrap('journeyStage.findFirst', impl.journeyStage.findFirst),
        create: wrap('journeyStage.create', impl.journeyStage.create),
      },
      driver: {
        findFirst: wrap('driver.findFirst', impl.driver.findFirst),
      },
      journeyUpdate: {
        findMany: wrap('journeyUpdate.findMany', impl.journeyUpdate.findMany),
        findFirst: wrap('journeyUpdate.findFirst', impl.journeyUpdate.findFirst),
        update: wrap('journeyUpdate.update', impl.journeyUpdate.update),
        create: wrap('journeyUpdate.create', impl.journeyUpdate.create),
      },
    };
  };

  const client = view(true);
  const tx = view(false);

  const prisma: any = {
    ...client,
    withTenant: jest.fn(async (companyId: string, fn: (db: unknown) => Promise<unknown>) => {
      if (typeof companyId !== 'string' || companyId.trim() === '') {
        throw new Error('withTenant requires a non-empty companyId');
      }
      log.push('begin');
      try {
        return await fn(tx);
      } finally {
        log.push('end');
      }
    }),
    scoped: jest.fn(async (companyId: string, db: unknown, fn: (d: unknown) => Promise<unknown>) =>
      db ? fn(db) : prisma.withTenant(companyId, fn),
    ),
  };
  const audit = { record: jest.fn(async () => undefined) };
  // `db` is the handle the service sees inside `withTenant`; `prisma` is the
  // plain client. Assertions about arguments read `db`, because that is where
  // every call should now be made — anything still landing on `prisma` is a
  // statement that escaped the tenant context.
  return { service: new JourneyService(prisma as any, audit as any), prisma, db: tx, journey, audit, log, state };
}

describe('JourneyService', () => {
  it('leaves no statement outside a tenant context across every entry point', async () => {
    const { service, log } = makeService();

    await service.createJourney('company-1', { reference: 'J-1', driverId: 'driver-1' });
    await service.addStage('company-1', 'journey-1', { stageNumber: 1, type: 'PICKUP' as any });
    await service.assignDriver('company-1', 'journey-1', 'driver-1');
    await service.getJourney('company-1', 'journey-1');
    await service.listJourneys('company-1');
    await service.updateJourneyStatus('company-1', 'journey-1', JourneyStatus.COMPLETED);
    await service.sendUpdate('driver-1', 'company-1', 'journey-1', {
      type: 'STATUS' as any,
      message: 'At the depot',
      // Carries a stageId so the optional stage-ownership check runs too;
      // without it that read is never reached and a mutation in it passes.
      stageId: 'stage-1',
    } as any);

    // The ordering tests below cover three methods statement by statement.
    // This one covers the rest, so a site reverted to a bare
    // `this.prisma.<model>` is named here rather than left for a reader to
    // notice. Worth having: listJourneys was unscoped and the three ordering
    // tests did not notice, because none of them call it.
    expect(log.filter((entry) => entry.startsWith('!'))).toEqual([]);
  });

  it('reads and writes a journey list inside one tenant context', async () => {
    const { service, log } = makeService();

    await service.listJourneys('company-1');

    expect(log).toEqual(['begin', 'journey.findMany', 'end']);
  });

  describe('getJourneyUpdates', () => {
    it('returns the journey driver from the valid Journey relation', async () => {
      const { service, db } = makeService();

      const updates = await service.getJourneyUpdates('company-1', 'journey-1');

      expect(db.journey.findFirst).toHaveBeenCalledWith({
        where: { id: 'journey-1', companyId: 'company-1' },
        select: { id: true, driver: { select: { id: true, name: true } } },
      });
      expect(db.journeyUpdate.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: { journeyId: 'journey-1', companyId: 'company-1' },
        include: { stage: { select: { id: true, stageNumber: true, type: true, locationName: true } } },
      }));
      expect(updates[0].driver).toEqual({ id: 'driver-1', name: 'A Driver' });
    });

    it('reads the journey and its updates inside one tenant context', async () => {
      const { service, log } = makeService();

      await service.getJourneyUpdates('company-1', 'journey-1');

      // The journey lookup is what authorises the listing. Split across two
      // connections, a journey revoked in between would still have its updates
      // listed against the snapshot from before.
      expect(log).toEqual(['begin', 'journey.findFirst', 'journeyUpdate.findMany', 'end']);
    });

    it('rejects a journey that does not belong to the tenant', async () => {
      const { service, db, state } = makeService();
      state.journey = null;

      await expect(service.getJourneyUpdates('company-1', 'journey-1')).rejects.toThrow(
        NotFoundException,
      );
      expect(db.journeyUpdate.findMany).not.toHaveBeenCalled();
    });
  });

  describe('updateJourneyStatus', () => {
    it('stamps actualStart when a planned journey enters transit', async () => {
      const { service, db } = makeService();

      await service.updateJourneyStatus('company-1', 'journey-1', JourneyStatus.IN_TRANSIT);

      expect(db.journey.update).toHaveBeenCalledWith(expect.objectContaining({
        where: { id: 'journey-1' },
        data: { status: JourneyStatus.IN_TRANSIT, actualStart: expect.any(Date) },
      }));
    });

    it('does not replace the first actual start or completion timestamp', async () => {
      const actualStart = new Date('2026-10-01T10:00:00.000Z');
      const actualEnd = new Date('2026-10-01T12:00:00.000Z');
      const { service, db } = makeService({ actualStart, actualEnd });

      await service.updateJourneyStatus('company-1', 'journey-1', JourneyStatus.COMPLETED);

      expect(db.journey.update).toHaveBeenCalledWith(expect.objectContaining({
        data: { status: JourneyStatus.COMPLETED },
      }));
    });

    it('decides the timestamps against the row it is about to update', async () => {
      const { service, log } = makeService();

      await service.updateJourneyStatus('company-1', 'journey-1', JourneyStatus.COMPLETED);

      // Whether actualEnd gets stamped is decided by the row the service
      // reads. On two connections a concurrent transition could set it in
      // between and this write would silently re-stamp the first completion.
      expect(log).toEqual(['begin', 'journey.findFirst', 'journey.update', 'end']);
    });

    it('does not write a transition for a journey from another tenant', async () => {
      const { service, db, state } = makeService();
      state.journey = null;

      await expect(
        service.updateJourneyStatus('company-1', 'journey-1', JourneyStatus.COMPLETED),
      ).rejects.toThrow(NotFoundException);
      expect(db.journey.update).not.toHaveBeenCalled();
    });
  });

  describe('acknowledgeUpdate', () => {
    it('refuses to acknowledge an update the tenant does not own', async () => {
      const { service, db } = makeService();

      await expect(service.acknowledgeUpdate('company-1', 'update-1', 'user-1')).rejects.toThrow(
        NotFoundException,
      );
      expect(db.journeyUpdate.update).not.toHaveBeenCalled();
    });

    it('checks ownership and flips the status inside one context', async () => {
      const { service, db, log, state } = makeService();
      state.journeyUpdate = {
        id: 'update-1',
        journeyId: 'journey-1',
        journey: { id: 'journey-1', driverId: 'driver-1' },
      };

      await service.acknowledgeUpdate('company-1', 'update-1', 'user-1');

      // The lookup is the authorisation for the write, so they must not be
      // separated by a commit that could let the row change in between.
      expect(log).toEqual(['begin', 'journeyUpdate.findFirst', 'journeyUpdate.update', 'end']);
      expect(db.journeyUpdate.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'update-1' } }),
      );
    });

    it('still records the owning journey on the audit trail', async () => {
      const { service, audit, state } = makeService();
      state.journeyUpdate = {
        id: 'update-1',
        journeyId: 'journey-1',
        journey: { id: 'journey-1', driverId: 'driver-1' },
      };

      await service.acknowledgeUpdate('company-1', 'update-1', 'user-1');

      // The audit sits outside the transaction, so it can only name the
      // journey if the read hands the row back out of the closure.
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({ metadata: { journeyId: 'journey-1' } }),
      );
    });
  });
});
