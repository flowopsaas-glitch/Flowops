import { CronLockService } from '../common/cron-lock/cron-lock.service';
import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { createHash } from 'crypto';
import { Prisma } from '@prisma/client';
import { LogServiceDto } from './dto/log-service.dto';
import { Cron } from '@nestjs/schedule';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { GROQ_MODEL } from '../ai/groq-model';
import { PlatformPrismaService } from '../prisma/platform-prisma.service';

// ── Service type intervals (defaults for SA/African fleet operations) ──────
const SERVICE_INTERVALS: Record<string, { km: number; days: number }> = {
  'Oil Change':       { km: 10000, days: 90 },
  'Tyre Rotation':    { km: 15000, days: 180 },
  'Tyre Replacement': { km: 50000, days: 365 },
  'Brake Inspection': { km: 20000, days: 180 },
  'Brake Pads':       { km: 40000, days: 365 },
  'Annual Service':   { km: 30000, days: 365 },
  'Transmission':     { km: 60000, days: 730 },
  'Battery Check':    { km: 25000, days: 365 },
  'Coolant Flush':    { km: 40000, days: 730 },
  'Air Filter':       { km: 20000, days: 365 },
  'Wheel Alignment':  { km: 20000, days: 180 },
  'Suspension':       { km: 50000, days: 548 },
};

@Injectable()
export class FleetMaintenanceService {
  private readonly logger = new Logger('FLEET_MAINTENANCE_AI');

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly cronLock: CronLockService,
  private readonly platform: PlatformPrismaService,
  ) {}

  // ══════════════════════════════════════════════════════════════════════════
  // CRON: Daily maintenance sweep (06:30 daily)
  // ══════════════════════════════════════════════════════════════════════════

  @Cron('30 6 * * *')
  async dailyMaintenanceSweep() {
    const __cronResult = await this.cronLock.run('fleet-maint:sweep', 3600 * 1000, async () => {
      this.logger.log('🔧 Fleet Maintenance AI: Starting daily predictive sweep...');
      const companies = await this.platform.company.findMany({
        where: { isActive: true },
        select: { id: true },
      });
      for (const co of companies) {
        try {
          await this.runPredictiveAnalysis(co.id);
        } catch (e: any) {
          this.logger.warn(`Maintenance sweep failed for ${co.id}: ${e?.message}`);
        }
      }
      this.logger.log('✅ Fleet Maintenance AI: Daily sweep complete.');
    });
    return __cronResult ?? undefined;
  }

  // ══════════════════════════════════════════════════════════════════════════
  // CRUD — Service Records
  // ══════════════════════════════════════════════════════════════════════════

  private serviceRequestFingerprint(dto: LogServiceDto): string {
    const normalized = {
      driverId: dto.driverId,
      serviceType: String(dto.serviceType).trim(),
      kmAtService: dto.kmAtService ?? null,
      cost: dto.cost ?? null,
      currency: String(dto.currency ?? 'ZAR').trim().toUpperCase(),
      notes: dto.notes ?? null,
      servicedAt: dto.servicedAt ? new Date(dto.servicedAt).toISOString() : null,
      providerName: dto.providerName ?? null,
      invoiceRef: dto.invoiceRef ?? null,
      partsReplaced: dto.partsReplaced ?? null,
      warrantyExpiry: dto.warrantyExpiry ? new Date(dto.warrantyExpiry).toISOString() : null,
    };
    return createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
  }

  async logService(companyId: string, dto: LogServiceDto) {
    if (!dto || typeof dto.driverId !== 'string' || !dto.driverId.trim()) {
      throw new BadRequestException('A driver is required for a service record');
    }
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(dto.idempotencyKey ?? ''))) {
      throw new BadRequestException('A UUID v4 idempotencyKey is required for every service record');
    }
    if (typeof dto.serviceType !== 'string' || !dto.serviceType.trim() || dto.serviceType.length > 120) {
      throw new BadRequestException('A valid service type is required');
    }

    const fingerprint = this.serviceRequestFingerprint(dto);
    const uniqueWhere = { driverId_idempotencyKey: { driverId: dto.driverId, idempotencyKey: dto.idempotencyKey } };
    const returnExisting = (existing: any) => {
      if (!existing) return null;
      if (existing.requestFingerprint !== fingerprint) {
        throw new ConflictException('Idempotency key was already used for a different service record');
      }
      return existing;
    };

    try {
      // ONE `withTenant` transaction covers ownership verification, idempotency
      // replay, service write, monotonic odometer bump, and next-service
      // recalculation so `drivers` (`FORCE ROW LEVEL SECURITY`) sees
      // `app.company_id` throughout and retries cannot leave partial state.
      return await this.prisma.withTenant(companyId, async (tx) => {
        const driver = await tx.driver.findFirst({
          where: { id: dto.driverId, companyId },
        });
        if (!driver) throw new NotFoundException('Driver not found');

        const existing = returnExisting(await tx.vehicleService.findUnique({ where: uniqueWhere }));
        if (existing) return existing;

        const service = await tx.vehicleService.create({
          data: {
            driverId: dto.driverId,
            idempotencyKey: dto.idempotencyKey,
            requestFingerprint: fingerprint,
            serviceType: String(dto.serviceType).trim(),
            kmAtService: dto.kmAtService,
            cost: dto.cost,
            currency: String(dto.currency ?? 'ZAR').trim().toUpperCase(),
            notes: dto.notes,
            servicedAt: dto.servicedAt ? new Date(dto.servicedAt) : new Date(),
            providerName: dto.providerName,
            invoiceRef: dto.invoiceRef,
            partsReplaced: dto.partsReplaced,
            warrantyExpiry: dto.warrantyExpiry ? new Date(dto.warrantyExpiry) : undefined,
          },
        });

        if (dto.kmAtService !== undefined && dto.kmAtService > 0) {
          await tx.driver.updateMany({
            where: {
              id: dto.driverId,
              companyId,
              OR: [{ currentKm: null }, { currentKm: { lt: dto.kmAtService } }],
            },
            data: { currentKm: dto.kmAtService },
          });
        }

        // Prediction uses database-only history and writes. Keep it in this
        // transaction so the service row, odometer, and next-service fields
        // commit together; retries cannot leave partial maintenance state.
        await this.predictNextService(companyId, dto.driverId, dto.serviceType, service.id, tx);
        await this.updateDriverNextService(companyId, dto.driverId, tx);
        return tx.vehicleService.findUnique({ where: { id: service.id } });
      });
    } catch (error: any) {
      if (error?.code === 'P2002') {
        const existing = await this.prisma.withTenant(companyId, (tx) =>
          tx.vehicleService.findUnique({ where: uniqueWhere }),
        );
        const replay = returnExisting(existing);
        if (replay) return replay;
      }
      throw error;
    }
  }

  async getServiceHistory(companyId: string, driverId?: string) {
    return this.prisma.withTenant(companyId, async (tx) => {
      const where: any = {};
      if (driverId) {
        const driver = await tx.driver.findFirst({ where: { id: driverId, companyId } });
        if (!driver) throw new NotFoundException('Driver not found');
        where.driverId = driverId;
      } else {
        where.driver = { companyId };
      }

      return tx.vehicleService.findMany({
        where,
        include: { driver: { select: { id: true, name: true, vehicleType: true, vehicleReg: true, currentKm: true } } },
        orderBy: { servicedAt: 'desc' },
        take: 200,
      });
    });
  }

  async deleteService(companyId: string, serviceId: string) {
    // Joins `drivers` (`FORCE ROW LEVEL SECURITY`); keep ownership check,
    // deletion, and driver next-service recalculation atomic in `withTenant`.
    return this.prisma.withTenant(companyId, async (tx) => {
      const service = await tx.vehicleService.findFirst({
        where: { id: serviceId, driver: { companyId } },
      });
      if (!service) throw new NotFoundException('Service record not found');
      let deleted;
      try {
        deleted = await tx.vehicleService.delete({ where: { id: serviceId } });
      } catch (err: any) {
        if (err?.code === 'P2025') throw new NotFoundException('Service record not found');
        throw err;
      }
      await this.updateDriverNextService(companyId, service.driverId, tx);
      return deleted;
    });
  }

  // ══════════════════════════════════════════════════════════════════════════
  // FLEET HEALTH DASHBOARD
  // ══════════════════════════════════════════════════════════════════════════

  async getFleetHealth(companyId: string) {
    const now = new Date();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);

    const { drivers, costAgg } = await this.prisma.withTenant(companyId, async (tx) => {
      const drivers = await tx.driver.findMany({
        where: { companyId, isActive: true },
        select: {
          id: true, name: true, vehicleType: true, vehicleReg: true,
          currentKm: true, nextServiceKm: true, nextServiceDate: true, vehicleNotes: true,
          services: { orderBy: { servicedAt: 'desc' }, take: 3 },
        },
      });
      const costAgg = await tx.vehicleService.aggregate({
        where: { driver: { companyId }, servicedAt: { gte: monthStart } },
        _sum: { cost: true },
      });
      return { drivers, costAgg };
    });

    const vehicles = drivers.map((d) => {
      const kmOverdue =
        d.currentKm != null && d.nextServiceKm != null ? d.currentKm - d.nextServiceKm : null;
      const daysOverdue = d.nextServiceDate
        ? Math.floor((now.getTime() - new Date(d.nextServiceDate).getTime()) / 86_400_000)
        : null;

      let status: 'OK' | 'DUE_SOON' | 'OVERDUE' | 'CRITICAL' | 'UNKNOWN' = 'UNKNOWN';
      if (d.nextServiceKm == null && d.nextServiceDate == null) status = 'UNKNOWN';
      else if ((kmOverdue !== null && kmOverdue > 5000) || (daysOverdue !== null && daysOverdue > 30)) status = 'CRITICAL';
      else if ((kmOverdue !== null && kmOverdue >= 0) || (daysOverdue !== null && daysOverdue >= 0)) status = 'OVERDUE';
      else if ((kmOverdue !== null && kmOverdue > -2000) || (daysOverdue !== null && daysOverdue > -14)) status = 'DUE_SOON';
      else status = 'OK';

      return {
        driverId: d.id,
        driverName: d.name,
        vehicleType: d.vehicleType,
        vehicleReg: d.vehicleReg,
        currentKm: d.currentKm,
        nextServiceKm: d.nextServiceKm,
        nextServiceDate: d.nextServiceDate,
        kmOverdue,
        daysOverdue,
        status,
        lastService: d.services[0] || null,
        recentServices: d.services,
        vehicleNotes: d.vehicleNotes,
      };
    });

    const summary = {
      total: vehicles.length,
      ok: vehicles.filter((v) => v.status === 'OK').length,
      dueSoon: vehicles.filter((v) => v.status === 'DUE_SOON').length,
      overdue: vehicles.filter((v) => v.status === 'OVERDUE').length,
      critical: vehicles.filter((v) => v.status === 'CRITICAL').length,
      unknown: vehicles.filter((v) => v.status === 'UNKNOWN').length,
      totalMaintenanceCostThisMonth: costAgg._sum.cost || 0,
    };

    return { vehicles, summary, generatedAt: now.toISOString() };
  }

  // ══════════════════════════════════════════════════════════════════════════
  // AI PREDICTIVE MAINTENANCE
  // ══════════════════════════════════════════════════════════════════════════

  async runPredictiveAnalysis(companyId: string) {
    return this.prisma.withTenant(
      companyId,
      async (tx) => {
        const drivers = await tx.driver.findMany({
          where: { companyId, isActive: true },
          include: { services: { orderBy: { servicedAt: 'desc' }, take: 10 } },
        });

        const predictions: any[] = [];

        for (const driver of drivers) {
          const prediction = await this.predictForDriver(companyId, driver, tx);
          predictions.push(prediction);
        }

        return predictions;
      },
      // Larger fleets can emit dozens of per-service updates sequentially in one tx;
      // exceed Prisma's default 5s interactive-transaction cap cleanly.
      { timeout: 30_000 },
    );
  }

  private async predictForDriver(companyId: string, driver: any, tx: Prisma.TransactionClient) {
    return this.prisma.scoped(companyId, tx, async (db) => {
      const services = driver.services || [];
      const currentKm = driver.currentKm || 0;
      const now = new Date();

      // Group services by type to find patterns
      const serviceGroups: Record<string, any[]> = {};
      for (const s of services) {
        if (!serviceGroups[s.serviceType]) serviceGroups[s.serviceType] = [];
        serviceGroups[s.serviceType].push(s);
      }

      const predictions: any[] = [];

      for (const [type, records] of Object.entries(serviceGroups)) {
        if (records.length < 1) continue;

        // Calculate average interval between services
        let avgKmInterval: number | null = null;
        let avgDayInterval: number | null = null;

        if (records.length >= 2) {
          const kmIntervals: number[] = [];
          const dayIntervals: number[] = [];
          for (let i = 0; i < records.length - 1; i++) {
            if (records[i].kmAtService != null && records[i + 1].kmAtService != null) {
              const deltaKm = records[i].kmAtService - records[i + 1].kmAtService;
              if (deltaKm > 0) kmIntervals.push(deltaKm);
            }
            const days = (new Date(records[i].servicedAt).getTime() - new Date(records[i + 1].servicedAt).getTime()) / 86_400_000;
            if (days > 0) dayIntervals.push(days);
          }
          if (kmIntervals.length > 0) avgKmInterval = Math.round(kmIntervals.reduce((a, b) => a + b, 0) / kmIntervals.length);
          if (dayIntervals.length > 0) avgDayInterval = Math.round(dayIntervals.reduce((a, b) => a + b, 0) / dayIntervals.length);
        }

        // Fall back to standard intervals if not enough data
        const stdInterval = SERVICE_INTERVALS[type] || { km: 15000, days: 180 };
        const kmInterval = avgKmInterval || stdInterval.km;
        const dayInterval = avgDayInterval || stdInterval.days;

        const lastService = records[0];
        const lastKm = lastService.kmAtService || 0;
        const lastDate = new Date(lastService.servicedAt);

        // Predict next due
        const nextDueKm = lastKm + kmInterval;
        const nextDueDate = new Date(lastDate.getTime() + dayInterval * 86_400_000);

        // Calculate urgency
        const kmRemaining = nextDueKm - currentKm;
        const daysRemaining = Math.floor((nextDueDate.getTime() - now.getTime()) / 86_400_000);

        let riskLevel = 'LOW';
        let confidence = 0.7;

        if (kmRemaining < 0 || daysRemaining < 0) { riskLevel = 'CRITICAL'; confidence = 0.95; }
        else if (kmRemaining < 2000 || daysRemaining < 14) { riskLevel = 'HIGH'; confidence = 0.85; }
        else if (kmRemaining < 5000 || daysRemaining < 30) { riskLevel = 'MEDIUM'; confidence = 0.75; }

        // Higher confidence with more data points
        if (records.length >= 3) confidence = Math.min(confidence + 0.1, 0.98);
        if (records.length >= 5) confidence = Math.min(confidence + 0.05, 0.99);

        predictions.push({
          driverId: driver.id,
          driverName: driver.name,
          vehicleReg: driver.vehicleReg,
          serviceType: type,
          lastServiceDate: lastDate,
          lastServiceKm: lastKm,
          predictedNextKm: nextDueKm,
          predictedNextDate: nextDueDate,
          kmRemaining,
          daysRemaining,
          riskLevel,
          confidence,
          basedOnRecords: records.length,
          avgKmInterval: kmInterval,
          avgDayInterval: dayInterval,
        });

        // Update the service record with AI prediction
        await db.vehicleService.update({
          where: { id: lastService.id },
          data: {
            aiPredictedNextKm: nextDueKm,
            aiPredictedNextDate: nextDueDate,
            aiConfidence: confidence,
            aiRiskLevel: riskLevel,
          },
        });
      }

      // Update driver's overall next service (earliest due)
      if (predictions.length > 0) {
        const earliest = predictions.sort((a, b) => a.daysRemaining - b.daysRemaining)[0];
        await db.driver.update({
          where: { id: driver.id },
          data: {
            nextServiceKm: earliest.predictedNextKm,
            nextServiceDate: earliest.predictedNextDate,
          },
        });
      }

      return { driverId: driver.id, driverName: driver.name, predictions };
    });
  }

  /** AI-powered single service prediction after logging a new service */
  private async predictNextService(
    companyId: string,
    driverId: string,
    serviceType: string,
    serviceId: string,
    tx: Prisma.TransactionClient,
  ) {
    return this.prisma.scoped(companyId, tx, async (db) => {
      const history = await db.vehicleService.findMany({
        where: { driverId, serviceType },
        orderBy: [{ servicedAt: 'desc' }, { createdAt: 'desc' }],
        take: 10,
      });

      if (history.length < 1) return;

      const stdInterval = SERVICE_INTERVALS[serviceType] || { km: 15000, days: 180 };
      let avgKmInterval = stdInterval.km;
      let avgDayInterval = stdInterval.days;

      if (history.length >= 2) {
        const kmIntervals: number[] = [];
        const dayIntervals: number[] = [];
        for (let i = 0; i < history.length - 1; i++) {
          if (history[i].kmAtService != null && history[i + 1].kmAtService != null) {
            const deltaKm = history[i].kmAtService! - history[i + 1].kmAtService!;
            if (deltaKm > 0) kmIntervals.push(deltaKm);
          }
          const days = (new Date(history[i].servicedAt).getTime() - new Date(history[i + 1].servicedAt).getTime()) / 86_400_000;
          if (days > 0) dayIntervals.push(days);
        }
        if (kmIntervals.length > 0) avgKmInterval = Math.round(kmIntervals.reduce((a, b) => a + b, 0) / kmIntervals.length);
        if (dayIntervals.length > 0) avgDayInterval = Math.round(dayIntervals.reduce((a, b) => a + b, 0) / dayIntervals.length);
      }

      const latest = history[0];
      const nextKm = (latest.kmAtService || 0) + avgKmInterval;
      const nextDate = new Date(new Date(latest.servicedAt).getTime() + avgDayInterval * 86_400_000);
      const confidence = Math.min(0.6 + history.length * 0.05, 0.98);

      await db.vehicleService.update({
        where: { id: serviceId },
        data: {
          aiPredictedNextKm: nextKm,
          aiPredictedNextDate: nextDate,
          aiConfidence: confidence,
          aiRiskLevel: 'LOW',
          aiNotes: `Next ${serviceType} predicted at ${nextKm} km or ${nextDate.toLocaleDateString('en-ZA')} (based on ${history.length} records, avg interval: ${avgKmInterval} km / ${avgDayInterval} days)`,
        },
      });
    });
  }

  /** Update driver's nextServiceKm/nextServiceDate from latest predictions */
  private async updateDriverNextService(
    companyId: string,
    driverId: string,
    tx: Prisma.TransactionClient,
  ) {
    return this.prisma.scoped(companyId, tx, async (db) => {
      const latestPredictions = await db.vehicleService.findMany({
        where: { driverId, aiPredictedNextDate: { not: null } },
        orderBy: { aiPredictedNextDate: 'asc' },
        take: 1,
      });

      if (latestPredictions.length > 0) {
        const p = latestPredictions[0];
        await db.driver.update({
          where: { id: driverId },
          data: {
            nextServiceKm: p.aiPredictedNextKm,
            nextServiceDate: p.aiPredictedNextDate,
          },
        });
      } else {
        await db.driver.update({
          where: { id: driverId },
          data: {
            nextServiceKm: null,
            nextServiceDate: null,
          },
        });
      }
    });
  }

  // ══════════════════════════════════════════════════════════════════════════
  // AI GROQ-POWERED DEEP ANALYSIS
  // ══════════════════════════════════════════════════════════════════════════

  async getAiMaintenanceAdvice(companyId: string, driverId: string) {
    // Release the tenant transaction before calling Groq over HTTP so remote
    // LLM latency or failures never pin a pooled Postgres connection.
    const driver = await this.prisma.withTenant(companyId, (tx) =>
      tx.driver.findFirst({
        where: { id: driverId, companyId },
        include: { services: { orderBy: { servicedAt: 'desc' }, take: 20 } },
      }),
    );
    if (!driver) throw new NotFoundException('Driver not found');

    const apiKey = this.config.get<string>('GROQ_API_KEY');
    if (!apiKey) {
      return this.generateLocalAdvice(driver);
    }

    try {
      const history = driver.services.map((s) =>
        `${s.serviceType} at ${s.kmAtService ?? '?'}km on ${new Date(s.servicedAt).toLocaleDateString('en-ZA')}${s.cost ? ` (${s.currency || 'ZAR'} ${s.cost})` : ''}${s.notes ? ` — ${s.notes}` : ''}`
      ).join('\n');

      const prompt = `You are a fleet maintenance AI supervisor for a Pan-African logistics company. Analyze this vehicle's service history and provide:
1. Overall vehicle health assessment (1-10 score)
2. Top 3 most urgent maintenance items needed NOW
3. Cost forecast for next 3 months
4. Risk of breakdown (LOW/MEDIUM/HIGH/CRITICAL) with reasoning
5. Specific advice for African road conditions (heat, dust, potholes, long distances)

Vehicle: ${driver.vehicleType || 'Unknown'} (${driver.vehicleReg || 'No reg'})
Current odometer: ${driver.currentKm || 'Unknown'} km
Driver: ${driver.name}

Service history (most recent first):
${history || 'No service records found — this itself is a risk.'}

Respond in JSON format: { healthScore, urgentItems: [{item, priority, estimatedCost}], costForecast3Months, breakdownRisk, breakdownReasoning, africanConditionsAdvice, overallRecommendation }`;

      const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model: GROQ_MODEL,
          messages: [{ role: 'user', content: prompt }],
          temperature: 0.3,
          max_tokens: 1000,
          response_format: { type: 'json_object' },
        }),
      });

      if (!res.ok) {
        this.logger.warn(`Groq API error: ${res.status}`);
        return this.generateLocalAdvice(driver);
      }

      const data: any = await res.json();
      const content = data?.choices?.[0]?.message?.content;
      if (!content) return this.generateLocalAdvice(driver);

      const parsed = JSON.parse(content);
      return { ...parsed, source: 'ai', model: GROQ_MODEL, driverId, vehicleReg: driver.vehicleReg };
    } catch (e: any) {
      this.logger.warn(`AI advice failed: ${e?.message}`);
      return this.generateLocalAdvice(driver);
    }
  }

  /** Fallback local advice when Groq is unavailable */
  private generateLocalAdvice(driver: any) {
    const services = driver.services || [];
    const currentKm = driver.currentKm || 0;
    const now = new Date();

    const urgentItems: any[] = [];

    for (const type of Object.keys(SERVICE_INTERVALS)) {
      const records = services.filter((s: any) => s.serviceType === type);
      const interval = SERVICE_INTERVALS[type];

      if (records.length === 0) {
        if (currentKm > interval.km) {
          urgentItems.push({ item: type, priority: 'HIGH', estimatedCost: this.estimateCost(type), reason: `Never recorded — vehicle at ${currentKm} km` });
        }
        continue;
      }

      const last = records[0];
      const kmSince = currentKm - (last.kmAtService || 0);
      const daysSince = Math.floor((now.getTime() - new Date(last.servicedAt).getTime()) / 86_400_000);

      if (kmSince > interval.km || daysSince > interval.days) {
        urgentItems.push({
          item: type,
          priority: kmSince > interval.km * 1.5 || daysSince > interval.days * 1.5 ? 'CRITICAL' : 'HIGH',
          estimatedCost: this.estimateCost(type),
          reason: `Overdue by ${kmSince - interval.km} km / ${daysSince - interval.days} days`,
        });
      }
    }

    const healthScore = Math.max(1, 10 - urgentItems.length * 2);
    const breakdownRisk = urgentItems.filter((i) => i.priority === 'CRITICAL').length > 0 ? 'CRITICAL'
      : urgentItems.filter((i) => i.priority === 'HIGH').length > 1 ? 'HIGH'
      : urgentItems.length > 0 ? 'MEDIUM' : 'LOW';

    return {
      healthScore,
      urgentItems: urgentItems.slice(0, 5),
      costForecast3Months: urgentItems.reduce((s, i) => s + (i.estimatedCost || 0), 0),
      breakdownRisk,
      breakdownReasoning: urgentItems.length === 0
        ? 'Vehicle maintenance is up to date'
        : `${urgentItems.length} overdue service items detected`,
      africanConditionsAdvice: 'Increase oil change frequency in dusty conditions. Check air filters monthly. Inspect suspension after long-distance cross-border trips.',
      overallRecommendation: urgentItems.length === 0
        ? 'Vehicle is well maintained. Continue regular service schedule.'
        : `Schedule maintenance immediately for: ${urgentItems.map((i) => i.item).join(', ')}`,
      source: 'local',
      driverId: driver.id,
      vehicleReg: driver.vehicleReg,
    };
  }

  private estimateCost(serviceType: string): number {
    const costs: Record<string, number> = {
      'Oil Change': 850, 'Tyre Rotation': 400, 'Tyre Replacement': 4500,
      'Brake Inspection': 350, 'Brake Pads': 1800, 'Annual Service': 3500,
      'Transmission': 8000, 'Battery Check': 200, 'Coolant Flush': 600,
      'Air Filter': 350, 'Wheel Alignment': 550, 'Suspension': 5500,
    };
    return costs[serviceType] || 1000;
  }

  // ══════════════════════════════════════════════════════════════════════════
  // ODOMETER UPDATE
  // ══════════════════════════════════════════════════════════════════════════

  async updateOdometer(companyId: string, driverId: string, km: number) {
    if (typeof km !== 'number' || !Number.isInteger(km) || km < 0 || km > 2_000_000) {
      throw new BadRequestException('Odometer reading km must be an integer between 0 and 2000000');
    }

    // Both the ownership read and the update run inside ONE `withTenant`
    // transaction (`drivers` carries FORCE ROW LEVEL SECURITY).
    return this.prisma.withTenant(companyId, async (tx) => {
      const driver = await tx.driver.findFirst({ where: { id: driverId, companyId } });
      if (!driver) throw new NotFoundException('Driver not found');

      return tx.driver.update({
        where: { id: driverId },
        data: { currentKm: km },
        select: { id: true, name: true, currentKm: true, nextServiceKm: true, nextServiceDate: true },
      });
    });
  }

  // ══════════════════════════════════════════════════════════════════════════
  // COST ANALYTICS
  // ══════════════════════════════════════════════════════════════════════════

  async getCostAnalytics(companyId: string) {
    const now = new Date();
    const thisMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    const lastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const last6 = new Date(now.getFullYear(), now.getMonth() - 6, 1);

    // One `withTenant` context keeps the five aggregations on a single pooled
    // connection (`vehicle_services` joins `drivers` which enforces FORCE RLS).
    const [thisMonthCost, lastMonthCost, last6Cost, byType, byDriver] = await this.prisma.withTenant(
      companyId,
      (tx) =>
        Promise.all([
          tx.vehicleService.aggregate({
            where: { driver: { companyId }, servicedAt: { gte: thisMonth } },
            _sum: { cost: true }, _count: { _all: true },
          }),
          tx.vehicleService.aggregate({
            where: { driver: { companyId }, servicedAt: { gte: lastMonth, lt: thisMonth } },
            _sum: { cost: true }, _count: { _all: true },
          }),
          tx.vehicleService.aggregate({
            where: { driver: { companyId }, servicedAt: { gte: last6 } },
            _sum: { cost: true }, _count: { _all: true },
          }),
          tx.vehicleService.groupBy({
            by: ['serviceType'],
            where: { driver: { companyId }, servicedAt: { gte: last6 } },
            _sum: { cost: true }, _count: { _all: true },
            orderBy: { _sum: { cost: 'desc' } },
          }),
          tx.vehicleService.groupBy({
            by: ['driverId'],
            where: { driver: { companyId }, servicedAt: { gte: last6 } },
            _sum: { cost: true }, _count: { _all: true },
            orderBy: { _sum: { cost: 'desc' } },
            take: 10,
          }),
        ]),
    );

    return {
      thisMonth: { cost: thisMonthCost._sum.cost || 0, services: thisMonthCost._count._all },
      lastMonth: { cost: lastMonthCost._sum.cost || 0, services: lastMonthCost._count._all },
      last6Months: { cost: last6Cost._sum.cost || 0, services: last6Cost._count._all },
      byServiceType: byType.map((t) => ({ type: t.serviceType, cost: t._sum.cost || 0, count: t._count._all })),
      topSpenders: byDriver.map((d) => ({ driverId: d.driverId, cost: d._sum.cost || 0, count: d._count._all })),
    };
  }
}
