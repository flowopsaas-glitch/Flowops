import { 
  Controller, 
  Get, 
  Patch, 
  Body, 
  NotFoundException, 
  ConflictException,
  ForbiddenException,
  BadRequestException,
  UseGuards,
  Logger,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { WaybillStatus } from '@prisma/client';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { CurrentUser } from '../common/decorators/user.decorator';
import { AuthenticatedUser } from '../common/types/authenticated-user';
import { AuditService } from '../audit/audit.service';
import {
  AI_ADMIN_ROLES,
  AI_OPERATIONAL_ROLES,
  isAiChaosSimulationAllowed,
} from './ai-security.policy';

// 💡 Patched: Changed from 'api/ai-diagnostics' to 'ai-diagnostics' 
// This avoids the /api/api/ path mirroring since the global prefix is already 'api'
//
// SECURITY: every endpoint here is tenant-scoped. Before this hardening, `logs`
// returned the platform-wide audit log and `simulate-chaos` accepted any
// companyId from the request body.
@Controller('ai-diagnostics')
@UseGuards(JwtAuthGuard, RolesGuard)
export class AiDiagnosticsController {
  private readonly logger = new Logger(AiDiagnosticsController.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  /**
   * 📜 Fetch operational intelligence audit trail metrics — for THIS tenant only.
   *
   * audit_logs.companyId is the tenant's column (set from metadata.companyId on write). Rows written
   * before the column existed are NULL and are matched through metadata (migration 20261207092000, which
   * does not backfill). The row policy keeps this read to the caller's company. Rows with a company are
   * index-driven; the legacy rows are matched through metadata and are not, until they are backfilled.
   * Owner/platform entries have companyId NULL and are never returned.
   */
  @Get('logs')
  @Roles(...AI_OPERATIONAL_ROLES)
  async getSystemHealth(@CurrentUser() user: AuthenticatedUser) {
    // The tenant context is what the audit_logs SELECT policy checks. Without it the read returns nothing.
    return this.prisma.withTenant(user.companyId, (tx) =>
      tx.auditLog.findMany({
        // Rows written before companyId existed have it NULL; they are this company's by metadata.
        where: {
          OR: [
            { companyId: user.companyId },
            { companyId: null, metadata: { path: ['companyId'], equals: user.companyId } },
          ],
        },
        orderBy: { createdAt: 'desc' },
        take: 50,
      }),
    );
  }

  /**
   * 📊 Compile real-time system performance data — this tenant's waybills only.
   */
  @Get('system-check')
  @Roles(...AI_OPERATIONAL_ROLES)
  async systemCheck(@CurrentUser() user: AuthenticatedUser) {
    const counts = await this.prisma.withTenant(user.companyId, (tx) =>
      tx.waybill.groupBy({
        by: ['status'],
        where: { companyId: user.companyId },
        _count: { _all: true },
      }),
    );
    return { 
      waybillStats: counts, 
      timestamp: new Date().toISOString() 
    };
  }

  /**
   * ⚡ Chaos Injection Routine
   *
   * Deliberately corrupts a waybill (FAILED_DELIVERY, totalAmount 0), so it is:
   *   - ADMIN / COMPANY_ADMIN only,
   *   - confined to the caller's own tenant (a body companyId that differs is
   *     rejected, never obeyed),
   *   - disabled in production unless ALLOW_AI_CHAOS_SIMULATION=true,
   *   - audited.
   */
  @Patch('simulate-chaos')
  @Roles(...AI_ADMIN_ROLES)
  async simulateChaos(
    @CurrentUser() user: AuthenticatedUser,
    @Body('companyId') requestedCompanyId?: string | number,
  ) {
    if (!isAiChaosSimulationAllowed()) {
      this.logger.error(`🛑 simulate-chaos refused for ${user.email}: disabled in production.`);
      throw new ForbiddenException(
        'Chaos simulation is disabled in production (set ALLOW_AI_CHAOS_SIMULATION=true to enable it deliberately).',
      );
    }

    if (requestedCompanyId !== undefined && requestedCompanyId !== null && String(requestedCompanyId) !== user.companyId) {
      throw new ForbiddenException('Chaos simulation can only target your own company.');
    }
    if (!user.companyId) {
      throw new BadRequestException('Authenticated company context is required.');
    }

    // The read picks the victim and the write corrupts it, so they share one
    // tenant context and the update is scoped by companyId as well as id: the
    // guard above is what confines this endpoint, and the row it approved must
    // be the row that is written.
    // The victim is never a parcel whose outcome is final: a delivered parcel carries its proof of
    // delivery, and a returned or cancelled one is closed. Corrupting those would damage evidence
    // and money, not simulate a fault. The write is scoped by company as well as id, and must hit
    // exactly one row, so the row that was chosen is the row that changes.
    const CHAOS_EXCLUDED_STATUSES = [WaybillStatus.DELIVERED, WaybillStatus.RETURNED, WaybillStatus.CANCELLED];
    const targetWaybillId = await this.prisma.withTenant(user.companyId, async (tx) => {
      const targetWaybill = await tx.waybill.findFirst({
        where: { companyId: user.companyId, status: { notIn: CHAOS_EXCLUDED_STATUSES } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });

      if (!targetWaybill) {
        throw new NotFoundException('No open waybill located for your company to simulate against.');
      }

      const claimed = await tx.waybill.updateMany({
        where: { id: targetWaybill.id, companyId: user.companyId, status: targetWaybill.status },
        data: {
          status: WaybillStatus.FAILED_DELIVERY,
          totalAmount: 0
        }
      });
      if (claimed.count !== 1) {
        throw new ConflictException('The chosen waybill changed before the simulation ran. Nothing was changed.');
      }

      return targetWaybill.id;
    });

    await this.audit.record({
      action: 'ai.simulate_chaos',
      actorType: 'tenant',
      actorId: user.id,
      actorEmail: user.email,
      targetType: 'waybill',
      targetId: targetWaybillId,
      metadata: { companyId: user.companyId, role: user.role },
    });

    return { 
      status: 'CHAOS_INJECTED',
      targetWaybillId,
      timestamp: new Date().toISOString()
    };
  }
}
