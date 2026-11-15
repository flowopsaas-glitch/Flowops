import { Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { checkContainerNumber } from './container-check-digit';

@Injectable()
export class ContainersService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Ensure the file exists and belongs to this tenant.
   *
   * `tx` lets a caller fold this check into the transaction it is already in.
   * That is the whole point: a check that runs on one connection and a write
   * that runs on another leave a window in which the file can be deleted or
   * handed to another tenant, and the write lands anyway. Every method below
   * checks and writes together.
   */
  private async assertFile(companyId: string, fileId: string, tx?: Prisma.TransactionClient) {
    return this.prisma.scoped(companyId, tx, async (db) => {
      const f = await db.shipmentFile.findFirst({ where: { id: fileId, companyId }, select: { id: true } });
      if (!f) throw new NotFoundException('Shipment file not found');
    });
  }

  async addContainer(
    companyId: string,
    fileId: string,
    dto: { containerNo: string; isoType: string; sealNo?: string; vgmKg?: number },
  ) {
    const check = checkContainerNumber(dto.containerNo);
    // Check and insert in one transaction: a container must not be attachable
    // to a file that stopped belonging to this tenant between the two.
    const created = await this.prisma.withTenant(companyId, async (tx) => {
      await this.assertFile(companyId, fileId, tx);
      return tx.shipmentContainer.create({
        data: {
          fileId,
          containerNo: check.normalized || dto.containerNo,
          isoType: dto.isoType,
          sealNo: dto.sealNo ?? null,
          vgmKg: dto.vgmKg ?? null,
        },
      });
    });
    // Warn (don't block) on a failed check digit — operators often paste from docs.
    return { ...created, checkDigitValid: check.checkDigitValid, wellFormed: check.wellFormed };
  }

  async removeContainer(companyId: string, fileId: string, containerId: string) {
    await this.prisma.withTenant(companyId, async (tx) => {
      await this.assertFile(companyId, fileId, tx);
      await tx.shipmentContainer.deleteMany({ where: { id: containerId, fileId } });
    });
    return { deleted: true };
  }

  async addCargo(
    companyId: string,
    fileId: string,
    dto: { description: string; pieces?: number; weightKg?: number; dimensions?: string; hsCode?: string; customsValue?: number },
  ) {
    return this.prisma.withTenant(companyId, async (tx) => {
      await this.assertFile(companyId, fileId, tx);
      return tx.cargoLine.create({
        data: {
          fileId,
          description: dto.description,
          pieces: dto.pieces ?? null,
          weightKg: dto.weightKg ?? null,
          dimensions: dto.dimensions ?? null,
          hsCode: dto.hsCode ?? null,
          customsValue: dto.customsValue ?? null,
        },
      });
    });
  }

  async removeCargo(companyId: string, fileId: string, cargoId: string) {
    await this.prisma.withTenant(companyId, async (tx) => {
      await this.assertFile(companyId, fileId, tx);
      await tx.cargoLine.deleteMany({ where: { id: cargoId, fileId } });
    });
    return { deleted: true };
  }

  /** Update a cargo line (HS code, customs value, duty rate, etc.). */
  async updateCargo(
    companyId: string,
    fileId: string,
    cargoId: string,
    dto: { description?: string; hsCode?: string; customsValue?: number; dutyRatePct?: number; pieces?: number; weightKg?: number; dimensions?: string },
  ) {
    const data: any = {};
    for (const k of ['description', 'hsCode', 'customsValue', 'dutyRatePct', 'pieces', 'weightKg', 'dimensions'] as const) {
      if (dto[k] !== undefined) data[k] = dto[k];
    }
    return this.prisma.withTenant(companyId, async (tx) => {
      await this.assertFile(companyId, fileId, tx);
      await tx.cargoLine.updateMany({ where: { id: cargoId, fileId }, data });
      return tx.cargoLine.findFirst({ where: { id: cargoId, fileId } });
    });
  }
}
