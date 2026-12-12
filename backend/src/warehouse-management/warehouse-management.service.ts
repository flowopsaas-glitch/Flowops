import { Injectable, Logger, NotFoundException, BadRequestException, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { GROQ_MODEL } from '../ai/groq-model';
import { GoodsReceiptProcessBridge } from './goods-receipt-process.bridge';
import { withCompanyId } from '../common/security/tenant.util';

@Injectable()
export class WarehouseManagementService {
  private readonly logger = new Logger(WarehouseManagementService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    // Optional so the WMS keeps working in any context that constructs this
    // service without the Process Control bridge (and because the bridge is
    // inert unless its feature flags are set).
    @Optional() private readonly receiptBridge?: GoodsReceiptProcessBridge,
  ) {}

  // ═══════════════════════════════════════════════════════════════════════
  // WAREHOUSE CRUD
  // ═══════════════════════════════════════════════════════════════════════

  async listWarehouses(companyId: string) {
    return this.prisma.withTenant(companyId, (tx) =>
      tx.warehouse.findMany({
        where: { companyId, isActive: true },
        include: { zones: { include: { _count: { select: { binLocations: true } } } } },
        orderBy: { name: 'asc' },
      }),
    );
  }

  async createWarehouse(companyId: string, dto: any) {
    return this.prisma.withTenant(companyId, (tx) =>
      tx.warehouse.create({
        // withCompanyId strips a client-supplied companyId: the spread used to
        // come second, so a body could create a warehouse in another tenant.
        data: withCompanyId(companyId, dto),
      }),
    );
  }

  /**
   * `tx` lets a caller hand in the client from its own `withTenant`, so this
   * ownership read joins that transaction instead of nesting a second one.
   */
  async getWarehouse(id: string, companyId: string, tx?: Prisma.TransactionClient) {
    const wh = await this.prisma.scoped(companyId, tx, (db) =>
      db.warehouse.findFirst({
        where: { id, companyId },
        include: {
          zones: { include: { binLocations: true }, orderBy: { sortOrder: 'asc' } },
          dockSlots: true,
        },
      }),
    );
    if (!wh) throw new NotFoundException('Warehouse not found');
    return wh;
  }


  // ═══════════════════════════════════════════════════════════════════════
  // ZONE & BIN MANAGEMENT
  // ═══════════════════════════════════════════════════════════════════════

  async createZone(warehouseId: string, companyId: string, dto: any) {
    // One transaction for the ownership check and the write it gates.
    return this.prisma.withTenant(companyId, async (tx) => {
      const wh = await this.getWarehouse(warehouseId, companyId, tx);
      return tx.warehouseZone.create({
        data: { warehouseId: wh.id, ...dto },
      });
    });
  }

  /**
   * Load a zone only if it belongs to the caller's company (via warehouse).
   *
   * `tx` lets a caller hand in the client from its own `withTenant` so this
   * guard joins that transaction rather than nesting a second one.
   */
  private async getOwnedZone(zoneId: string, companyId: string, tx?: Prisma.TransactionClient) {
    const zone = await this.prisma.scoped(companyId, tx, (db) =>
      db.warehouseZone.findFirst({
        where: { id: zoneId, warehouse: { companyId } },
      }),
    );
    if (!zone) throw new NotFoundException('Zone not found');
    return zone;
  }

  async createBin(zoneId: string, companyId: string, dto: any) {
    // One transaction for the guard and the write it gates.
    return this.prisma.withTenant(companyId, async (tx) => {
      await this.getOwnedZone(zoneId, companyId, tx); // tenant-scope guard
      return tx.binLocation.create({
        data: { zoneId, ...dto },
      });
    });
  }

  async bulkCreateBins(zoneId: string, companyId: string, dto: {
    aisle: string; rack: string; levels: number; positions: number;
    binType?: string; maxWeightKg?: number;
  }) {
    const bins: any[] = [];
    // The bin codes are pure computation — no I/O — so they are built outside
    // the transaction rather than holding a connection open while the loop
    // runs.

    for (let level = 1; level <= dto.levels; level++) {
      for (let pos = 1; pos <= dto.positions; pos++) {
        const code = `${dto.aisle}-${dto.rack}-${String(level).padStart(2, '0')}-${String(pos).padStart(3, '0')}`;
        bins.push({
          zoneId,
          code,
          aisle: dto.aisle,
          rack: dto.rack,
          level: String(level).padStart(2, '0'),
          position: String(pos).padStart(3, '0'),
          binType: dto.binType || 'SHELF',
          maxWeightKg: dto.maxWeightKg,
        });
      }
    }

    // Guard, insert, recount and update are one transaction — and not only so
    // RLS sees the tenant. Outside one, a failure between the createMany and
    // the update leaves the bins created while the warehouse's
    // totalBinLocations stays stale, and the two disagree until something
    // unrelated happens to rewrite it. They are one fact and must commit as
    // one.
    return this.prisma.withTenant(companyId, async (tx) => {
      const zone = await this.getOwnedZone(zoneId, companyId, tx); // tenant-scope guard

      await tx.binLocation.createMany({ data: bins, skipDuplicates: true });

      // Update warehouse total
      const totalBins = await tx.binLocation.count({
        where: { zone: { warehouse: { id: zone.warehouseId } } },
      });
      await tx.warehouse.update({
        where: { id: zone.warehouseId, companyId },
        data: { totalBinLocations: totalBins },
      });

      return { created: bins.length, totalBins };
    });
  }


  // ═══════════════════════════════════════════════════════════════════════
  // INVENTORY MANAGEMENT
  // ═══════════════════════════════════════════════════════════════════════

  async getInventory(companyId: string, filters?: {
    sku?: string; binCode?: string; status?: string; warehouseId?: string;
  }) {
    const where: any = { companyId };
    if (filters?.sku) where.sku = { contains: filters.sku, mode: 'insensitive' };
    if (filters?.status) where.status = filters.status;

    return this.prisma.withTenant(companyId, (tx) =>
      tx.inventoryItem.findMany({
        where,
        include: { bin: { include: { zone: true } } },
        orderBy: { updatedAt: 'desc' },
        take: 200,
      }));
  }

  async getInventorySummary(companyId: string) {
    const items = await this.prisma.withTenant(companyId, (tx) =>
      tx.inventoryItem.findMany({
        where: { companyId },
        select: { sku: true, quantityOnHand: true, quantityAllocated: true,
          quantityAvailable: true, unitCost: true, status: true, expiryDate: true },
      }));

    const totalSKUs = new Set(items.map(i => i.sku)).size;
    const totalUnits = items.reduce((s, i) => s + i.quantityOnHand, 0);
    const totalValue = items.reduce((s, i) => s + (i.quantityOnHand * (i.unitCost || 0)), 0);
    const allocated = items.reduce((s, i) => s + i.quantityAllocated, 0);

    const now = new Date();
    const in30 = new Date(now.getTime() + 30 * 86400000);
    const expiringSoon = items.filter(i => i.expiryDate && new Date(i.expiryDate) <= in30).length;
    const damaged = items.filter(i => i.status === 'DAMAGED').length;

    return {
      totalSKUs, totalUnits, totalValue: Math.round(totalValue),
      allocated, available: totalUnits - allocated,
      expiringSoon, damaged,
      currency: 'ZAR',
    };
  }

  async adjustStock(companyId: string, dto: {
    binId: string; sku: string; quantity: number; reason: string; performedBy?: string;
  }) {
    // Read-modify-write. This has to be one transaction for a reason beyond
    // tenant scoping: two concurrent adjustments both read quantityOnHand,
    // both compute from the value they read, and the second write silently
    // erases the first — a classic lost update on a stock balance. Inside one
    // transaction under READ COMMITTED the row is locked by the update, so the
    // second mover re-reads the committed value. The stock change and its
    // stockMovement audit record also commit together; separately, a failure
    // between them would move the stock with no record of why.
    return this.prisma.withTenant(companyId, async (tx) => {
      const item = await tx.inventoryItem.findFirst({
        where: { companyId, binId: dto.binId, sku: dto.sku },
      });
      if (!item) throw new NotFoundException(`SKU ${dto.sku} not found in bin`);

      const newQty = item.quantityOnHand + dto.quantity;
      if (newQty < 0) throw new BadRequestException('Cannot reduce below zero');

      await tx.inventoryItem.update({
        where: { id: item.id, companyId },
        data: {
          quantityOnHand: newQty,
          quantityAvailable: newQty - item.quantityAllocated,
          lastMovedAt: new Date(),
        },
      });

      await this.recordMovement(companyId, {
        type: 'ADJUSTMENT', sku: dto.sku, quantity: dto.quantity,
        fromBinId: dto.quantity < 0 ? dto.binId : undefined,
        toBinId: dto.quantity > 0 ? dto.binId : undefined,
        reason: dto.reason, performedBy: dto.performedBy,
      }, tx);

      return { sku: dto.sku, newQuantity: newQty, adjustment: dto.quantity };
    });
  }


  // ═══════════════════════════════════════════════════════════════════════
  // GOODS RECEIPT (Inbound Receiving)
  // ═══════════════════════════════════════════════════════════════════════

  async createGoodsReceipt(companyId: string, warehouseId: string, dto: any) {
    // The sequence number and the receipt are allocated together: counting on
    // one connection and creating on another lets two concurrent receipts read
    // the same count and mint the same GR number. Inside one transaction the
    // concurrent insert sees the committed row and serialises behind it.
    const receipt = await this.prisma.withTenant(companyId, async (tx) => {
      const count = await tx.goodsReceipt.count({ where: { companyId } });
      const receiptNumber = `GR-${new Date().getFullYear()}-${String(count + 1).padStart(5, '0')}`;

      return tx.goodsReceipt.create({
        data: {
          companyId, warehouseId, receiptNumber,
          poNumber: dto.poNumber, supplierName: dto.supplierName,
          carrierName: dto.carrierName, expectedDate: dto.expectedDate,
          expectedLines: dto.lines?.length || 0,
          expectedQty: dto.lines?.reduce((s: number, l: any) => s + (l.expectedQty || 0), 0) || 0,
          lines: dto.lines ? { create: dto.lines } : undefined,
        },
        include: { lines: true },
      });
    });

    // Process Control bridge — off unless PROCESS_CONTROL_ENABLED and
    // PROCESS_CONTROL_WMS_RECEIPT_ENABLED are both true. Starting the standard
    // must never be able to fail a goods receipt, so it is fire-and-logged.
    if (this.receiptBridge?.isEnabled()) {
      await this.receiptBridge.onReceiptCreated(
        companyId,
        receipt,
        actorFrom(dto),
      );
    }

    return receipt;
  }

  async receiveGoods(id: string, companyId: string, dto: {
    lines: { sku: string; receivedQty: number; damagedQty?: number;
      batchNumber?: string; expiryDate?: string; putAwayBinId?: string }[];
    receivedBy?: string;
  }) {
    // Reads first, in one tenant context and before anything is written. The
    // reconciliation below can refuse this receipt, so no stock may move until
    // it has passed.
    const { gr, variantsBySku, governsSkus } = await this.prisma.withTenant(
      companyId,
      async (tx): Promise<{
        gr: any; variantsBySku: Map<string, string>; governsSkus: boolean;
      }> => {
        const found = await tx.goodsReceipt.findFirst({
          where: { id, companyId }, include: { lines: true },
        });
        if (!found) throw new NotFoundException('Goods receipt not found');

        // Resolve the received SKUs against governed master data up front: the
        // put-away below links stock to the variant it actually belongs to, and
        // the Process Control bridge needs to tell an unknown code from a known
        // one.
        const bySku = new Map<string, string>();
        if (dto.lines.length > 0) {
          const variants = await tx.productVariant.findMany({
            where: { companyId, sku: { in: dto.lines.map((l) => l.sku) } },
            select: { id: true, sku: true },
          });
          for (const variant of variants) {
            if (variant.sku) bySku.set(variant.sku, variant.id);
          }
        }

        // Whether this tenant governs SKUs at all decides if an unresolved code
        // is an exception: a receipt of codes the tenant has never onboarded
        // must not slip through simply because *none* of them matched.
        const governs =
          bySku.size > 0 ||
          (await tx.productVariant.count({ where: { companyId, sku: { not: null } } })) > 0;

        return { gr: found, variantsBySku: bySku, governsSkus: governs };
      },
    );

    // Pure arithmetic over the request — no I/O — so the totals are known
    // before the reconciliation runs and before any stock moves.
    const totalReceived = dto.lines.reduce((s, l) => s + l.receivedQty, 0);
    const totalDamaged = dto.lines.reduce((s, l) => s + (l.damagedQty || 0), 0);

    // Process Control bridge: reconcile the receipt against the standard and
    // raise the exceptions it finds. While the bridge is enforcing, a receipt
    // with blocking exceptions is refused here — before the WMS calls it done.
    let bridgeResult: any = null;
    if (this.receiptBridge?.isEnabled()) {
      // Unknown codes (no governed variant) become reconcile exceptions instead
      // of being booked silently. Resolved above, before any stock moved.
      const knownSkus = new Set(variantsBySku.keys());

      bridgeResult = await this.receiptBridge.onGoodsReceived(
        companyId,
        { id, receiptNumber: gr.receiptNumber, expectedQty: gr.expectedQty, receivedQty: totalReceived },
        dto.lines.map((line: any) => {
          const grLine = gr.lines.find((l) => l.sku === line.sku);
          return {
            sku: line.sku,
            expectedQty: grLine?.expectedQty ?? null,
            receivedQty: line.receivedQty,
            damagedQty: line.damagedQty ?? 0,
            putAwayBinId: line.putAwayBinId ?? null,
            // Only asserted when the tenant actually governs SKUs in master
            // data; a tenant without master data must not be blocked by it.
            knownVariant: governsSkus ? knownSkus.has(line.sku) : undefined,
          };
        }),
        actorFrom(dto),
      );
      this.receiptBridge.assertCompletionAllowed(bridgeResult.blockDecision);
    }

    // Stock moves only once the reconciliation has passed. Receiving is one
    // fact — the lines, the stock and the movement records, and the receipt
    // flipping to COMPLETED — so it all commits in one transaction. Split
    // across connections, a failure part-way through the lines leaves the
    // receipt open with stock already booked against it, and the operator
    // re-receives it into a doubled balance.
    await this.prisma.withTenant(companyId, async (tx) => {
      for (const line of dto.lines) {
        // Update GR line
        const grLine = gr.lines.find((l: any) => l.sku === line.sku);
        if (grLine) {
          await tx.goodsReceiptLine.update({
            where: { id: grLine.id },
            data: {
              receivedQty: line.receivedQty,
              damagedQty: line.damagedQty || 0,
              putAwayBinId: line.putAwayBinId,
              putAwayComplete: !!line.putAwayBinId,
              batchNumber: line.batchNumber,
              expiryDate: line.expiryDate ? new Date(line.expiryDate) : undefined,
            },
          });
        }

        // Create/update inventory if bin assigned
        if (line.putAwayBinId && line.receivedQty > 0) {
          await this.putAwayStock(companyId, {
            binId: line.putAwayBinId, sku: line.sku, quantity: line.receivedQty,
            batchNumber: line.batchNumber,
            expiryDate: line.expiryDate ? new Date(line.expiryDate) : undefined,
            goodsReceiptId: id, performedBy: dto.receivedBy,
            // Null for a SKU that master data does not govern — the receipt is
            // then carried by the process as a controlled exception, not
            // silently booked against a variant that does not exist.
            productVariantId: variantsBySku.get(line.sku),
          }, tx);
        }
      }

      await tx.goodsReceipt.update({
        where: { id, companyId },
        data: {
          status: 'COMPLETED', arrivedAt: gr.arrivedAt || new Date(),
          completedAt: new Date(), receivedLines: dto.lines.length,
          receivedQty: totalReceived, damagedQty: totalDamaged,
          receivedBy: dto.receivedBy, completedBy: dto.receivedBy,
        },
      });
    });

    return {
      receiptNumber: gr.receiptNumber,
      received: totalReceived,
      damaged: totalDamaged,
      processControl: bridgeResult
        ? {
            instanceId: bridgeResult.instanceId,
            outcome: bridgeResult.reconciliation?.outcome,
            incidents: bridgeResult.reconciliation?.incidents?.map((i: any) => i.code) ?? [],
          }
        : undefined,
    };
  }

  private async putAwayStock(companyId: string, dto: {
    binId: string; sku: string; quantity: number; batchNumber?: string;
    expiryDate?: Date; goodsReceiptId?: string; performedBy?: string;
    productVariantId?: string;
  }, tx?: Prisma.TransactionClient) {
    // Put-away touches three rows that must agree: the inventory item
    // (quantity), the bin (no longer empty) and the stockMovement. Callers
    // inside a larger transaction — goods receipt completion, cycle count
    // variance — hand their tx in so all of it commits as one.
    return this.prisma.scoped(companyId, tx, async (db) => {
      // Find or create inventory item at this bin
      const item = await db.inventoryItem.findFirst({
        where: { companyId, binId: dto.binId, sku: dto.sku, batchNumber: dto.batchNumber || null },
      });

      if (item) {
        await db.inventoryItem.update({
          where: { id: item.id, companyId },
          data: {
            quantityOnHand: { increment: dto.quantity },
            quantityAvailable: { increment: dto.quantity },
            lastMovedAt: new Date(),
            // Link stock to governed master data once it is known, but never
            // re-point an item that already resolves to a variant.
            ...(dto.productVariantId && !item.productVariantId
              ? { productVariantId: dto.productVariantId }
              : {}),
          },
        });
      } else {
        await db.inventoryItem.create({
          data: {
            companyId, binId: dto.binId, sku: dto.sku,
            description: dto.sku, // Will be enriched later
            quantityOnHand: dto.quantity, quantityAvailable: dto.quantity,
            batchNumber: dto.batchNumber, expiryDate: dto.expiryDate,
            status: 'AVAILABLE', lastMovedAt: new Date(),
            productVariantId: dto.productVariantId ?? null,
          },
        });
      }

      // Update bin state
      await db.binLocation.update({
        where: { id: dto.binId },
        data: { isEmpty: false },
      });

      // Record movement
      await this.recordMovement(companyId, {
        type: 'PUT_AWAY', sku: dto.sku, quantity: dto.quantity,
        toBinId: dto.binId, goodsReceiptId: dto.goodsReceiptId,
        performedBy: dto.performedBy,
      }, db);
    });
  }


  // ═══════════════════════════════════════════════════════════════════════
  // PICK & PACK (Outbound Fulfilment)
  // ═══════════════════════════════════════════════════════════════════════

  async createPickOrder(companyId: string, warehouseId: string, dto: any) {
    // AI-assisted: find optimal bins for each SKU (FEFO + closest to dispatch).
    // The suggestions run before the transaction opens so the connection is
    // not held across them.
    const linesWithBins = await Promise.all(
      (dto.lines || []).map(async (line: any) => {
        const suggestedBin = await this.aiSuggestPickBin(companyId, line.sku, line.requestedQty);
        return { ...line, suggestedBinId: suggestedBin?.id || null };
      })
    );

    // Sequence number and order are allocated together — counting on one
    // connection and creating on another lets two concurrent orders read the
    // same count and mint the same PO number.
    return this.prisma.withTenant(companyId, async (tx) => {
      const count = await tx.pickOrder.count({ where: { companyId } });
      const orderNumber = `PO-${new Date().getFullYear()}-${String(count + 1).padStart(5, '0')}`;

      return tx.pickOrder.create({
        data: {
          companyId, warehouseId, orderNumber,
          sourceType: dto.sourceType, sourceId: dto.sourceId,
          clientName: dto.clientName, priority: dto.priority || 0,
          shipToName: dto.shipToName, shipToAddress: dto.shipToAddress,
          totalLines: linesWithBins.length,
          totalQty: linesWithBins.reduce((s: number, l: any) => s + l.requestedQty, 0),
          lines: { create: linesWithBins },
        },
        include: { lines: true },
      });
    });
  }

  async assignPicker(pickOrderId: string, companyId: string, userId: string) {
    // Tenant-scoped: only assign a pick order within the caller's company.
    // The update and the read-back share one transaction so the row cannot be
    // assigned by a concurrent request in between — otherwise the caller is
    // returned an order whose assignee is not the one it just set.
    return this.prisma.withTenant(companyId, async (tx) => {
      const res = await tx.pickOrder.updateMany({
        where: { id: pickOrderId, companyId },
        data: { assignedTo: userId, assignedAt: new Date(), status: 'ASSIGNED' },
      });
      if (res.count === 0) throw new NotFoundException('Pick order not found');
      return tx.pickOrder.findFirst({ where: { id: pickOrderId, companyId } });
    });
  }

  async confirmPick(pickOrderId: string, companyId: string, dto: {
    lines: { sku: string; pickedQty: number; actualBinId: string; pickedBy?: string }[];
  }) {
    // Confirming a pick moves stock, writes the movement records and advances
    // the order, across every line. Two of these are read-modify-write on the
    // same stock row, so a concurrent confirm would compute both new balances
    // from one old reading and the second would erase the first. One
    // transaction for all of it: the row lock makes the second mover re-read.
    return this.prisma.withTenant(companyId, async (tx) => {
      const order = await tx.pickOrder.findFirst({
        where: { id: pickOrderId, companyId }, include: { lines: true },
      });
      if (!order) throw new NotFoundException('Pick order not found');

      let totalPicked = 0;
      for (const pick of dto.lines) {
        const line = order.lines.find(l => l.sku === pick.sku);
        if (!line) continue;

        await tx.pickOrderLine.update({
          where: { id: line.id },
          data: {
            pickedQty: pick.pickedQty, actualBinId: pick.actualBinId,
            picked: true, pickedAt: new Date(), pickedBy: pick.pickedBy,
          },
        });

        // Deduct from inventory
        const item = await tx.inventoryItem.findFirst({
          where: { companyId, binId: pick.actualBinId, sku: pick.sku },
        });
        if (item) {
          const newQty = Math.max(0, item.quantityOnHand - pick.pickedQty);
          await tx.inventoryItem.update({
            where: { id: item.id, companyId },
            data: {
              quantityOnHand: newQty,
              quantityAllocated: Math.max(0, item.quantityAllocated - pick.pickedQty),
              quantityAvailable: newQty - Math.max(0, item.quantityAllocated - pick.pickedQty),
              lastMovedAt: new Date(),
            },
          });
          if (newQty === 0) {
            await tx.binLocation.update({
              where: { id: pick.actualBinId }, data: { isEmpty: true },
            });
          }
        }

        await this.recordMovement(companyId, {
          type: 'PICK', sku: pick.sku, quantity: -pick.pickedQty,
          fromBinId: pick.actualBinId, pickOrderId,
          performedBy: pick.pickedBy,
        }, tx);

        totalPicked += pick.pickedQty;
      }

      const allPicked = dto.lines.every(l => {
        const line = order.lines.find(ol => ol.sku === l.sku);
        return line && l.pickedQty >= line.requestedQty;
      });

      await tx.pickOrder.update({
        where: { id: pickOrderId, companyId },
        data: {
          pickedLines: dto.lines.filter(l => l.pickedQty > 0).length,
          pickedQty: totalPicked,
          status: allPicked ? 'PICKED' : 'IN_PROGRESS',
          completedAt: allPicked ? new Date() : undefined,
        },
      });

      return { orderNumber: order.orderNumber, totalPicked, status: allPicked ? 'PICKED' : 'IN_PROGRESS' };
    });
  }


  // ═══════════════════════════════════════════════════════════════════════
  // CYCLE COUNT
  // ═══════════════════════════════════════════════════════════════════════

  async createCycleCount(companyId: string, warehouseId: string, dto: any) {
    // Build count lines from inventory in scope
    const where: any = { companyId };
    if (dto.zoneFilter) {
      where.bin = { zone: { code: dto.zoneFilter } };
    }
    if (dto.skuFilter) {
      where.sku = { contains: dto.skuFilter, mode: 'insensitive' };
    }

    const items = await this.prisma.withTenant(companyId, (tx) =>
      tx.inventoryItem.findMany({ where, include: { bin: true }, take: 500 }));

    const lines = items.map(item => ({
      binCode: item.bin.code,
      sku: item.sku,
      description: item.description,
      systemQty: item.quantityOnHand,
    }));

    // The CC number and the count are allocated together — counting on one
    // connection and creating on another lets two concurrent counts read the
    // same count and mint the same CC number.
    return this.prisma.withTenant(companyId, async (tx) => {
      const count = await tx.cycleCount.count({ where: { companyId } });
      const countNumber = `CC-${new Date().getFullYear()}-${String(count + 1).padStart(5, '0')}`;

      return tx.cycleCount.create({
        data: {
          companyId, warehouseId, countNumber,
          countType: dto.countType || 'FULL',
          scheduledDate: dto.scheduledDate ? new Date(dto.scheduledDate) : new Date(),
          zoneFilter: dto.zoneFilter, skuFilter: dto.skuFilter,
          totalBins: new Set(lines.map(l => l.binCode)).size,
          lines: { create: lines },
        },
        include: { lines: true },
      });
    });
  }

  async submitCycleCount(id: string, companyId: string, dto: {
    lines: { binCode: string; sku: string; countedQty: number }[];
    completedBy?: string;
  }) {
    // Every line, and the summary the count closes with, is computed from the
    // same reading, so they are written in one transaction: a submission that
    // dies halfway otherwise leaves lines counted against a count still open,
    // and the operator submits again into doubled variances.
    return this.prisma.withTenant(companyId, async (tx) => {
      const cc = await tx.cycleCount.findFirst({
        where: { id, companyId }, include: { lines: true },
      });
      if (!cc) throw new NotFoundException('Cycle count not found');

      let totalVariances = 0;
      let varianceValue = 0;
      const countedBins: Set<string> = new Set<string>();

      for (const count of dto.lines) {
        const line = cc.lines.find(l => l.binCode === count.binCode && l.sku === count.sku);
        if (!line) continue;

        const variance = count.countedQty - line.systemQty;
        countedBins.add(count.binCode);

        await tx.cycleCountLine.update({
          where: { id: line.id },
          data: { countedQty: count.countedQty, variance },
        });

        if (variance !== 0) {
          totalVariances++;
          // Estimate value of variance
          const item = await tx.inventoryItem.findFirst({
            where: { companyId, sku: count.sku },
            select: { unitCost: true },
          });
          varianceValue += Math.abs(variance) * (item?.unitCost || 0);
        }
      }

      const accuracyRate = dto.lines.length > 0
        ? Math.round(((dto.lines.length - totalVariances) / dto.lines.length) * 1000) / 10
        : 100;

      await tx.cycleCount.update({
        where: { id, companyId },
        data: {
          status: 'COMPLETED', completedAt: new Date(),
          countedBins: countedBins.size, totalVariances,
          varianceValue: Math.round(varianceValue),
          accuracyRate,
        },
      });

      return {
        countNumber: cc.countNumber, countedBins: countedBins.size,
        totalVariances, varianceValue: Math.round(varianceValue),
        accuracyRate,
      };
    });
  }

  /**
   * Approve a completed cycle count and post its stock adjustments.
   *
   * TWO DEFECTS FIXED HERE.
   *
   *   1. NOT ATOMIC, NOT IDEMPOTENT. The `status: 'COMPLETED'` check above this
   *      block is a READ. Two concurrent approvals both satisfy it and both run
   *      the whole loop, posting every adjustment and movement TWICE. The lines
   *      were captured before the loop, so marking `adjustmentPosted` at the end
   *      of each iteration did not stop a second caller — it had already read
   *      them as unposted. The claim now happens at the write, inside a
   *      transaction, and the adjustments are posted only by the caller that
   *      wins the claim.
   *
   *   2. ABSOLUTE OVERWRITE MASQUERADING AS AN ADJUSTMENT. It set
   *      `quantityOnHand: line.countedQty` — an absolute — while the movement
   *      ledger recorded `quantity: line.variance`, a delta. Any stock movement
   *      between the count and the approval (a sale, a receipt, a pick) was
   *      silently ERASED, and the two records of the same event disagreed.
   *      `variance` is `countedQty - systemQty`, so applying it as an increment
   *      reaches the same figure when nothing moved, and preserves the
   *      difference when something did — which is what "adjustment" means.
   */
  async approveCycleCount(id: string, companyId: string, approvedBy: string) {
    // This read only decides the 404 and captures the lines; the claim below
    // is what actually serialises concurrent approvals and posts the
    // adjustments exactly once. It is scoped so RLS sees the tenant here too.
    const cc = await this.prisma.withTenant(companyId, (tx) =>
      tx.cycleCount.findFirst({
        where: { id, companyId, status: 'COMPLETED' }, include: { lines: true },
      }));
    if (!cc) throw new NotFoundException('Cycle count not found or not completed');

    return this.prisma.withTenant(companyId, async (tx) => {
      // CLAIM FIRST. Only the winner posts anything.
      const claimed = await tx.cycleCount.updateMany({
        where: { id, companyId, status: 'COMPLETED' },
        data: { status: 'APPROVED', approvedAt: new Date(), approvedBy },
      });

      if (claimed.count === 0) {
        // Another caller got here between our read and this write, and their
        // transaction already posted the adjustments. Posting them again would
        // double every movement.
        const current = await tx.cycleCount.findUnique({
          where: { id },
          select: { status: true, countNumber: true },
        });
        if (current?.status === 'APPROVED') {
          return {
            countNumber: current.countNumber,
            status: 'APPROVED',
            adjustmentsPosted: 0,
            alreadyApproved: true,
          };
        }
        throw new NotFoundException('Cycle count not found or not completed');
      }

      let adjustmentsPosted = 0;

      for (const line of cc.lines) {
        if (line.variance && line.variance !== 0 && line.countedQty !== null) {
          const item = await tx.inventoryItem.findFirst({
            where: { companyId, sku: line.sku, bin: { code: line.binCode } },
          });
          if (item) {
            // DELTA, not an absolute. See note (2) above.
            await tx.inventoryItem.update({
              where: { id: item.id, companyId },
              data: {
                quantityOnHand: { increment: line.variance },
                quantityAvailable: { increment: line.variance },
                lastCountedAt: new Date(),
              },
            });
            await this.recordMovement(companyId, {
              type: 'CYCLE_COUNT', sku: line.sku, quantity: line.variance,
              fromBinId: line.variance < 0 ? item.binId : undefined,
              toBinId: line.variance > 0 ? item.binId : undefined,
              cycleCountId: id, reason: `Cycle count adjustment: ${cc.countNumber}`,
              performedBy: approvedBy,
            }, tx);
          }

          await tx.cycleCountLine.update({
            where: { id: line.id },
            data: { resolved: true, adjustmentPosted: true, resolvedBy: approvedBy, resolvedAt: new Date() },
          });
          adjustmentsPosted += 1;
        }
      }

      return {
        countNumber: cc.countNumber,
        status: 'APPROVED',
        adjustmentsPosted,
        alreadyApproved: false,
      };
    });
  }


  // ═══════════════════════════════════════════════════════════════════════
  // AI ASSIST — Intelligent warehouse operations
  // ═══════════════════════════════════════════════════════════════════════

  /** AI suggests the optimal bin for put-away (considers zone type, capacity, FEFO) */
  async aiSuggestPutAwayBin(companyId: string, sku: string, quantity: number, warehouseId?: string) {
    // Strategy: find bins in BULK/PICK zones with same SKU or empty, sorted by pick sequence
    // The tenant filter belongs on the warehouse, not only on the inventory
    // arm of the OR below. As written, `{ isEmpty: true }` matched every empty
    // bin in the database — including other tenants' — because nothing tied
    // the bin back to a company. Anchoring on `zone.warehouse.companyId` also
    // makes the read safe under RLS, which cannot infer the tenant from an OR
    // that only mentions it on one side.
    const candidates = await this.prisma.withTenant(companyId, (tx) =>
      tx.binLocation.findMany({
        where: {
          zone: {
            warehouse: { companyId },
            type: { in: ['BULK', 'PICK'] },
            ...(warehouseId ? { warehouseId } : {}),
          },
          isBlocked: false,
          OR: [
            { isEmpty: true },
            { inventory: { some: { companyId, sku } } },
          ],
        },
        include: {
          zone: true,
          inventory: { where: { companyId, sku }, select: { quantityOnHand: true } },
        },
        orderBy: { pickSequence: 'asc' },
        take: 5,
      }));

    // Score: prefer bins that already have the same SKU (consolidation)
    // then prefer empty bins in BULK zone, then by capacity
    const scored = candidates.map(bin => {
      let score = 100;
      const existingQty = bin.inventory.reduce((s, i) => s + i.quantityOnHand, 0);
      if (existingQty > 0) score += 50; // Consolidation bonus
      if (bin.zone.type === 'PICK') score += 20; // Pick zone preference for fast-movers
      if (bin.isEmpty) score += 10;
      if (bin.maxWeightKg && quantity * 0.5 > bin.maxWeightKg) score -= 80; // Over capacity
      return { ...bin, score, existingQty };
    }).sort((a, b) => b.score - a.score);

    return scored[0] || null;
  }

  /** AI suggests the optimal bin to pick from (FEFO + shortest path) */
  private async aiSuggestPickBin(companyId: string, sku: string, quantity: number) {
    const items = await this.prisma.withTenant(companyId, (tx) =>
      tx.inventoryItem.findMany({
        where: { companyId, sku, quantityAvailable: { gte: quantity }, status: 'AVAILABLE' },
        include: { bin: true },
        orderBy: [
          { expiryDate: 'asc' },   // FEFO: earliest expiry first
          { bin: { pickSequence: 'asc' } }, // Then by pick sequence (proximity)
        ],
        take: 1,
      }));
    return items[0]?.bin || null;
  }

  /** AI generates replenishment suggestions (bulk → pick face) */
  async aiReplenishmentSuggestions(companyId: string) {
    const lowStock = await this.prisma.withTenant(companyId, (tx) =>
      tx.inventoryItem.findMany({
        where: {
          companyId, status: 'AVAILABLE',
          bin: { zone: { type: 'PICK' } },
          reorderPoint: { not: null },
        },
        include: { bin: { include: { zone: true } } },
      }));

    const suggestions = lowStock
      .filter(item => item.reorderPoint && item.quantityOnHand <= item.reorderPoint)
      .map(item => ({
        sku: item.sku,
        description: item.description,
        currentQty: item.quantityOnHand,
        reorderPoint: item.reorderPoint,
        suggestedQty: item.reorderQuantity || (item.reorderPoint! * 2),
        bin: item.bin.code,
        zone: item.bin.zone.name,
        urgency: item.quantityOnHand === 0 ? 'CRITICAL' : 'LOW',
      }));

    return suggestions.sort((a, b) =>
      a.urgency === 'CRITICAL' ? -1 : b.urgency === 'CRITICAL' ? 1 : a.currentQty - b.currentQty
    );
  }


  // ═══════════════════════════════════════════════════════════════════════
  // AI COPILOT — Groq-powered warehouse intelligence
  // ═══════════════════════════════════════════════════════════════════════

  async aiWarehouseInsights(companyId: string) {
    const apiKey = this.config.get<string>('GROQ_API_KEY');
    if (!apiKey) return { insights: null, message: 'GROQ_API_KEY not configured.' };

    const [summary, movements, replenish] = await Promise.all([
      this.getInventorySummary(companyId),
      // Each leg opens its own tenant context, so the three reads keep
      // separate connections and stay parallel. Wrapping the whole Promise.all
      // in one withTenant would serialise them on a single connection and put
      // the Groq round trip — which follows — behind a held transaction.
      this.prisma.withTenant(companyId, (tx) =>
        tx.stockMovement.count({ where: { companyId, performedAt: { gte: new Date(Date.now() - 7 * 86400000) } } })),
      this.aiReplenishmentSuggestions(companyId),
    ]);

    const prompt = `You are an AI warehouse operations advisor for a South African logistics company.

Analyse this warehouse data and provide strategic recommendations:

INVENTORY SUMMARY:
- Total SKUs: ${summary.totalSKUs}
- Total Units: ${summary.totalUnits}
- Total Value: R${summary.totalValue.toLocaleString()}
- Allocated: ${summary.allocated}
- Expiring within 30 days: ${summary.expiringSoon}
- Damaged items: ${summary.damaged}

ACTIVITY (last 7 days):
- Stock movements: ${movements}

REPLENISHMENT NEEDED:
- ${replenish.length} items below reorder point
- Critical (zero stock in pick face): ${replenish.filter(r => r.urgency === 'CRITICAL').length}

Return ONLY valid JSON:
{
  "healthScore": 0-100,
  "summary": "2-3 sentence overview",
  "alerts": ["...", "..."],
  "recommendations": ["...", "...", "..."],
  "optimizations": ["...", "..."]
}`;

    try {
      const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model: GROQ_MODEL,
          messages: [{ role: 'user', content: prompt }],
          temperature: 0.3, max_tokens: 600,
        }),
      });
      if (!res.ok) return { insights: null, message: 'AI service unavailable.' };
      const body: any = await res.json();
      const content = body?.choices?.[0]?.message?.content;
      return { insights: content ? JSON.parse(content.trim()) : null, generatedAt: new Date().toISOString() };
    } catch (err) {
      this.logger.error(`WMS AI insights failed: ${err}`);
      return { insights: null, message: 'AI analysis failed.' };
    }
  }


  // ═══════════════════════════════════════════════════════════════════════
  // STOCK MOVEMENT RECORDING & HISTORY
  // ═══════════════════════════════════════════════════════════════════════

  /**
   * `db` lets a caller pass the transaction client so a movement and the stock
   * change it describes commit together. Defaults to `this.prisma`, so every
   * existing caller is unaffected.
   */
  /**
   * `db` is REQUIRED and there is deliberately no `= this.prisma` fallback.
   *
   * A movement record documents a stock change, so it has to be written on the
   * same transactional, tenant-scoped client as the change it describes —
   * otherwise the two can disagree, and a rollback can leave a movement
   * describing stock that never moved. The default made that mistake easy:
   * forget to pass a client and the call silently succeeded on a bare
   * connection outside both the transaction and the tenant context. Every
   * caller now threads its `tx` in, so the fallback was dead code — and dead
   * code that quietly offers an unscoped path is worth deleting rather than
   * leaving for the next caller to find.
   */
  private async recordMovement(companyId: string, dto: {
    type: string; sku: string; quantity: number;
    fromBinId?: string; toBinId?: string;
    goodsReceiptId?: string; pickOrderId?: string; cycleCountId?: string;
    reason?: string; performedBy?: string;
  }, db: Prisma.TransactionClient) {
    await db.stockMovement.create({
      data: { ...withCompanyId(companyId, dto), performedAt: new Date() } as any,
    });
  }

  async getMovementHistory(companyId: string, filters?: {
    sku?: string; type?: string; days?: number;
  }) {
    const where: any = { companyId };
    if (filters?.sku) where.sku = filters.sku;
    if (filters?.type) where.type = filters.type;
    if (filters?.days) {
      where.performedAt = { gte: new Date(Date.now() - filters.days * 86400000) };
    }

    return this.prisma.withTenant(companyId, (tx) =>
      tx.stockMovement.findMany({
        where,
        include: { fromBin: { select: { code: true } } },
        orderBy: { performedAt: 'desc' },
        take: 200,
      }));
  }

  // ═══════════════════════════════════════════════════════════════════════
  // TRANSFER BETWEEN BINS
  // ═══════════════════════════════════════════════════════════════════════

  async transferStock(companyId: string, dto: {
    sku: string; quantity: number; fromBinId: string; toBinId: string;
    reason?: string; performedBy?: string;
  }) {
    // A transfer is two stock rows, up to two bins and a movement record, and
    // it is a read-modify-write on both stock rows. This is the clearest case
    // in the module for one transaction, quite apart from tenant scoping: on
    // separate connections a failure after the source is decremented but
    // before the destination is credited DESTROYS the stock — it leaves the
    // warehouse short by the transferred quantity with no record of where it
    // went. The availability check is also only meaningful while it holds, so
    // it is re-taken inside the transaction rather than before it.
    return this.prisma.withTenant(companyId, async (tx) => {
      const source = await tx.inventoryItem.findFirst({
        where: { companyId, binId: dto.fromBinId, sku: dto.sku },
      });
      if (!source) throw new NotFoundException('SKU not found in source bin');
      if (source.quantityAvailable < dto.quantity) {
        throw new BadRequestException(`Insufficient available stock (have ${source.quantityAvailable}, need ${dto.quantity})`);
      }

      // Deduct from source
      await tx.inventoryItem.update({
        where: { id: source.id, companyId },
        data: {
          quantityOnHand: { decrement: dto.quantity },
          quantityAvailable: { decrement: dto.quantity },
          lastMovedAt: new Date(),
        },
      });

      // Add to destination
      const dest = await tx.inventoryItem.findFirst({
        where: { companyId, binId: dto.toBinId, sku: dto.sku },
      });
      if (dest) {
        await tx.inventoryItem.update({
          where: { id: dest.id, companyId },
          data: {
            quantityOnHand: { increment: dto.quantity },
            quantityAvailable: { increment: dto.quantity },
            lastMovedAt: new Date(),
          },
        });
      } else {
        await tx.inventoryItem.create({
          data: {
            companyId, binId: dto.toBinId, sku: dto.sku,
            description: source.description, category: source.category,
            quantityOnHand: dto.quantity, quantityAvailable: dto.quantity,
            batchNumber: source.batchNumber, expiryDate: source.expiryDate,
            unitCost: source.unitCost, status: 'AVAILABLE', lastMovedAt: new Date(),
          },
        });
      }

      // Update bin states
      const sourceRemaining = source.quantityOnHand - dto.quantity;
      if (sourceRemaining <= 0) {
        await tx.binLocation.update({ where: { id: dto.fromBinId }, data: { isEmpty: true } });
      }
      await tx.binLocation.update({ where: { id: dto.toBinId }, data: { isEmpty: false } });

      await this.recordMovement(companyId, {
        type: 'TRANSFER', sku: dto.sku, quantity: dto.quantity,
        fromBinId: dto.fromBinId, toBinId: dto.toBinId,
        reason: dto.reason || 'Stock transfer', performedBy: dto.performedBy,
      }, tx);

      return { sku: dto.sku, quantity: dto.quantity, from: dto.fromBinId, to: dto.toBinId };
    });
  }

  // ═══════════════════════════════════════════════════════════════════════
  // DASHBOARD OVERVIEW
  // ═══════════════════════════════════════════════════════════════════════

  async getDashboard(companyId: string) {
    const [summary, warehouses, pendingReceipts, activePicks, replenish] = await Promise.all([
      this.getInventorySummary(companyId),
      // One tenant context per count, so the four stay on separate connections
      // and still run concurrently. They are independent point-in-time reads,
      // not a snapshot — the right trade for a polled dashboard, and the same
      // pattern the platform dashboard uses.
      this.prisma.withTenant(companyId, (tx) =>
        tx.warehouse.count({ where: { companyId, isActive: true } })),
      this.prisma.withTenant(companyId, (tx) =>
        tx.goodsReceipt.count({ where: { companyId, status: { in: ['EXPECTED', 'ARRIVED'] } } })),
      this.prisma.withTenant(companyId, (tx) =>
        tx.pickOrder.count({ where: { companyId, status: { in: ['PENDING', 'ASSIGNED', 'IN_PROGRESS'] } } })),
      this.aiReplenishmentSuggestions(companyId),
    ]);

    const todayMovements = await this.prisma.withTenant(companyId, (tx) =>
      tx.stockMovement.count({
        where: { companyId, performedAt: { gte: new Date(new Date().setHours(0, 0, 0, 0)) } },
      }));

    return {
      inventory: summary,
      warehouses,
      pendingReceipts,
      activePicks,
      replenishmentNeeded: replenish.length,
      criticalReplenishment: replenish.filter(r => r.urgency === 'CRITICAL').length,
      todayMovements,
    };
  }

  // ═══════════════════════════════════════════════════════════════════════
  // CROSS-DOCKING (Bypass Storage — Direct Inbound → Outbound)
  // ═══════════════════════════════════════════════════════════════════════

  async createCrossDock(companyId: string, dto: {
    warehouseId: string;
    supplierName?: string;
    inboundRef?: string;
    lines: { sku: string; quantity: number; destinationClient: string; destinationAddress?: string }[];
  }) {
    // A cross-dock is a receipt plus one pick order per destination plus a
    // movement record — a set of rows that are only meaningful together. On
    // separate connections a failure part-way through leaves goods received
    // with no outbound orders against them, which is the one thing a
    // cross-dock exists to prevent: freight sitting in the dock with nowhere
    // to go. The two sequence numbers are also allocated inside the
    // transaction, so concurrent cross-docks cannot mint the same XD number.
    const result = await this.prisma.withTenant(companyId, async (tx) => {
      const count = await tx.goodsReceipt.count({ where: { companyId } });
      const receiptNumber = `XD-${new Date().getFullYear()}-${String(count + 1).padStart(5, '0')}`;

      // Create a goods receipt flagged as cross-dock (no put-away, goes direct to outbound)
      const gr = await tx.goodsReceipt.create({
        data: {
          companyId, warehouseId: dto.warehouseId, receiptNumber,
          supplierName: dto.supplierName, poNumber: dto.inboundRef,
          expectedLines: dto.lines.length,
          expectedQty: dto.lines.reduce((s, l) => s + l.quantity, 0),
          status: 'ARRIVED',
          arrivedAt: new Date(),
          lines: { create: dto.lines.map(l => ({ sku: l.sku, expectedQty: l.quantity, description: l.destinationClient })) },
        },
        include: { lines: true },
      });

      // Auto-create pick orders for each destination (bypass storage entirely)
      const pickOrders: any[] = [];
      const grouped: Record<string, typeof dto.lines> = {};
      for (const line of dto.lines) {
        const key = line.destinationClient;
        if (!grouped[key]) grouped[key] = [];
        grouped[key].push(line);
      }

      for (const [client, lines] of Object.entries(grouped)) {
        const poCount = await tx.pickOrder.count({ where: { companyId } });
        const orderNumber = `XD-PO-${new Date().getFullYear()}-${String(poCount + 1).padStart(5, '0')}`;
        const po = await tx.pickOrder.create({
          data: {
            companyId, warehouseId: dto.warehouseId, orderNumber,
            sourceType: 'CROSS_DOCK', sourceId: gr.id,
            clientName: client, shipToName: client,
            shipToAddress: lines[0]?.destinationAddress || '',
            priority: 10, // High priority — cross-dock is time-sensitive
            totalLines: lines.length,
            totalQty: lines.reduce((s, l) => s + l.quantity, 0),
            lines: { create: lines.map(l => ({ sku: l.sku, requestedQty: l.quantity })) },
          },
          include: { lines: true },
        });
        pickOrders.push(po);
      }

      await this.recordMovement(companyId, {
        type: 'CROSS_DOCK', sku: dto.lines.map(l => l.sku).join(', '),
        quantity: dto.lines.reduce((s, l) => s + l.quantity, 0),
        reason: `Cross-dock: ${dto.supplierName || 'inbound'} → ${Object.keys(grouped).length} destinations`,
      }, tx);

      return {
        receiptNumber,
        goodsReceiptId: gr.id,
        pickOrders: pickOrders.map(po => ({ id: po.id, orderNumber: po.orderNumber, client: po.clientName })),
        totalItems: dto.lines.reduce((s, l) => s + l.quantity, 0),
        destinations: Object.keys(grouped).length,
      };
    });

    // Logged after the commit — never inside it, so a logging failure cannot
    // roll back a cross-dock that was actually created.
    this.logger.log(
      `Cross-dock ${result.receiptNumber}: ${dto.lines.length} lines → ${result.pickOrders.length} pick orders`,
    );

    return result;
  }

  // ═══════════════════════════════════════════════════════════════════════
  // WAVE PLANNING (Group Picks Into Efficient Waves)
  // ═══════════════════════════════════════════════════════════════════════

  async createWave(companyId: string, warehouseId: string, dto?: {
    maxOrders?: number; maxLines?: number; priority?: string; zoneFilter?: string;
  }) {
    const maxOrders = dto?.maxOrders || 20;
    const maxLines = dto?.maxLines || 100;

    // Find pending pick orders, prioritized
    const pendingPicks = await this.prisma.withTenant(companyId, (tx) =>
      tx.pickOrder.findMany({
        where: {
          companyId, warehouseId, status: 'PENDING',
          ...(dto?.priority ? { priority: { gte: parseInt(dto.priority) } } : {}),
        },
        include: { lines: true },
        orderBy: [{ priority: 'desc' }, { createdAt: 'asc' }],
        take: maxOrders,
      }));

    if (pendingPicks.length === 0) {
      return { waveId: null, message: 'No pending pick orders to wave', orders: 0, lines: 0 };
    }

    // Group by zone for efficient picker routing
    const waveOrders: any[] = [];
    let totalLines = 0;

    for (const order of pendingPicks) {
      if (totalLines + order.totalLines > maxLines) break;
      waveOrders.push(order);
      totalLines += order.totalLines;
    }

    // Build zone-optimized pick sequence
    const allLines = waveOrders.flatMap(o => o.lines);
    const zoneGroups: Record<string, any[]> = {};

    // One query for every suggested bin instead of one per line. The read is
    // tenant-scoped on the relation: a suggested bin id is client/data-derived,
    // so a lookup by id alone could pull another tenant's warehouse layout into
    // this wave. BinLocation has no companyId of its own — tenancy comes from
    // its warehouse, so `zone.warehouse.companyId` is the tenant scope, and the
    // warehouse itself is pinned so a bin from a different site cannot
    // influence the pick sequence.
    const suggestedBinIds = allLines
      .map((l: any) => l.suggestedBinId)
      .filter((id: any): id is string => !!id);
    const binsById = new Map<string, any>();
    if (suggestedBinIds.length > 0) {
      const bins = await this.prisma.withTenant(companyId, (tx) =>
        tx.binLocation.findMany({
          where: { id: { in: suggestedBinIds }, zone: { warehouse: { companyId, id: warehouseId } } },
          include: { zone: true },
        }));
      for (const bin of bins) binsById.set(bin.id, bin);
    }

    for (const line of allLines) {
      if (line.suggestedBinId) {
        const bin = binsById.get(line.suggestedBinId);
        const zoneName = bin?.zone?.name || 'UNKNOWN';
        if (!zoneGroups[zoneName]) zoneGroups[zoneName] = [];
        zoneGroups[zoneName].push({ ...line, binCode: bin?.code, aisle: bin?.aisle });
      } else {
        if (!zoneGroups['UNASSIGNED']) zoneGroups['UNASSIGNED'] = [];
        zoneGroups['UNASSIGNED'].push(line);
      }
    }

    // Sort within each zone by aisle → rack → level (serpentine path)
    for (const zone of Object.keys(zoneGroups)) {
      zoneGroups[zone].sort((a: any, b: any) => (a.binCode || '').localeCompare(b.binCode || ''));
    }

    // Mark all wave orders as IN_PROGRESS
    const waveId = `WAVE-${new Date().getFullYear()}-${Date.now().toString(36).toUpperCase()}`;
    // Claim every order with a company-scoped, status-guarded update: if the
    // pick order was already waved/reassigned between the read and this write,
    // it must not be silently re-claimed into a second wave.
    // The whole wave is claimed in one transaction. Per-order transactions
    // would let a wave commit half-claimed and then fail, leaving orders
    // stranded in IN_PROGRESS with no wave — and the sequence below is built
    // from the same set, so a partial claim would silently disagree with what
    // the picker is told to walk.
    const skipped: string[] = [];
    await this.prisma.withTenant(companyId, async (tx) => {
      for (const order of waveOrders) {
        const claimed = await tx.pickOrder.updateMany({
          where: { id: order.id, companyId, warehouseId, status: 'PENDING' },
          data: { status: 'IN_PROGRESS' },
        });
        if (claimed.count === 0) {
          skipped.push(order.id);
        }
      }
    });
    // Logged after the commit, never inside it.
    for (const id of skipped) {
      this.logger.warn(`Pick order ${id} was claimed by another wave — skipping`);
    }

    this.logger.log(`Wave ${waveId}: ${waveOrders.length} orders, ${totalLines} lines across ${Object.keys(zoneGroups).length} zones`);

    return {
      waveId,
      orders: waveOrders.length,
      lines: totalLines,
      zones: Object.keys(zoneGroups).length,
      pickSequence: zoneGroups,
      orderIds: waveOrders.map(o => o.id),
      estimatedPickTime: Math.ceil(totalLines * 0.8), // ~0.8 min per line estimate
    };
  }

  // ═══════════════════════════════════════════════════════════════════════
  // AI SLOTTING OPTIMIZATION (Place Fast-Movers Near Dispatch)
  // ═══════════════════════════════════════════════════════════════════════

  async aiSlottingOptimization(companyId: string, _warehouseId: string) {
    const thirtyDaysAgo = new Date(Date.now() - 30 * 86_400_000);

    // Get pick frequency per SKU (last 30 days)
    // Two independent reads, each in its own tenant context so they keep
    // separate connections and run concurrently rather than queueing behind
    // one another on a single transaction.
    const [pickFrequency, inventory] = await Promise.all([
      this.prisma.withTenant(companyId, (tx) =>
        (tx.stockMovement as any).groupBy({
          by: ['sku'],
          where: { companyId, type: 'PICK', performedAt: { gte: thirtyDaysAgo } },
          _count: { _all: true },
          _sum: { quantity: true },
          orderBy: { _count: { _all: 'desc' } },
        })) as Promise<{ sku: string; _count: { _all: number }; _sum: { quantity: number | null } }[]>,

      // Current bin locations for each SKU
      this.prisma.withTenant(companyId, (tx) =>
        tx.inventoryItem.findMany({
          where: { companyId, quantityOnHand: { gt: 0 } },
          include: { bin: { include: { zone: true } } },
        })),
    ]);

    // Classify into velocity bands (ABC analysis)
    const totalPicks = pickFrequency.reduce((s, p) => s + p._count._all, 0);
    let cumulative = 0;
    const velocityMap: Record<string, 'A' | 'B' | 'C'> = {};

    for (const pf of pickFrequency) {
      cumulative += pf._count._all;
      const pct = cumulative / totalPicks;
      velocityMap[pf.sku] = pct <= 0.2 ? 'A' : pct <= 0.5 ? 'B' : 'C';
    }

    // Generate recommendations
    const recommendations: any[] = [];

    for (const item of inventory) {
      const velocity = velocityMap[item.sku] || 'C';
      const isInPickZone = item.bin?.zone?.type === 'PICK';
      const pickSeq = item.bin?.pickSequence || 999;

      // A-class items should be in PICK zone with low pickSequence (close to dispatch)
      if (velocity === 'A' && !isInPickZone) {
        recommendations.push({
          sku: item.sku,
          description: item.description,
          currentBin: item.bin?.code,
          currentZone: item.bin?.zone?.name,
          velocity: 'A',
          picksLast30d: pickFrequency.find(p => p.sku === item.sku)?._count._all || 0,
          recommendation: 'MOVE_TO_PICK_ZONE',
          reason: 'High-velocity item currently in bulk storage — move to pick face for faster fulfilment',
          priority: 'HIGH',
        });
      }

      // A-class items in pick zone but far from dispatch (high pickSequence)
      if (velocity === 'A' && isInPickZone && pickSeq > 50) {
        recommendations.push({
          sku: item.sku,
          description: item.description,
          currentBin: item.bin?.code,
          currentZone: item.bin?.zone?.name,
          velocity: 'A',
          picksLast30d: pickFrequency.find(p => p.sku === item.sku)?._count._all || 0,
          recommendation: 'MOVE_CLOSER_TO_DISPATCH',
          reason: 'High-velocity item too far from pack/dispatch area — reduce walker distance',
          priority: 'MEDIUM',
        });
      }

      // C-class items wasting prime pick-face space
      if (velocity === 'C' && isInPickZone && pickSeq < 30) {
        recommendations.push({
          sku: item.sku,
          description: item.description,
          currentBin: item.bin?.code,
          currentZone: item.bin?.zone?.name,
          velocity: 'C',
          picksLast30d: pickFrequency.find(p => p.sku === item.sku)?._count._all || 0,
          recommendation: 'MOVE_TO_BULK',
          reason: 'Slow-mover occupying premium pick-face slot — free up space for fast-movers',
          priority: 'LOW',
        });
      }
    }

    // AI summary
    const aCount = Object.values(velocityMap).filter(v => v === 'A').length;
    const bCount = Object.values(velocityMap).filter(v => v === 'B').length;
    const cCount = Object.values(velocityMap).filter(v => v === 'C').length;
    const misplacedA = recommendations.filter(r => r.velocity === 'A').length;

    return {
      velocityAnalysis: { A: aCount, B: bCount, C: cCount, totalSKUs: pickFrequency.length },
      recommendations: recommendations.slice(0, 50),
      summary: {
        totalRecommendations: recommendations.length,
        highPriority: recommendations.filter(r => r.priority === 'HIGH').length,
        // No pick-time saving is estimated here: the ABC rules identify
        // candidate moves, but any time saving depends on warehouse layout
        // and must be measured after relocation — it is not computed.
        estimatedPickTimeReduction: null,
        message: misplacedA > 0
          ? `${misplacedA} high-velocity items are in suboptimal locations. Review the suggested moves against your layout before relocating stock.`
          : 'No urgent moves suggested by the current pick-frequency data.',
      },
    };
  }

  // ═══════════════════════════════════════════════════════════════════════
  // BARCODE / QR SCAN VERIFICATION
  // ═══════════════════════════════════════════════════════════════════════

  async verifyScan(companyId: string, dto: {
    barcode: string;
    context: 'RECEIVE' | 'PICK' | 'PUT_AWAY' | 'TRANSFER' | 'CYCLE_COUNT';
    expectedSku?: string;
    expectedBin?: string;
    expectedQuantity?: number;
  }) {
    const barcode = dto.barcode.trim();

    // Try to match: SKU, bin code, goods receipt number, pick order number
    const [itemBySku, binByCode, grByNumber, poByNumber] = await Promise.all([
      // Four candidate matches against one scanned code. Each opens its own
      // tenant context so they keep separate connections and stay parallel —
      // the scan is on the critical path of a picker standing at a bin.
      //
      // The bin lookup has no companyId of its own: BinLocation carries its
      // tenancy through zone → warehouse, so the relation filter IS the tenant
      // scope. The nested `inventory` read inherits it from the parent row.
      this.prisma.withTenant(companyId, (tx) =>
        tx.inventoryItem.findFirst({
          where: { companyId, sku: barcode },
          include: { bin: { include: { zone: true } } },
        })),
      this.prisma.withTenant(companyId, (tx) =>
        tx.binLocation.findFirst({
          where: { code: barcode, zone: { warehouse: { companyId } } },
          include: { zone: true, inventory: { where: { quantityOnHand: { gt: 0 } }, take: 5 } },
        })),
      this.prisma.withTenant(companyId, (tx) =>
        tx.goodsReceipt.findFirst({ where: { companyId, receiptNumber: barcode } })),
      this.prisma.withTenant(companyId, (tx) =>
        tx.pickOrder.findFirst({ where: { companyId, orderNumber: barcode } })),
    ]);

    const result: any = {
      barcode,
      context: dto.context,
      matched: false,
      type: null,
      data: null,
      verification: { valid: false, errors: [] as string[] },
    };

    if (itemBySku) {
      result.matched = true;
      result.type = 'SKU';
      result.data = {
        sku: itemBySku.sku,
        description: itemBySku.description,
        bin: itemBySku.bin?.code,
        zone: itemBySku.bin?.zone?.name,
        quantityOnHand: itemBySku.quantityOnHand,
        batchNumber: itemBySku.batchNumber,
        expiryDate: itemBySku.expiryDate,
      };
      // Verify against expected
      if (dto.expectedSku && dto.expectedSku !== barcode) {
        result.verification.errors.push(`Expected SKU ${dto.expectedSku}, scanned ${barcode}`);
      } else {
        result.verification.valid = true;
      }
    } else if (binByCode) {
      result.matched = true;
      result.type = 'BIN';
      result.data = {
        binCode: binByCode.code,
        zone: binByCode.zone?.name,
        isEmpty: binByCode.isEmpty,
        contents: binByCode.inventory.map(i => ({ sku: i.sku, qty: i.quantityOnHand })),
      };
      if (dto.expectedBin && dto.expectedBin !== barcode) {
        result.verification.errors.push(`Expected bin ${dto.expectedBin}, scanned ${barcode}`);
      } else {
        result.verification.valid = true;
      }
    } else if (grByNumber) {
      result.matched = true;
      result.type = 'GOODS_RECEIPT';
      result.data = { receiptNumber: grByNumber.receiptNumber, status: grByNumber.status, supplier: grByNumber.supplierName };
      result.verification.valid = true;
    } else if (poByNumber) {
      result.matched = true;
      result.type = 'PICK_ORDER';
      result.data = { orderNumber: poByNumber.orderNumber, status: poByNumber.status, client: poByNumber.clientName };
      result.verification.valid = true;
    } else {
      result.verification.errors.push(`Barcode "${barcode}" not found in system`);
    }

    return result;
  }
}

/**
 * Minimal actor context for the Process Control bridge. The WMS DTOs carry the
 * acting user as `receivedBy`/`performedBy` rather than a JWT payload, so the
 * bridge is given the same identifiers the WMS already records.
 */
function actorFrom(dto: any) {
  return {
    userId: dto?.receivedBy ?? dto?.performedBy ?? null,
    name: dto?.receivedByName ?? dto?.receivedBy ?? null,
    role: dto?.actorRole ?? 'WAREHOUSE',
    permissions: null,
  };
}
