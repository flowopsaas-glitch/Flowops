import { Injectable, Logger, Optional } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { PlatformPrismaService } from '../prisma/platform-prisma.service';

export type AuditEntry = {
  action: string;
  actorType?: 'owner' | 'tenant' | 'system';
  actorId?: string | null;
  actorEmail?: string | null;
  targetType?: string | null;
  targetId?: string | null;
  targetName?: string | null;
  metadata?: Record<string, any> | null;
  ip?: string | null;
};

/**
 * The company an audit row is about: `metadata.companyId`, when it is a non-empty string.
 * Exported so the write and the rows it produces agree on one rule.
 */
export function auditCompanyId(metadata: Record<string, any> | null | undefined): string | null {
  const value = metadata?.companyId;
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

/**
 * Central audit trail for privileged platform actions. Best-effort: a logging
 * failure must never break the underlying action, so writes are wrapped and
 * errors are swallowed (with a server-side warning).
 *
 * Tenant rows are written inside that tenant's context. The application role's
 * INSERT policy allows any company, but Prisma's `create` returns the new row
 * (INSERT ... RETURNING), and the row must pass the SELECT policy too. Only a
 * matching context satisfies it. Owner and platform rows (no company) go through
 * the platform client, which reads every row.
 */
@Injectable()
export class AuditService {
  private readonly logger = new Logger(AuditService.name);

  constructor(
    private prisma: PrismaService,
    @Optional() private readonly platformPrisma?: PlatformPrismaService,
  ) {}

  private get platform(): PrismaClient {
    return (this.platformPrisma ?? this.prisma) as unknown as PrismaClient;
  }

  /** Returns the id of the audit_logs row, or null if the write failed (it never throws). */
  async record(entry: AuditEntry): Promise<string | null> {
    const companyId = auditCompanyId(entry.metadata);
    try {
      const data = {
        action: entry.action,
        actorType: entry.actorType ?? 'owner',
        actorId: entry.actorId ?? null,
        actorEmail: entry.actorEmail ?? null,
        targetType: entry.targetType ?? null,
        targetId: entry.targetId ?? null,
        targetName: entry.targetName ?? null,
        metadata: entry.metadata ?? undefined,
        ip: entry.ip ?? null,
      };
      // companyId is NOT written: the database derives it from metadata.companyId (generated column).
      const row = companyId
        ? await this.prisma.withTenant(companyId, (tx) => tx.auditLog.create({ data }))
        : await this.platform.auditLog.create({ data });
      return row?.id ?? null;
    } catch (err) {
      this.logger.warn(`Failed to write audit log for ${entry.action}: ${err}`);
      return null;
    }
  }

  /**
   * Owner-only, reads across every tenant. It runs on the platform client because a
   * tenant-scoped read on the application role would return only that tenant's rows.
   */
  async list(query?: { action?: string; actorId?: string; targetId?: string; limit?: number }) {
    const where: any = {};
    if (query?.action) where.action = query.action;
    if (query?.actorId) where.actorId = query.actorId;
    if (query?.targetId) where.targetId = query.targetId;
    return this.platform.auditLog.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: Math.min(Number(query?.limit) || 200, 500),
    });
  }
}
