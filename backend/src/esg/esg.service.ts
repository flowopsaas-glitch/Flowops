import { CronLockService } from '../common/cron-lock/cron-lock.service';
import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { PlatformPrismaService } from '../prisma/platform-prisma.service';

// SA vehicle emission factors (kg CO2 per km) — source: DEA National GHG Inventory
const EMISSION_FACTORS: Record<string, number> = {
  van: 0.21,        // light delivery van (diesel)
  truck: 0.29,      // medium truck
  motorbike: 0.08,  // motorcycle/scooter
  car: 0.17,        // sedan/hatchback
  electric: 0.0,    // BEV — zero tailpipe
};

@Injectable()
export class EsgService {
  private readonly logger = new Logger(EsgService.name);

  constructor(private prisma: PrismaService,
    private readonly cronLock: CronLockService,
  private readonly platform: PlatformPrismaService,
  ) {}

  /** Daily cron: recompute current month's carbon report for all active companies. */
  @Cron('0 6 * * *') // 06:00 daily
  async scheduledCompute() {
    const __cronResult = await this.cronLock.run('esg:compute', 3600 * 1000, async () => {
      try { await this.computeAll(); }
      catch (err) { this.logger.warn(`ESG compute failed: ${err}`); }
    });
    return __cronResult ?? undefined;
  }

  async computeAll() {
    const companies = await this.platform.company.findMany({
      where: { isActive: true },
      select: { id: true },
    });

    // Batch process companies (5 at a time) instead of sequential
    for (let i = 0; i < companies.length; i += 5) {
      const batch = companies.slice(i, i + 5);
      await Promise.allSettled(batch.map(c => this.computeForCompany(c.id)));
    }
  }

  async computeForCompany(companyId: string, period?: string, tx?: Prisma.TransactionClient) {
    const targetPeriod = period?.trim() ? period.trim() : this.currentPeriod();
    const { start, end } = this.periodRange(targetPeriod);

    // ONE tenant context (or the caller's `tx` when invoked from `getReport`):
    // `waybills`, `drivers` and `carbon_reports` all carry FORCE ROW LEVEL
    // SECURITY, so reading deliveries + fleet composition + previous period and
    // upserting the computed report on bare `this.prisma` would fail/return 0
    // once Phase 2 sets `rls_strict` on. Sharing `tx` with `getReport` also
    // prevents nested `withTenant` transactions.
    return this.prisma.scoped(companyId, tx, async (db) => {
      // Count deliveries this period
      const totalDeliveries = await db.waybill.count({
        where: { companyId, status: 'DELIVERED', updatedAt: { gte: start, lt: end } },
      });

      // Use groupBy for fleet composition (DB-level aggregation, no unbounded fetch)
      const fleetGroups = await db.driver.groupBy({
        by: ['vehicleType'],
        where: { companyId, isActive: true },
        _count: { _all: true },
      });

      const fleet = { petrol: 0, diesel: 0, electric: 0, motorbike: 0 };
      // Trucks are diesel too, so they are still reported under `dieselVehicles`
      // — but they must not be charged the van's emission factor. They were:
      // EMISSION_FACTORS.truck (0.29) was declared and never read, so a truck
      // fleet was billed at the van rate (0.21) and every carbon figure it
      // produced was ~28% light. Under-reporting is the direction that matters
      // in an emissions report.
      let truckVehicles = 0;
      let totalVehicles = 0;
      for (const entry of fleetGroups) {
        const vt = (entry.vehicleType || '').toLowerCase();
        const count = entry._count._all;
        totalVehicles += count;
        if (vt.includes('electric') || vt.includes('ev')) fleet.electric += count;
        else if (vt.includes('motorbike') || vt.includes('scooter') || vt.includes('bike')) fleet.motorbike += count;
        else if (vt.includes('truck')) { fleet.diesel += count; truckVehicles += count; }
        else if (vt.includes('van')) fleet.diesel += count;
        else fleet.petrol += count;
      }
      // Whether any fleet existed, captured BEFORE the divide-by-zero guard.
      // `weightedFactor || 0.18` could not tell an absent fleet from an
      // all-electric one: both compute to 0, but only the first should fall back.
      // EMISSION_FACTORS.electric is declared as zero tailpipe, so an EV fleet
      // reporting 0.18 kg/km contradicts the factor table it is computed from.
      const hasFleetData = totalVehicles > 0;
      if (totalVehicles === 0) totalVehicles = 1;

      // Estimate total km from route data (avg 15km per delivery in SA metro areas)
      const avgKmPerDelivery = 15; // conservative SA metro estimate
      const totalKmDriven = totalDeliveries * avgKmPerDelivery;

      // Weighted emission factor based on fleet mix
      const vanVehicles = fleet.diesel - truckVehicles;
      const weightedFactor =
        (vanVehicles * EMISSION_FACTORS.van +
         truckVehicles * EMISSION_FACTORS.truck +
         fleet.petrol * EMISSION_FACTORS.car +
         fleet.motorbike * EMISSION_FACTORS.motorbike +
         fleet.electric * EMISSION_FACTORS.electric) / totalVehicles;

      const co2PerKm = hasFleetData ? weightedFactor : 0.18;
      const totalCo2Kg = Math.round(totalKmDriven * co2PerKm * 100) / 100;
      const co2PerDelivery = totalDeliveries > 0 ? Math.round((totalCo2Kg / totalDeliveries) * 100) / 100 : 0;

      // Previous period for comparison
      const prevPeriod = this.prevPeriod(targetPeriod);
      const prev = await db.carbonReport.findUnique({
        where: { companyId_period: { companyId, period: prevPeriod } },
      });
      const changePercent = prev && prev.totalCo2Kg > 0
        ? Math.round(((totalCo2Kg - prev.totalCo2Kg) / prev.totalCo2Kg) * 100)
        : null;

      const data = {
        totalKmDriven,
        totalDeliveries,
        avgKmPerDelivery,
        totalCo2Kg,
        co2PerDelivery,
        co2PerKm,
        petrolVehicles: fleet.petrol,
        dieselVehicles: fleet.diesel,
        electricVehicles: fleet.electric,
        motorbikeCount: fleet.motorbike,
        offsetKg: 0,
        netEmissionsKg: totalCo2Kg,
        prevPeriodCo2Kg: prev?.totalCo2Kg ?? null,
        changePercent,
      };

      return db.carbonReport.upsert({
        where: { companyId_period: { companyId, period: targetPeriod } },
        create: { companyId, period: targetPeriod, ...data },
        update: data,
      });
    });
  }

  async getReport(companyId: string, period?: string) {
    const targetPeriod = period?.trim() ? period.trim() : this.currentPeriod();
    this.parsePeriod(targetPeriod);
    // ONE tenant context for the lookup and any on-demand compute/upsert.
    return this.prisma.withTenant(companyId, async (tx) => {
      const report = await tx.carbonReport.findUnique({
        where: { companyId_period: { companyId, period: targetPeriod } },
      });
      if (report) return report;
      return this.computeForCompany(companyId, targetPeriod, tx);
    });
  }

  async getTrends(companyId: string) {
    const periods = this.lastNPeriods(6);
    const reports = await this.prisma.withTenant(companyId, (tx) =>
      tx.carbonReport.findMany({
        where: { companyId, period: { in: periods } },
        orderBy: { period: 'asc' },
      }),
    );
    return periods.map(p => reports.find(r => r.period === p) || { period: p, totalCo2Kg: 0, totalDeliveries: 0, co2PerDelivery: 0 });
  }

  // Helpers
  private parsePeriod(period: string) {
    if (typeof period !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) {
      throw new BadRequestException('period must be formatted as YYYY-MM');
    }
    const [y, m] = period.split('-').map(Number);
    return { y, m };
  }
  private currentPeriod() { const n = new Date(); return `${n.getFullYear()}-${String(n.getMonth()+1).padStart(2,'0')}`; }
  private prevPeriod(period: string) { const { y, m } = this.parsePeriod(period); const d = new Date(y, m-2, 1); return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}`; }
  private lastNPeriods(n: number) { const ps: string[] = []; const now = new Date(); for (let i=n-1;i>=0;i--) { const d = new Date(now.getFullYear(), now.getMonth()-i, 1); ps.push(`${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}`); } return ps; }
  private periodRange(period: string) { const { y, m } = this.parsePeriod(period); return { start: new Date(y,m-1,1), end: new Date(y,m,1) }; }
}
