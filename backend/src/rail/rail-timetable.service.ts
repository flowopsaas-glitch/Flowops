import { createHash } from 'crypto';
import {
  BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, Optional,
} from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { AuditService } from '../audit/audit.service';
import { BillingService } from '../billing/billing.service';
import { PrismaService } from '../prisma/prisma.service';
import { PlatformPrismaService } from '../prisma/platform-prisma.service';
import { parseRailScheduleBatches } from './rail-timetable.parser';

const INSERT_BATCH_SIZE = 1_000;

@Injectable()
export class RailTimetableService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly billing: BillingService,
    private readonly audit: AuditService,
    @Optional() private readonly platformPrisma?: PlatformPrismaService,
  ) {}

  private get platform(): PrismaClient {
    return (this.platformPrisma ?? this.prisma) as unknown as PrismaClient;
  }

  private async assertEntitled(companyId: string): Promise<void> {
    if (!(await this.billing.hasFeature(companyId, 'rail'))) {
      throw new ForbiddenException(
        'Rail & Intermodal is an Enterprise feature. Upgrade your plan to import timetables.',
      );
    }
  }

  async importFile(
    companyId: string,
    actorId: string,
    file: { originalname: string; mimetype: string; buffer: Buffer },
  ) {
    await this.assertEntitled(companyId);
    return this.persistImport(companyId, companyId, actorId, 'tenant', file);
  }

  async importSharedFile(
    actorId: string,
    file: { originalname: string; mimetype: string; buffer: Buffer },
  ) {
    return this.persistImport(null, 'shared-transnet', actorId, 'owner', file);
  }

  /**
   * Run `fn` in the context that owns the rows being touched.
   *
   * A tenant import carries that tenant's companyId and runs inside that
   * tenant's context. A shared import is a platform row: `companyId` is NULL,
   * there is no tenant to name, and naming one is not neutral. Under the
   * shared policy a NULL row is visible with no context set and hidden from a
   * context that names a tenant, so opening a tenant context here would hide
   * the row from the very query writing it — which is how a shared timetable
   * gets published and then reads back as nothing.
   *
   * The owner path therefore runs in a plain transaction, which is what "this
   * row belongs to the platform" means.
   *
   * Passing a null companyId straight to `withTenant` is not the alternative:
   * it rejects the value, and it is right to. A context that establishes no
   * tenant is the failure mode that guard exists to prevent. The distinction
   * here is that there is genuinely no tenant, so no context is opened at all
   * rather than an empty one wearing the shape of a real one.
   */
  private runInScope<T>(
    companyId: string | null,
    fn: (db: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    const options = { maxWait: 10_000, timeout: 180_000 };
    if (companyId === null) {
      // PLATFORM TRANSACTION: no tenant exists for a shared import — the row
      // belongs to the platform, and the shared policy hides NULL rows from any
      // context that names a tenant. See the comment on this method.
      return this.platform.$transaction(fn, options);
    }
    return this.prisma.withTenant(companyId, fn, options);
  }

  private async persistImport(
    companyId: string | null,
    scopeKey: string,
    actorId: string,
    actorType: 'tenant' | 'owner',
    file: { originalname: string; mimetype: string; buffer: Buffer },
  ) {
    if (!file || !Buffer.isBuffer(file.buffer) || file.buffer.length === 0) {
      throw new BadRequestException('No valid timetable file provided');
    }
    if (file.buffer.length > 25 * 1024 * 1024) {
      throw new BadRequestException('Timetable file cannot exceed 25 MB');
    }
    const originalName = typeof file.originalname === 'string' ? file.originalname : '';
    const sourceName = originalName.split(/[\\/]/).pop()?.slice(0, 255);
    if (!sourceName || !/\.(txt|tsv)$/i.test(sourceName)) {
      throw new BadRequestException('Upload a .txt or .tsv tab-separated timetable file');
    }
    const mimeType = String(file.mimetype ?? '').toLowerCase().split(';', 1)[0].trim();
    if (!['text/plain', 'text/tab-separated-values', 'text/tsv', 'application/vnd.ms-excel', 'application/octet-stream'].includes(mimeType)) {
      throw new BadRequestException('Timetable uploads must be plain text or tab-separated values');
    }

    const sourceHash = createHash('sha256').update(file.buffer).digest('hex');
    let scheduleImport;
    try {
      // The dedupe read and the write share ONE context rather than the read
      // running loose beforehand. Two reasons: the read is scoped for the
      // tenant path instead of relying on its where clause alone, and checking
      // the hash in the same transaction that inserts it closes the gap where
      // a second upload of the same file lands between the check and the
      // insert. The P2002 catch below was already the backstop for that race;
      // this removes the race instead of only surviving it.
      scheduleImport = await this.runInScope(companyId, async (tx) => {
        // Scope the dedupe to the same companyId the create below writes. scopeKey
        // is already the companyId for the tenant path (or the literal
        // 'shared-transnet' for the owner path), but filtering on the column as
        // well means a tenant can never collide with — or be blocked by —
        // another tenant's import of the same file, and it is the column RLS
        // actually reads.
        const existing = await tx.railScheduleImport.findFirst({
          where: { scopeKey, sourceHash, companyId },
          select: { id: true },
        });
        if (existing) throw new ConflictException('This timetable file has already been published or imported');

        const created = await tx.railScheduleImport.create({
          data: {
            companyId,
            scopeKey,
            sourceName,
            sourceHash,
            rowCount: 0,
            importedBy: actorId,
          },
        });
        let rowCount = 0;
        for (const batch of parseRailScheduleBatches(file.buffer, INSERT_BATCH_SIZE)) {
          rowCount += batch.length;
          await tx.railScheduleRow.createMany({
            data: batch.map((row) => ({
              ...row,
              companyId,
              importId: created.id,
            })),
          });
        }
        await tx.railScheduleImport.update({ where: { id: created.id }, data: { rowCount } });
        return { ...created, rowCount };
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException('This timetable file has already been imported');
      }
      throw error;
    }

    await this.audit.record({
      action: actorType === 'owner' ? 'rail.timetable.shared_published' : 'rail.timetable.imported',
      actorType,
      actorId,
      targetType: 'rail_schedule_import',
      targetId: scheduleImport.id,
      targetName: sourceName,
      metadata: { companyId, scopeKey, rowCount: scheduleImport.rowCount, sourceHash },
    });
    return scheduleImport;
  }

  /**
   * Owner-facing listing of the platform's shared timetables.
   *
   * Reads rows the platform owns (`companyId IS NULL`), so there is no tenant
   * to scope by: this is the owner console, reached behind OwnerAuthGuard with
   * no company in the request. The shared policy exposes exactly these rows
   * with no context set, and keeps exposing them once Phase 2 turns rls_strict
   * on — which the plain guard would not, since with no context and strict on
   * it matches nothing at all.
   *
   * Deliberately NOT wrapped in withTenant. There is no tenant here, and the
   * scanner exemption for this method records that rather than hiding it.
   */
  async listSharedImports() {
    return this.platform.railScheduleImport.findMany({
      where: { companyId: null },
      orderBy: { importedAt: 'desc' },
      take: 100,
      select: {
        id: true,
        sourceName: true,
        rowCount: true,
        importedBy: true,
        importedAt: true,
        companyId: true,
      },
    });
  }

  /**
   * A tenant's own imports plus the platform's shared ones.
   *
   * Two populations in one query, and the tenant context has to be able to see
   * both: `companyId = null` rows are the shared timetables every entitled
   * tenant may read. That is only true because these tables sit on the shared
   * policy — under the plain guard a NULL row matches no branch once a tenant
   * is set, and every shared timetable would drop out of this listing the
   * moment it was scoped.
   */
  async listImports(companyId: string) {
    await this.assertEntitled(companyId);
    return this.prisma.withTenant(companyId, (tx) =>
      tx.railScheduleImport.findMany({
        where: { OR: [{ companyId }, { companyId: null }] },
        orderBy: { importedAt: 'desc' },
        take: 100,
        select: {
          id: true,
          sourceName: true,
          rowCount: true,
          importedBy: true,
          importedAt: true,
          companyId: true,
        },
      }),
    );
  }

  async listRows(
    companyId: string,
    importId: string,
    filters: { origin?: string; train?: string; corridor?: string; q?: string; page?: string; limit?: string },
  ) {
    await this.assertEntitled(companyId);
    // Before anything else: with no tenant there is no row visibility to
    // establish, and an empty companyId would otherwise match the shared rows
    // through `OR: [{ companyId: '' }, { companyId: null }]`. Fail closed
    // rather than letting a blank tenant read the platform's timetables.
    if (!companyId) {
      throw new ForbiddenException('A tenant company is required to access timetable rows');
    }
    const page = this.parsePositiveInteger(filters.page, 1, 'page');
    const limit = this.parsePositiveInteger(filters.limit, 100, 'limit');
    if (limit > 500) throw new BadRequestException('limit cannot exceed 500');

    // One context for the import lookup and the row read, so the import cannot
    // be withdrawn between authorising against it and reading its rows.
    return this.prisma.withTenant(companyId, async (tx) => {
      const scheduleImport = await tx.railScheduleImport.findFirst({
        where: { id: importId, OR: [{ companyId }, { companyId: null }] },
        select: { id: true, companyId: true },
      });
      if (!scheduleImport) throw new NotFoundException('Timetable import not found');

      const where: Prisma.RailScheduleRowWhereInput = {
        importId,
        // Tenant uploads are visible only to their owner; shared imports are
        // visible to every entitled tenant and retain companyId = null.
        companyId: scheduleImport.companyId,
      };
      if (filters.origin) where.origin = { equals: filters.origin, mode: 'insensitive' };
      if (filters.train) where.train = filters.train;
      if (filters.corridor) where.corridor = { equals: filters.corridor, mode: 'insensitive' };
      if (filters.q) {
        where.AND = [{
          OR: [
            { origin: { contains: filters.q, mode: 'insensitive' } },
            { train: { contains: filters.q, mode: 'insensitive' } },
            { corridor: { contains: filters.q, mode: 'insensitive' } },
            { station: { contains: filters.q, mode: 'insensitive' } },
            { destination: { contains: filters.q, mode: 'insensitive' } },
          ],
        }];
      }

      const [data, total] = await Promise.all([
        tx.railScheduleRow.findMany({
          where,
          orderBy: { sourceRow: 'asc' },
          skip: (page - 1) * limit,
          take: limit,
        }),
        tx.railScheduleRow.count({ where }),
      ]);
      return { data, total, page, limit };
    });
  }

  private parsePositiveInteger(value: string | undefined, defaultValue: number, name: string): number {
    if (value === undefined) return defaultValue;
    if (!/^[1-9]\d*$/.test(value)) {
      throw new BadRequestException(`${name} must be a positive integer`);
    }
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed)) {
      throw new BadRequestException(`${name} is outside the supported range`);
    }
    return parsed;
  }
}
