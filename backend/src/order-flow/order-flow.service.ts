import { Injectable, NotFoundException, BadRequestException, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { isUniqueViolationOn } from '../common/prisma-errors';
import {
  AutoDispatchService,
  DispatchMode,
} from '../dispatch/auto-dispatch.service';
import { CreateIntegrationDto, UpdateIntegrationDto, IngestOrderDto } from './dto/order-flow.dto';

@Injectable()
export class OrderFlowService {
  private readonly logger = new Logger(OrderFlowService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly autoDispatch: AutoDispatchService,
  ) {}

  async createIntegration(companyId: string, dto: CreateIntegrationDto) {
    return this.prisma.withTenant(companyId, (tx) =>
      tx.orderFlowIntegration.create({
        data: {
          companyId,
          name: dto.name,
          type: dto.type,
          status: 'CONFIGURING',
          config: dto.config as any,
          credentials: dto.credentials as any,
          autoDispatch: dto.autoDispatch ?? false,
          dispatchRules: dto.dispatchRules as any,
        },
      }),
    );
  }

  async listIntegrations(companyId: string) {
    return this.prisma.withTenant(companyId, (tx) =>
      tx.orderFlowIntegration.findMany({
        where: { companyId },
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          name: true,
          type: true,
          status: true,
          autoDispatch: true,
          lastSyncAt: true,
          totalOrders: true,
          failedOrders: true,
          createdAt: true,
          updatedAt: true,
        },
      }),
    );
  }

  async getIntegration(id: string, companyId: string) {
    const integration = await this.prisma.withTenant(companyId, (tx) =>
      tx.orderFlowIntegration.findFirst({
        where: { id, companyId },
        include: { syncLogs: { take: 50, orderBy: { createdAt: 'desc' } } },
      }),
    );
    if (!integration) throw new NotFoundException('Integration not found');
    return integration;
  }

  async updateIntegration(id: string, companyId: string, dto: UpdateIntegrationDto) {
    // Ownership proof and write in ONE transaction. getIntegration used to open
    // and close one, then this opened a second for the write; scoping the write
    // is what makes the database enforce ownership rather than trusting the
    // read that preceded it.
    return this.prisma.withTenant(companyId, async (tx) => {
      const owned = await tx.orderFlowIntegration.findFirst({
        where: { id, companyId },
        select: { id: true },
      });
      if (!owned) throw new NotFoundException('Integration not found');
      return tx.orderFlowIntegration.update({
        where: { id },
        data: {
          name: dto.name,
          config: dto.config as any,
          autoDispatch: dto.autoDispatch,
          dispatchRules: dto.dispatchRules as any,
          status: dto.status as any,
        },
      });
    });
  }

  async activateIntegration(id: string, companyId: string) {
    // One transaction: the status this branches on is read from the same row
    // the write changes, so two concurrent activates cannot both read a
    // non-ACTIVE status and both set ACTIVE.
    return this.prisma.withTenant(companyId, async (tx) => {
      const integration = await tx.orderFlowIntegration.findFirst({
        where: { id, companyId },
        select: { id: true, status: true },
      });
      if (!integration) throw new NotFoundException('Integration not found');
      if (integration.status === 'ACTIVE') {
        throw new BadRequestException('Integration is already active');
      }
      return tx.orderFlowIntegration.update({
        where: { id },
        data: { status: 'ACTIVE' },
      });
    });
  }

  async deactivateIntegration(id: string, companyId: string) {
    return this.prisma.withTenant(companyId, async (tx) => {
      const owned = await tx.orderFlowIntegration.findFirst({
        where: { id, companyId },
        select: { id: true },
      });
      if (!owned) throw new NotFoundException('Integration not found');
      return tx.orderFlowIntegration.update({
        where: { id },
        data: { status: 'INACTIVE' },
      });
    });
  }

  async deleteIntegration(id: string, companyId: string) {
    return this.prisma.withTenant(companyId, async (tx) => {
      const owned = await tx.orderFlowIntegration.findFirst({
        where: { id, companyId },
        select: { id: true },
      });
      if (!owned) throw new NotFoundException('Integration not found');
      return tx.orderFlowIntegration.delete({ where: { id } });
    });
  }

  /**
   * Ingest one external order.
   *
   * IDEMPOTENCY — this is a webhook endpoint. Stores retry a delivery whenever
   * they do not receive a 2xx, including when our work succeeded and only the
   * response was lost. So the same external order legitimately arrives more than
   * once. The sync log already records every successful ingestion keyed by
   * (integrationId, externalOrderId); it is consulted first, and a repeat
   * delivery returns the original waybill instead of creating a second one.
   * Without this, every retry became another shipment to pay for.
   */
  async ingestOrder(
    companyId: string,
    dto: IngestOrderDto,
  ): Promise<{
    success: boolean;
    duplicate: boolean;
    waybillId: string;
    externalOrderId: string;
  }> {
    const integration = await this.getIntegration(dto.integrationId, companyId);
    if (integration.status !== 'ACTIVE') {
      throw new BadRequestException('Integration is not active');
    }

    const orderData = dto.orderData ?? {};

    // Weight is a Float column. parseFloat('heavy') is NaN, which is neither
    // validated by the DTO (orderData is a free-form object) nor rejected by the
    // service — it reached the database as a broken value.
    let weight: number | null = null;
    if (orderData.weight !== undefined && orderData.weight !== null && orderData.weight !== '') {
      const parsed = Number(orderData.weight);
      if (!Number.isFinite(parsed)) {
        throw new BadRequestException(`Order weight is not a number: ${orderData.weight}`);
      }
      if (parsed < 0) {
        throw new BadRequestException('Order weight cannot be negative');
      }
      weight = parsed;
    }

    // A repeat delivery must be recognised BEFORE any write, and the check has to
    // be scoped to the integration: two stores can both own order 1001.
    // Scoping this does NOT make the dedupe safe, and the comment above the
    // method should be read with that in mind. This is a check-then-insert:
    // it reads outside the transaction that writes the sync log, so two
    // retries arriving together both find nothing and both create a waybill —
    // the duplicate shipment the idempotency check exists to prevent. Moving
    // the read inside would not fix it either: at READ COMMITTED neither
    // transaction can see the other's uncommitted insert.
    //
    // What closes it is the partial unique index on ("integrationId",
    // "externalOrderId") WHERE status = 'SUCCESS' AND "externalOrderId" IS NOT
    // NULL (migration 20261119090000_partial_unique_integrity), plus catching
    // the resulting violation below. `externalOrderId` is nullable, so a plain
    // unique index would not do — Postgres allows many NULLs in one. The
    // pre-check stays because it answers the ordinary retry without paying for
    // a constraint violation; the index is what makes the answer true.
    // No external id means there is nothing to dedupe on, and the lookup must
    // not be attempted without one. Built with `externalOrderId: undefined`,
    // Prisma reads the field as NO filter at all — so the query would match
    // some other order's successful ingestion and hand back that order's
    // waybill as though it were this order's. The DTO marks the field
    // required, but that is a promise made by the validation layer about the
    // HTTP path, and correctness here should not rest on it.
    const already = dto.externalOrderId
      ? await this.prisma.withTenant(companyId, (tx) =>
          tx.orderSyncLog.findFirst({
            where: {
              integrationId: dto.integrationId,
              companyId,
              externalOrderId: dto.externalOrderId,
              status: 'SUCCESS',
            },
            select: { waybillId: true },
          }),
        )
      : null;
    if (already?.waybillId) {
      this.logger.log(
        `Order ${dto.externalOrderId} already ingested as waybill ${already.waybillId}; ignoring retry`,
      );
      return {
        success: true,
        duplicate: true,
        waybillId: already.waybillId,
        externalOrderId: dto.externalOrderId,
      };
    }

    try {
      // Waybill, sync log and counter are one transaction. Previously they were
      // three independent writes: a crash between the first and the second left a
      // waybill with no log entry, so the retry above could not tell it had run
      // and created a duplicate — the failure made itself unrecoverable.
      const waybillId = await this.prisma.withTenant(companyId, async (tx) => {
        const waybill = await tx.waybill.create({
          data: {
            companyId,
            trackingNumber: `OF-${dto.externalOrderId}-${Date.now()}`,
            senderName: orderData.senderName || orderData.shopName || 'External Order',
            senderAddress: orderData.senderAddress || '',
            senderPhone: orderData.senderPhone || '',
            recipientName: orderData.recipientName || orderData.customerName || '',
            recipientAddress: orderData.recipientAddress || orderData.shippingAddress || '',
            recipientPhone: orderData.recipientPhone || orderData.customerPhone || '',
            recipientEmail: orderData.recipientEmail || orderData.customerEmail || '',
            description: orderData.description || `Order ${dto.externalOrderId}`,
            weight,
            status: 'PENDING',
          },
        });

        await tx.orderSyncLog.create({
          data: {
            integrationId: dto.integrationId,
            companyId,
            externalOrderId: dto.externalOrderId,
            waybillId: waybill.id,
            status: 'SUCCESS',
            payload: orderData as any,
          },
        });

        await tx.orderFlowIntegration.update({
          where: { id: dto.integrationId },
          data: { totalOrders: { increment: 1 }, lastSyncAt: new Date() },
        });

        return waybill.id;
      });

      // Best-effort and deliberately outside the transaction: a dispatch failure
      // must not roll back a waybill that was successfully created.
      if (integration.autoDispatch) {
        await this.autoDispatchWaybill(waybillId, companyId, integration.dispatchRules as any);
      }

      return {
        success: true,
        duplicate: false,
        waybillId,
        externalOrderId: dto.externalOrderId,
      };
    } catch (error: any) {
      // P2002 on the partial unique index means a concurrent retry won the
      // race: it ingested this order between our pre-check and our insert.
      //
      // That is not a failure. It is the idempotency the pre-check was trying
      // to provide, delivered by the database instead — and the only way to
      // get it, since no arrangement of reads and writes can close the gap at
      // READ COMMITTED. Answering 400 here would make a well-behaved webhook
      // retry forever on an order it had already successfully delivered.
      //
      // The winner's row is authoritative, so this reads it back rather than
      // inventing a result: the caller gets the waybill that actually exists.
      // No separate `dto.externalOrderId != null` guard here: identifying the
      // constraint is the stronger test, and it fails safe. Our index requires
      // "externalOrderId" IS NOT NULL, so no violation naming both of its
      // columns can be raised by an order that has no external id.
      if (isUniqueViolationOn(error, ['integrationId', 'externalOrderId'])) {
        const winner = await this.prisma.withTenant(companyId, (tx) =>
          tx.orderSyncLog.findFirst({
            where: {
              integrationId: dto.integrationId,
              companyId,
              externalOrderId: dto.externalOrderId,
              status: 'SUCCESS',
            },
            select: { waybillId: true },
          }),
        );
        if (winner?.waybillId) {
          this.logger.log(
            `Order ${dto.externalOrderId} lost the ingestion race to waybill ${winner.waybillId}; ` +
              'returning the existing waybill instead of a duplicate shipment',
          );
          return {
            success: true,
            duplicate: true,
            waybillId: winner.waybillId,
            externalOrderId: dto.externalOrderId,
          };
        }
      }

      const message = error?.message ?? String(error);
      await this.recordFailure(companyId, dto, message);
      throw new BadRequestException(`Order ingestion failed: ${message}`);
    }
  }

  /**
   * Record a failed ingestion. Deliberately not part of the caller's transaction
   * — that one has rolled back, so this has to stand on its own. If it also
   * fails there is nowhere useful to report it, so it is logged and swallowed
   * rather than masking the original error.
   */
  private async recordFailure(companyId: string, dto: IngestOrderDto, message: string) {
    try {
      await this.prisma.withTenant(companyId, async (tx) => {
        await tx.orderSyncLog.create({
          data: {
            integrationId: dto.integrationId,
            companyId,
            externalOrderId: dto.externalOrderId,
            status: 'FAILED',
            errorMessage: message,
            payload: (dto.orderData ?? {}) as any,
          },
        });
        await tx.orderFlowIntegration.update({
          where: { id: dto.integrationId },
          data: { failedOrders: { increment: 1 } },
        });
      });
    } catch (logError: any) {
      this.logger.error(
        `Could not record failed order ${dto.externalOrderId}: ${logError?.message ?? logError}`,
      );
    }
  }

  async getSyncLogs(integrationId: string, companyId: string) {
    return this.prisma.withTenant(companyId, async (tx) => {
      const owned = await tx.orderFlowIntegration.findFirst({
        where: { id: integrationId, companyId },
        select: { id: true },
      });
      if (!owned) throw new NotFoundException('Integration not found');
      return tx.orderSyncLog.findMany({
        where: { integrationId, companyId },
        orderBy: { createdAt: 'desc' },
        take: 100,
      });
    });
  }

  /**
   * Hand an ingested order to the real dispatcher.
   *
   * WHAT WAS HERE BEFORE, AND WHY IT WAS WORSE THAN NOTHING
   *
   * This method found an AVAILABLE driver, set the waybill to COLLECTED, and
   * logged `Auto-dispatched waybill X to driver Y`. It never assigned anyone,
   * and it could not have: the Waybill model has no driverId and there is no
   * assignment join model. Driver assignment lives on shipment.driverId, which
   * is what the real AutoDispatchService writes.
   *
   * So every order ingested with autoDispatch enabled was marked COLLECTED —
   * a real chain-of-custody event meaning "driver acknowledges receipt" — with
   * nobody collecting it, and a log line asserting a dispatch that never
   * happened. A false success log is worse than no log: it is what the next
   * engineer trusts when the customer asks where their parcel is.
   *
   * Two further defects fell out of the same shortcut: the driver was never
   * marked ON_ROUTE, so the same driver was "selected" for every subsequent
   * order; and `findFirst` with no ordering picked an arbitrary one, ignoring
   * the compliance and load-balancing rules the real dispatcher applies.
   *
   * Now it delegates. The real service claims the waybill atomically, checks
   * driver compliance, balances load, creates the shipment and writes a
   * tracking event. The log reports what actually happened — including the
   * reason when nothing was assigned — so it can be believed.
   */
  private async autoDispatchWaybill(waybillId: string, companyId: string, rules: any) {
    try {
      const mode: DispatchMode =
        rules?.mode === 'PROXIMITY' || rules?.mode === 'BALANCED'
          ? rules.mode
          : 'INTELLIGENT';

      const result = await this.autoDispatch.dispatch(companyId, waybillId, { mode });

      if (result.assigned && result.selectedDriver) {
        this.logger.log(
          `Auto-dispatched waybill ${waybillId} to driver ` +
            `${result.selectedDriver.driverId} (${result.selectedDriver.driverName}) ` +
            `via ${result.mode}.`,
        );
      } else {
        // Say so. A waybill sitting unassigned is actionable; one that looks
        // assigned is not.
        this.logger.warn(
          `Auto-dispatch could not assign waybill ${waybillId}: ${result.reason}`,
        );
      }
    } catch (error: any) {
      this.logger.warn(
        `Auto-dispatch failed for waybill ${waybillId}: ${error?.message ?? error}`,
      );
    }
  }
}
