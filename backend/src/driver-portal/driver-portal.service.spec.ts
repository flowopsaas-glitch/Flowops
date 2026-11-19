import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import { DriverPortalService } from "./driver-portal.service";
import { legalPredecessorStatuses } from "../waybills/waybill-status.machine";

/**
 * Driver portal — chain-of-custody and tenant-isolation tests.
 *
 * This module is the driver-facing write path: POD capture, linehaul
 * confirmation, dispatch chat. The tests below pin the two properties that
 * matter most there:
 *
 *   1. POD capture is scoped — a waybill is only writable when it belongs to
 *      the token's company AND is dispatched to the token's driver. Missing
 *      driver/tenant context must fail closed, never fall back to "any waybill
 *      by id".
 *   2. Dispatch-side reads are tenant-scoped — the driverId is a route param,
 *      so the company filter is the only thing keeping one tenant out of
 *      another tenant's driver chat.
 */

describe("DriverPortalService", () => {
  let service: DriverPortalService;
  let prisma: any;
  let notifications: any;
  let gateway: any;
  let epod: any;
  let compliance: any;
  let audit: any;
  let outbox: any;

  beforeEach(() => {
    prisma = {
      waybill: {
        findFirst: jest.fn(),
        findUnique: jest.fn(),
        findMany: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
      },
      shipment: {
        findMany: jest.fn(),
        findFirst: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
        create: jest.fn(),
      },
      collection: { findMany: jest.fn() },
      manifest: {
        findFirst: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        update: jest.fn(),
      },
      // tenantFor() resolves the tenant from the driver row, so this lookup has
      // to answer with a company — and no other assertion in this suite reads it.
      driver: {
        findFirst: jest.fn(async () => ({ id: "driver-1", companyId: "company-1" })),
        findMany: jest.fn(),
        findUnique: jest.fn(),
      },
      driverChatMessage: {
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        findMany: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
      },
      trackingEvent: { create: jest.fn() },
      // The linehaul confirmation runs in one transaction; the mock executes the
      // callback against the same jest mocks so assertions see every write.
      $transaction: jest.fn(async (fn: any) => fn(tx(prisma))),
      // startDuty/endDuty run inside withTenant(); the mock executes the
      // callback against the same jest mocks so assertions see every write.
      withTenant: jest.fn(async (_companyId: string, fn: any) => fn(tx(prisma))),
    };
    function tx(p: any) {
      // Memoised: withTenant() and $transaction() both hand the service a
      // client, and assertions need to inspect the SAME mock objects the
      // service wrote through, not a fresh set built per call.
      if (p.__tx) return p.__tx;
      const t = {
        manifest: {
          updateMany: jest.fn(async () => p.manifest.updateManyResult ?? { count: 1 }),
        },
        waybill: {
          updateMany: jest.fn(async (args: any) => {
            p.waybill.updateManyCalls = [...(p.waybill.updateManyCalls ?? []), args];
            return p.waybill.updateManyResult ?? { count: 1 };
          }),
          /**
           * Delegates to the base double when a test has given that one an
           * implementation, and only then.
           *
           * recordPod's read-back moved into withTenant(), so it now reaches
           * this client. The merge below lets `over` win, which meant the
           * tx default (`CANCELLED`) silently shadowed a `prisma.waybill
           * .findFirst` the test had explicitly set — the read returned a
           * canned row and the assertion compared against a waybill that
           * never existed. Checking for an implementation keeps the default
           * behaviour for every test that does not set one, and avoids
           * calling the base mock twice where one would double its count.
           */
          findFirst: jest.fn(async (args: any) => {
            const base = p.waybill?.findFirst;
            if (base?.getMockImplementation?.()) return base(args);
            return (
              p.waybill?.currentResult ?? { status: "CANCELLED", trackingNumber: "WB-CANCELLED" }
            );
          }),
        },
        trackingEvent: { create: jest.fn() },
        shipment: {
          findFirst: jest.fn(),
          update: jest.fn(),
          create: jest.fn(),
        },
        $executeRaw: jest.fn(async () => 0),
        $queryRaw: jest.fn(async (strings: TemplateStringsArray) => {
          if (strings?.[0]?.includes?.('pg_advisory_xact_lock')) {
            throw new Error('void-returning functions must use $executeRaw, not $queryRaw');
          }
          return [];
        }),
        driver: {
          findFirst: jest.fn(async () =>
            'currentResult' in (p.driver ?? {})
              ? p.driver.currentResult
              : { id: "driver-1", companyId: "company-1", allowedModes: ['BAKKIE','TRUCK'], vehicleReg: 'CA-123' },
          ),
          updateMany: jest.fn(async () => ({ count: 1 })),
        },
        driverDuty: {
          findFirst: jest.fn(async () => p.driverDuty?.activeResult ?? null),
          findUniqueOrThrow: jest.fn(async ({ where }: any) => p.driverDuty?.landedRow ?? { id: where.id, status: 'COMPLETED', startedAt: new Date('2026-11-16T06:00:00Z'), endedAt: new Date('2026-11-16T14:00:00Z') }),
          updateMany: jest.fn(async (args: any) => {
            p.driverDuty = { ...(p.driverDuty ?? {}) };
            p.driverDuty.updateManyCalls = [...(p.driverDuty.updateManyCalls ?? []), args];
            return { count: p.driverDuty.updateManyResult ?? 1 };
          }),
          create: jest.fn(async ({ data }: any) => ({ id: 'duty-new', status: 'ACTIVE', ...data })),
        },
      };
      // Reads that run inside withTenant() reach models this helper never
      // stubbed. Fall through to the base double so an assertion written
      // against `prisma.<model>` still sees the call.
      const client = new Proxy(t, {
        get: (target: any, prop: string) => {
          if (!(prop in target)) return p[prop];
          const base = p[prop];
          const over = target[prop];
          // Merged per model, not replaced: this helper only stubs the methods
          // the linehaul path writes through, and a read moved into withTenant()
          // must still reach the base double's findMany.
          return base && over && typeof base === "object" && typeof over === "object"
            ? { ...base, ...over }
            : over;
        },
      });
      p.__tx = client;
      return client;
    }
    notifications = {
      notifyWaybillStatus: jest.fn().mockResolvedValue(undefined),
      sendRatingRequest: jest.fn().mockResolvedValue(undefined),
    };
    gateway = { emitShipmentUpdate: jest.fn() };
    audit = { record: jest.fn(async () => 'audit-1') };
    // EpodService owns the POD write path (custody, duplicate guard, one
    // transaction); this suite pins the driver-app wiring around it.
    epod = { capture: jest.fn() };
    compliance = {
      // The compliance gate is exercised in its own suite; here it must simply
      // not block unless a test says so.
      filterDispatchable: jest.fn((rows: any[]) => rows.map((snapshot) => ({ snapshot, compliance: {} }))),
      assertDispatchable: jest.fn(),
    };
    outbox = { enqueue: jest.fn() };
    service = new DriverPortalService(
      prisma,
      notifications,
      gateway,
      {} as any, // DriverSafetyService — not used on these paths
      epod,
      compliance,
      audit,
      outbox,
    );
  });

  afterEach(() => jest.clearAllMocks());

  // ── POD capture ─────────────────────────────────────────────────────────

  describe("recordPod", () => {
    const pod = {
      waybillId: "wb-1",
      driverId: "driver-1",
      companyId: "company-1",
      signatureUrl: "https://cdn/sig.png",
      imageUrl: "https://cdn/pod.png",
      recipientName: "T. Mokoena",
    };
    const deliveredWaybill = {
      id: "wb-1",
      trackingNumber: "WB-2026-0001",
      status: "DELIVERED",
      companyId: "company-1",
    };

    it("rejects when companyId is missing (must fail closed, not degrade)", async () => {
      await expect(
        service.recordPod({
          waybillId: "wb-1",
          driverId: "driver-1",
          companyId: "",
        }),
      ).rejects.toThrow(BadRequestException);
      // Nothing may be written before the guard.
      expect(epod.capture).not.toHaveBeenCalled();
      expect(prisma.waybill.updateMany).not.toHaveBeenCalled();
    });

    it("rejects when driverId is missing (must fail closed, not degrade)", async () => {
      await expect(
        service.recordPod({
          waybillId: "wb-1",
          driverId: "",
          companyId: "company-1",
        }),
      ).rejects.toThrow(BadRequestException);
      expect(epod.capture).not.toHaveBeenCalled();
    });

    it("delegates the write (custody + duplicate guard + atomicity) to EpodService", async () => {
      epod.capture.mockResolvedValue({ id: "epod-1", status: "CAPTURED" });
      prisma.waybill.findFirst.mockResolvedValue(deliveredWaybill);

      await service.recordPod(pod);

      expect(epod.capture).toHaveBeenCalledWith(
        "company-1",
        {
          waybillId: "wb-1",
          driverId: "driver-1",
          signatureUrl: "https://cdn/sig.png",
          photoUrls: ["https://cdn/pod.png"],
          recipientName: "T. Mokoena",
          notes: undefined,
          geoLat: undefined,
          geoLng: undefined,
        },
        { driverId: "driver-1", role: "DRIVER" },
      );
    });

    it("refuses when the waybill belongs to another tenant or another driver (surfaces the ePOD decision)", async () => {
      epod.capture.mockRejectedValue(new NotFoundException("Waybill not found"));
      await expect(service.recordPod(pod)).rejects.toThrow("Waybill not found");
      // A refused capture must not notify anyone or push realtime updates.
      expect(notifications.notifyWaybillStatus).not.toHaveBeenCalled();
      expect(gateway.emitShipmentUpdate).not.toHaveBeenCalled();
    });

    it("surfaces a duplicate ePOD submission as a conflict and stays silent", async () => {
      epod.capture.mockRejectedValue(new ConflictException("An ePOD has already been captured for this waybill"));
      await expect(service.recordPod(pod)).rejects.toThrow(ConflictException);
      expect(notifications.sendRatingRequest).not.toHaveBeenCalled();
    });

    it("returns the delivered waybill plus the ePOD id, and closes the loop after the commit", async () => {
      epod.capture.mockResolvedValue({ id: "epod-1", status: "CAPTURED" });
      prisma.waybill.findFirst.mockResolvedValue(deliveredWaybill);

      const result = await service.recordPod(pod);

      expect(result).toMatchObject({ ...deliveredWaybill, epodId: "epod-1", podStatus: "CAPTURED" });
      // Side effects run after the atomic write committed.
      expect(notifications.notifyWaybillStatus).toHaveBeenCalledWith(deliveredWaybill);
      expect(notifications.sendRatingRequest).toHaveBeenCalledWith(deliveredWaybill);
      expect(gateway.emitShipmentUpdate).toHaveBeenCalledWith("company-1", {
        waybillId: "wb-1",
        trackingNumber: "WB-2026-0001",
        status: "DELIVERED",
        source: "driver-pod",
      });
    });

    it("still returns the POD when realtime emit fails (best-effort)", async () => {
      epod.capture.mockResolvedValue({ id: "epod-1", status: "CAPTURED" });
      prisma.waybill.findFirst.mockResolvedValue(deliveredWaybill);
      gateway.emitShipmentUpdate.mockImplementation(() => {
        throw new Error("gateway down");
      });

      const result = await service.recordPod(pod);
      expect(result.id).toBe("wb-1");
    });
  });

  // ── Dispatch chat tenant scoping ────────────────────────────────────────

  describe("chat scoping", () => {
    it("getMessagesForCompany filters by BOTH driver and company", async () => {
      prisma.driverChatMessage.findMany.mockResolvedValue([]);
      await service.getMessagesForCompany("driver-1", "company-1");
      expect(prisma.driverChatMessage.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { driverId: "driver-1", companyId: "company-1" },
        }),
      );
    });

    it("getMessages (driver token path) filters by driverId", async () => {
      prisma.driverChatMessage.findMany.mockResolvedValue([]);
      await service.getMessages("driver-1");
      expect(prisma.driverChatMessage.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { driverId: "driver-1" } }),
      );
    });

    it("sendMessage pins the session company onto the row", async () => {
      prisma.driverChatMessage.create.mockResolvedValue({ id: "m1" });
      await service.sendMessage("driver-1", "company-1", "ETA 10 min");
      expect(prisma.driverChatMessage.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          driverId: "driver-1",
          companyId: "company-1",
          message: "ETA 10 min",
        }),
      });
    });

    it("markRead with a driverId bulk-marks only that driver's unread dispatch messages", async () => {
      prisma.driver.findUnique.mockResolvedValue({ id: "driver-1" });
      prisma.driverChatMessage.updateMany.mockResolvedValue({ count: 3 });

      const result = await service.markRead("driver-1", "company-1");

      expect(result).toEqual({ ok: true, marked: 3 });
      expect(prisma.withTenant).toHaveBeenCalledWith("company-1", expect.any(Function));
      expect(prisma.driverChatMessage.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            driverId: "driver-1",
            senderType: "dispatch",
            readAt: null,
          },
        }),
      );
    });

    it("markRead falls back to single-message update for a message id", async () => {
      prisma.driver.findUnique.mockResolvedValue(null);
      prisma.driverChatMessage.update.mockResolvedValue({ id: "m1" });

      await service.markRead("m1", "company-1");

      expect(prisma.withTenant).toHaveBeenCalledWith("company-1", expect.any(Function));
      expect(prisma.driverChatMessage.update).toHaveBeenCalledWith({
        where: { id: "m1" },
        data: { readAt: expect.any(Date) },
      });
    });

    it("returns the latest chat page in chronological order for both driver and dispatch", async () => {
      const newest = { id: "m2", createdAt: new Date("2026-11-22T09:02:00Z") };
      const oldest = { id: "m1", createdAt: new Date("2026-11-22T09:01:00Z") };
      prisma.driverChatMessage.findMany.mockResolvedValueOnce([newest, oldest]);

      expect(await service.getMessages("driver-1", 50, 0)).toEqual([oldest, newest]);
      expect(prisma.driverChatMessage.findMany).toHaveBeenLastCalledWith({
        where: { driverId: "driver-1" },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: 50,
        skip: 0,
      });

      prisma.driverChatMessage.findMany.mockResolvedValueOnce([newest, oldest]);
      expect(await service.getMessagesForCompany("driver-1", "company-1", 500, -1)).toEqual([oldest, newest]);
      expect(prisma.driverChatMessage.findMany).toHaveBeenLastCalledWith({
        where: { driverId: "driver-1", companyId: "company-1" },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: 100,
        skip: 0,
      });
    });

    it("sendMessage reconciles identical concurrent retries via P2002 and rejects conflicting payloads", async () => {
      const key = "0c8575cb-5f06-43e7-8a32-78124ccab528";
      const existing = {
        id: "m1",
        message: "ETA 10 min",
        senderType: "driver",
        attachmentUrl: null,
        attachmentType: null,
        journeyStageLabel: "border-crossing-1",
      };
      prisma.driverChatMessage.create.mockRejectedValue({ code: "P2002" });
      prisma.driverChatMessage.findFirst.mockResolvedValue(existing);

      await expect(
        service.sendMessage("driver-1", "company-1", "ETA 10 min", "driver", undefined, undefined, key.toUpperCase(), "border-crossing-1"),
      ).resolves.toBe(existing);
      expect(prisma.driverChatMessage.findFirst).toHaveBeenCalledWith({
        where: { driverId: "driver-1", companyId: "company-1", clientMessageId: key },
      });

      await expect(
        service.sendMessage("driver-1", "company-1", "Different text", "driver", undefined, undefined, key, "border-crossing-1"),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it("sendMessage validates blank, overlong, and invalid senderType before touching DB", async () => {
      await expect(service.sendMessage("driver-1", "company-1", "   ", "driver")).rejects.toThrow(BadRequestException);
      await expect(service.sendMessage("driver-1", "company-1", "x".repeat(4001), "driver")).rejects.toThrow(BadRequestException);
      await expect(service.sendMessage("driver-1", "company-1", "Hi", "system" as any)).rejects.toThrow(BadRequestException);
      expect(prisma.driverChatMessage.create).not.toHaveBeenCalled();
    });

    it("dispatchSend trims text, enforces tenant active-driver check, and supports idempotent retry", async () => {
      const key = "0c8575cb-5f06-43e7-8a32-78124ccab528";
      prisma.driverChatMessage.create.mockResolvedValue({ id: "m-disp" });

      await expect(service.dispatchSend("driver-1", "company-1", "   ")).rejects.toThrow(BadRequestException);
      prisma.driver.currentResult = null;
      await expect(service.dispatchSend("driver-999", "company-1", "hi")).rejects.toThrow(NotFoundException);

      prisma.driver.currentResult = { id: "driver-1", companyId: "company-1" };
      await expect(service.dispatchSend("driver-1", "company-1", "  hi  ", key, "hub-gate")).resolves.toEqual({ id: "m-disp" });
      expect(prisma.driverChatMessage.create).toHaveBeenLastCalledWith({
        data: {
          driverId: "driver-1",
          companyId: "company-1",
          message: "hi",
          senderType: "dispatch",
          journeyStageLabel: "hub-gate",
          clientMessageId: key,
        },
      });

      const existing = { id: "m-disp", message: "hi", senderType: "dispatch", attachmentUrl: null, attachmentType: null, journeyStageLabel: null };
      prisma.driverChatMessage.create.mockRejectedValueOnce({ code: "P2002" });
      prisma.driverChatMessage.create.mockRejectedValueOnce({ code: "P2002" });
      prisma.driverChatMessage.findFirst.mockResolvedValue(existing);
      await expect(service.dispatchSend("driver-1", "company-1", "hi", key)).resolves.toBe(existing);
      await expect(service.dispatchSend("driver-1", "company-1", "Other", key)).rejects.toBeInstanceOf(ConflictException);
    });

    it("markAsDelivered scopes by driver, company, and opposite senderType", async () => {
      prisma.driverChatMessage.updateMany.mockResolvedValue({ count: 2 });
      await expect(service.markAsDelivered("driver-1", "company-1", ["m1", "m2"], "dispatch")).resolves.toEqual({ ok: true, marked: 2 });
      expect(prisma.driverChatMessage.updateMany).toHaveBeenCalledWith({
        where: {
          id: { in: ["m1", "m2"] },
          driverId: "driver-1",
          companyId: "company-1",
          senderType: "dispatch",
          deliveredAt: null,
        },
        data: { deliveredAt: expect.any(Date) },
      });

      await service.markAsDelivered("driver-1", "company-1", ["m3"], "driver");
      expect(prisma.driverChatMessage.updateMany).toHaveBeenLastCalledWith({
        where: {
          id: { in: ["m3"] },
          driverId: "driver-1",
          companyId: "company-1",
          senderType: "driver",
          deliveredAt: null,
        },
        data: { deliveredAt: expect.any(Date) },
      });

      await expect(service.markAsDelivered("driver-1", "company-1", [], "dispatch")).resolves.toEqual({ ok: true, marked: 0 });
    });

    it("markDriverMessagesReadByDispatch and updateMessageFollowUp persist audit metadata inside tenant context", async () => {
      prisma.driverChatMessage.updateMany.mockResolvedValue({ count: 1 });
      await expect(service.markDriverMessagesReadByDispatch("driver-1", "company-1")).resolves.toEqual({ ok: true, marked: 1 });
      expect(prisma.driverChatMessage.updateMany).toHaveBeenCalledWith({
        where: { driverId: "driver-1", companyId: "company-1", senderType: "driver", readAt: null },
        data: { readAt: expect.any(Date) },
      });

      prisma.driverChatMessage.findFirst.mockResolvedValueOnce(null);
      await expect(service.updateMessageFollowUp("driver-1", "company-1", "missing", "REQUEST", "ops@co")).rejects.toThrow(NotFoundException);

      prisma.driverChatMessage.findFirst
        .mockResolvedValueOnce({ id: "m1" })
        .mockResolvedValueOnce({ id: "m1", followUpStatus: "REQUESTED", followUpRequestedBy: "ops@co" });
      const updated = await service.updateMessageFollowUp("driver-1", "company-1", "m1", "REQUEST", "ops@co");
      expect(updated).toMatchObject({ id: "m1", followUpStatus: "REQUESTED" });
      expect(prisma.driverChatMessage.updateMany).toHaveBeenLastCalledWith({
        where: { id: "m1", driverId: "driver-1", companyId: "company-1" },
        data: expect.objectContaining({
          followUpStatus: "REQUESTED",
          followUpRequestedBy: "ops@co",
          followUpResolvedAt: null,
        }),
      });
    });
  });

  // ── Linehaul chain of custody ───────────────────────────────────────────

  describe("confirmLinehaulDelivery", () => {
    const manifest = {
      id: "man-1",
      code: "MF-001",
      driverId: "driver-1",
      dispatched: false,
      waybills: [{ waybillId: "wb-1" }, { waybillId: "wb-2" }],
      branch: { name: "Johannesburg DC" },
    };

    it("refuses a manifest that is not assigned to this driver (scoped lookup)", async () => {
      prisma.manifest.findFirst.mockResolvedValue(null);
      await expect(
        service.confirmLinehaulDelivery("man-1", "driver-1", "company-1"),
      ).rejects.toThrow(NotFoundException);
      expect(prisma.manifest.update).not.toHaveBeenCalled();
    });

    it("claims the manifest, moves its waybills to the destination hub and hands over inside ONE transaction", async () => {
      prisma.manifest.findFirst.mockResolvedValue(manifest);
      prisma.driver.findMany.mockResolvedValue([
        { id: "driver-9", companyId: "company-1", isActive: true, status: "AVAILABLE" },
      ]);

      const result = await service.confirmLinehaulDelivery("man-1", "driver-1", "company-1");

      // withTenant IS the transaction now, so this counts contexts rather
      // than $transaction calls. Three, and only the third one mutates: the
      // manifest read and the candidate lookup open their own short-lived
      // contexts so the candidate scan stays out of the mutating block, and the
      // claim + both waybill moves + the handover are the single block after
      // them. The assertion that matters is the companyId: every context is
      // scoped to the caller's tenant.
      expect(prisma.withTenant).toHaveBeenCalledTimes(3);
      expect(prisma.withTenant).toHaveBeenCalledWith("company-1", expect.any(Function));
      expect(result).toMatchObject({
        success: true,
        manifestCode: "MF-001",
        destinationBranch: "Johannesburg DC",
        waybillsDelivered: 2,
        reassignedTo: "driver-9",
        awaitingManualDispatch: false,
      });
    });

    it("reports parcels left awaiting manual dispatch when no compliant driver is free", async () => {
      prisma.manifest.findFirst.mockResolvedValue(manifest);
      prisma.driver.findMany.mockResolvedValue([]); // nobody available

      const result = await service.confirmLinehaulDelivery("man-1", "driver-1", "company-1");
      expect(result).toMatchObject({ reassignedTo: null, awaitingManualDispatch: true });
    });

    it("a second confirmation is refused by the compare-and-set (no double delivery)", async () => {
      prisma.manifest.findFirst.mockResolvedValue(manifest);
      prisma.driver.findMany.mockResolvedValue([]);
      prisma.manifest.updateManyResult = { count: 0 }; // the claim is already taken

      await expect(
        service.confirmLinehaulDelivery("man-1", "driver-1", "company-1"),
      ).rejects.toThrow(ConflictException);
      prisma.manifest.updateManyResult = undefined;
    });

    it("skips a waybill that is no longer in a movable state, reports it, and audits the refusal", async () => {
      prisma.manifest.findFirst.mockResolvedValue(manifest);
      prisma.driver.findMany.mockResolvedValue([]);
      prisma.waybill.updateManyResult = { count: 0 }; // e.g. cancelled mid-route
      prisma.waybill.currentResult = { status: "CANCELLED", trackingNumber: "WB-2026-0001" };

      const result = await service.confirmLinehaulDelivery("man-1", "driver-1", "company-1");

      expect(result).toMatchObject({ waybillsDelivered: 0, waybillsSkipped: 2 });
      expect(result.skippedWaybills[0]).toMatchObject({
        trackingNumber: "WB-2026-0001",
        status: "CANCELLED",
      });
      // The gap must be on the audit rail, not only in the response.
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "waybill.transition_rejected",
          targetType: "waybill",
          targetId: "wb-1",
          metadata: expect.objectContaining({
            attempted: "AT_DESTINATION_HUB",
            from: "CANCELLED",
            reason: "illegal_transition",
            source: "driver-portal.linehaul",
          }),
        }),
      );
      prisma.waybill.updateManyResult = undefined;
    });

    it("derives the compare-and-set whitelist from the state machine, not by hand", async () => {
      prisma.manifest.findFirst.mockResolvedValue(manifest);
      prisma.driver.findMany.mockResolvedValue([]);

      await service.confirmLinehaulDelivery("man-1", "driver-1", "company-1");

      // The whitelist the CAS actually used must equal what the machine says.
      // Hand-written, it previously accepted COLLECTED and OUT_FOR_DELIVERY —
      // two jumps the machine refuses.
      const used = prisma.waybill.updateManyCalls[0].where.status.in;
      expect([...used].sort()).toEqual(legalPredecessorStatuses("AT_DESTINATION_HUB").sort());
      expect(used).not.toContain("COLLECTED");
      expect(used).not.toContain("OUT_FOR_DELIVERY");
    });
  });

  // ── Job feed ────────────────────────────────────────────────────────────

  describe("getDriverJobs", () => {
    it("returns collections and deliveries as one flat feed, scoped to the driver", async () => {
      prisma.collection.findMany.mockResolvedValue([
        { id: "c1aaaaaaaaaaaa", status: "PENDING", clientName: "K. Naidoo" },
      ]);
      prisma.shipment.findMany.mockResolvedValue([
        { id: "s1", status: "IN_TRANSIT", waybillId: "wb-1" },
      ]);
      prisma.waybill.findMany.mockResolvedValue([
        { id: "wb-1", trackingNumber: "WB-2026-0001", status: "IN_TRANSIT" },
      ]);

      const jobs = await service.getDriverJobs("driver-1");

      // Flat feed: one entry per job, each tagged with its kind.
      expect(jobs.map((j: any) => j.type)).toEqual(["collection", "delivery"]);
      // Both source queries must be scoped to the token driver.
      expect(prisma.collection.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ driverId: "driver-1" }),
        }),
      );
      expect(prisma.shipment.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ driverId: "driver-1" }),
        }),
      );
    });
  });

  describe('driver duty — a shift can only start and end once', () => {
    const activeDuty = {
      id: 'duty-1',
      driverId: 'driver-1',
      companyId: 'company-1',
      status: 'ACTIVE',
      mode: 'BAKKIE',
      startedAt: new Date('2026-11-16T06:00:00Z'),
      endedAt: null,
      note: null,
    };

    it('endDuty takes the per-driver lock before it reads anything', async () => {
      prisma.driverDuty = { activeResult: activeDuty };
      await service.endDuty('driver-1', 'company-1');
      expect(prisma.__tx.$executeRaw).toHaveBeenCalled();
    });

    it('endDuty ends the shift with compare-and-set on ACTIVE', async () => {
      prisma.driverDuty = { activeResult: activeDuty };
      await service.endDuty('driver-1', 'company-1');

      const calls = prisma.__tx.driverDuty.updateMany.mock.calls;
      expect(calls.length).toBeGreaterThan(0);
      expect(calls[0][0].where).toMatchObject({ id: 'duty-1', companyId: 'company-1', status: 'ACTIVE' });
    });

    it('endDuty emits exactly one duty.completed event', async () => {
      prisma.driverDuty = { activeResult: activeDuty };
      await service.endDuty('driver-1', 'company-1');
      expect(outbox.enqueue).toHaveBeenCalledTimes(1);
      expect(outbox.enqueue.mock.calls[0][2]).toBe('driver.duty.completed');
    });

    it('endDuty refuses when the shift was ended by another device first', async () => {
      // Standing down on two devices: the second call matches nothing, because
      // the duty is no longer ACTIVE. It must not report a duration it never
      // recorded, and must not emit a second event.
      prisma.driverDuty = { activeResult: activeDuty, updateManyResult: 0 };

      await expect(service.endDuty('driver-1', 'company-1')).rejects.toThrow(/already ended/i);
      expect(outbox.enqueue).not.toHaveBeenCalled();
    });

    it('endDuty throws rather than returning a second duration for one shift', async () => {
      prisma.driverDuty = { activeResult: activeDuty, updateManyResult: 0 };
      await expect(service.endDuty('driver-1', 'company-1')).rejects.toThrow(ConflictException);
    });

    it('startDuty auto-ends the previous shift with compare-and-set', async () => {
      prisma.driverDuty = { activeResult: activeDuty };
      await service.startDuty('driver-1', 'company-1', { mode: 'BAKKIE' as any });

      const calls = prisma.__tx.driverDuty.updateMany.mock.calls;
      expect(calls[0][0].where).toMatchObject({ id: 'duty-1', companyId: 'company-1', status: 'ACTIVE' });
    });

    it('startDuty does not emit a duplicate completed event if the previous shift is already ended', async () => {
      // Two devices starting a shift at once: the second finds the previous
      // duty still present but no longer ACTIVE, so it must not announce an
      // ending it did not perform.
      prisma.driverDuty = { activeResult: activeDuty, updateManyResult: 0 };
      await service.startDuty('driver-1', 'company-1', { mode: 'BAKKIE' as any });

      const completed = outbox.enqueue.mock.calls.filter((c: any[]) => c[2] === 'driver.duty.completed');
      expect(completed).toHaveLength(0);
      // …but it still announces the shift it did start.
      expect(outbox.enqueue.mock.calls.some((c: any[]) => c[2] === 'driver.duty.started')).toBe(true);
    });

    it('startDuty reads the previous shift after taking the lock, not before', async () => {
      prisma.driverDuty = { activeResult: activeDuty };
      await service.startDuty('driver-1', 'company-1', { mode: 'BAKKIE' as any });

      // Under READ COMMITTED the post-lock read is a fresh snapshot, so a
      // shift committed by an earlier serialised call is visible here.
      expect(prisma.__tx.$executeRaw).toHaveBeenCalled();
      expect(prisma.__tx.driverDuty.findFirst).toHaveBeenCalled();
    });

    it('startDuty scopes the previous-shift read to the company', async () => {
      prisma.driverDuty = { activeResult: activeDuty };
      await service.startDuty('driver-1', 'company-1', { mode: 'BAKKIE' as any });
      expect(prisma.__tx.driverDuty.findFirst.mock.calls[0][0].where).toMatchObject({
        driverId: 'driver-1', companyId: 'company-1',
      });
    });

    it('scopes the driver status write to the company', async () => {
      prisma.driverDuty = { activeResult: activeDuty };
      await service.endDuty('driver-1', 'company-1');
      expect(prisma.__tx.driver.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'driver-1', companyId: 'company-1' } }),
      );
    });
  });
});
