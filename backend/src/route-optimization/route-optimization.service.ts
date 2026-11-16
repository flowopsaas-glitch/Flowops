import { Injectable, NotFoundException, BadRequestException, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { CreateRouteOptimizationDto } from './dto/route-optimization.dto';
import { GROQ_MODEL } from '../ai/groq-model';

@Injectable()
export class RouteOptimizationService {
  private readonly logger = new Logger(RouteOptimizationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  async create(companyId: string, dto: CreateRouteOptimizationDto) {
    if (!dto.deliveryIds.length) {
      throw new BadRequestException('At least one delivery is required');
    }
    if (!dto.vehicleIds.length) {
      throw new BadRequestException('At least one vehicle/driver is required');
    }

    const optimization = await this.prisma.withTenant(companyId, (tx) =>
      tx.routeOptimization.create({
        data: {
          companyId,
          name: dto.name || `Route Plan ${new Date().toLocaleDateString()}`,
          status: 'PENDING',
          deliveryIds: dto.deliveryIds,
          vehicleIds: dto.vehicleIds,
          depot: dto.depot ? dto.depot as any : undefined,
        },
      }),
    );

    // Trigger async optimization
    this.runOptimization(optimization.id, companyId).catch((err) =>
      this.logger.error(`Optimization failed: ${err.message}`, err.stack),
    );

    return optimization;
  }

  async findAll(companyId: string) {
    return this.prisma.withTenant(companyId, (tx) =>
      tx.routeOptimization.findMany({
        where: { companyId },
        orderBy: { createdAt: 'desc' },
        include: { allocations: true },
      }),
    );
  }

  async findOne(id: string, companyId: string) {
    const opt = await this.prisma.withTenant(companyId, (tx) =>
      tx.routeOptimization.findFirst({
        where: { id, companyId },
        include: { allocations: { orderBy: { sequence: 'asc' } } },
      }),
    );
    if (!opt) throw new NotFoundException('Route optimization not found');
    return opt;
  }

  async getInsights(id: string, companyId: string) {
    const opt = await this.findOne(id, companyId);
    return {
      id: opt.id,
      status: opt.status,
      aiInsights: opt.aiInsights,
      savingsPercent: opt.savingsPercent,
      totalDistance: opt.totalDistance,
      totalDuration: opt.totalDuration,
      modelUsed: opt.modelUsed,
    };
  }

  private async runOptimization(optimizationId: string, companyId: string) {
    // Was findUnique({ id }) — which resolves an optimisation belonging to ANY
    // tenant. Scoping the read to companyId also feeds the guarded-by-read rule
    // for the updates that follow, and lets RLS back it up.
    // The ownership read and the status write share one transaction, so the
    // row cannot change tenant between proving it is ours and marking it
    // OPTIMIZING.
    const opt = await this.prisma.withTenant(companyId, async (tx) => {
      const found = await tx.routeOptimization.findFirst({
        where: { id: optimizationId, companyId },
      });
      if (!found) return null;
      return tx.routeOptimization.update({
        where: { id: optimizationId },
        data: { status: 'OPTIMIZING' },
      });
    });
    if (!opt) return;

    try {
      // Fetch delivery locations
      // Both inputs in ONE context, and that context closes before the AI call
      // below. The two reads are the dataset the route is computed from, so
      // they must be one instant; and the Groq request that follows is an
      // outbound HTTPS call whose latency — and whose retries — must not be
      // charged to a pooled connection.
      const [waybills, drivers] = await this.prisma.withTenant(companyId, (tx) =>
        Promise.all([
          tx.waybill.findMany({
            where: { id: { in: opt.deliveryIds }, companyId },
            select: { id: true, recipientAddress: true, recipientLat: true, recipientLng: true },
          }),
          tx.driver.findMany({
            where: { id: { in: opt.vehicleIds }, companyId },
            select: { id: true, name: true, vehicleType: true },
          }),
        ]),
      );

      // Use Groq AI for intelligent route optimization
      const groqApiKey = this.config.get<string>('GROQ_API_KEY');
      let optimizedRoutes: any[] = [];
      let aiInsights: any = null;
      // Honest label: the fallback is a depot-distance sort heuristic, not a
      // true nearest-neighbour + 2-opt solver (neither is implemented here).
      let modelUsed = 'depot-distance-heuristic';

      if (groqApiKey) {
        const aiResult = await this.callGroqOptimization(waybills, drivers, opt.depot, groqApiKey);
        optimizedRoutes = aiResult.routes;
        aiInsights = aiResult.insights;
        modelUsed = GROQ_MODEL;
      } else {
        // Fallback: nearest-neighbour heuristic
        optimizedRoutes = this.nearestNeighbourOptimize(waybills, drivers, opt.depot as any);
      }

      // The model's output is a suggestion, not an instruction. It gets the
      // ordering; it does not get to decide which waybills exist.
      //
      // The waybills above were fetched scoped to this company, and then never
      // consulted again — `waybillId: stop.waybillId` wrote whatever the model
      // returned. A model can invent an id, and an id it invents may belong to
      // another tenant, which would have produced an allocation stamped with
      // this company pointing at somebody else's parcel. It could also repeat a
      // stop, giving one waybill two allocations on the same run.
      //
      // So: keep only ids that are in this company's set, and only once each.
      const routes = Array.isArray(optimizedRoutes) ? optimizedRoutes : [];
      const allowedWaybills = new Set(waybills.map((w) => w.id));
      const claimed = new Set<string>();

      // Calculate total metrics
      const totalDistance = routes.reduce((sum, r) => sum + (r.totalDistance || 0), 0);
      const totalDuration = routes.reduce((sum, r) => sum + (r.totalTime || 0), 0);

      // Create allocations
      const allocations = [];
      for (const route of routes) {
        if (!route || typeof route !== 'object') continue;
        for (const stop of (route.stops ?? [])) {
          if (!stop || typeof stop !== 'object') continue;
          const waybillId = stop.waybillId;
          if (typeof waybillId !== 'string' || !allowedWaybills.has(waybillId)) continue;
          if (claimed.has(waybillId)) continue;
          claimed.add(waybillId);

          allocations.push({
            companyId,
            optimizationId,
            waybillId,
            driverId: route.driverId || null,
            vehicleId: route.vehicleId || null,
            sequence: claimed.size,
            distance: typeof stop.distance === 'number' ? stop.distance : null,
            status: 'PENDING',
          });
        }
      }

      // withTenant, NOT $transaction.
      //
      // The array form kept these writes atomic but set no app.company_id, and
      // every row here carries one. Under Phase 1 that is invisible — the
      // policy steps aside when no tenant is set. Under Phase 2 it would not
      // be: the status update matches no row, and the allocation inserts are
      // refused by WITH CHECK. The whole completion would fail, or worse,
      // partially fail, for a reason with nothing to do with routing.
      //
      // The writes are now sequential rather than issued as a batch, which is
      // one round trip per allocation instead of one for the batch — the
      // atomicity is unchanged and the tenant is established, which is the
      // part that matters.
      await this.prisma.withTenant(companyId, async (tx) => {
        await tx.routeOptimization.update({
          where: { id: optimizationId },
          data: {
            status: 'COMPLETED',
            optimizedRoutes: optimizedRoutes as any,
            totalDistance,
            totalDuration,
            savingsPercent: this.calculateSavings(waybills, totalDistance, opt.depot as any),
            modelUsed,
            aiInsights: aiInsights as any,
          },
        });
        for (const a of allocations) {
          await tx.deliveryAllocation.create({ data: a });
        }
      });
    } catch (error) {
      this.logger.error(`Optimization ${optimizationId} failed`, error);
      await this.prisma.withTenant(companyId, (tx) =>
        tx.routeOptimization.update({
          where: { id: optimizationId },
          data: { status: 'FAILED', aiInsights: { error: error.message } as any },
        }),
      );
    }
  }

  private async callGroqOptimization(
    waybills: any[],
    drivers: any[],
    depot: any,
    apiKey: string,
  ) {
    const prompt = `You are a logistics route optimization AI. Given the following deliveries and vehicles, create optimal routes that minimize total distance and time.

Depot: ${JSON.stringify(depot || { lat: -26.2041, lng: 28.0473, address: 'Johannesburg' })}

Deliveries (${waybills.length}):
${waybills.map((w) => `- ${w.id}: ${w.recipientAddress || 'Unknown'} (${w.recipientLat}, ${w.recipientLng})`).join('\n')}

Vehicles/Drivers (${drivers.length}):
${drivers.map((d) => `- ${d.id}: ${d.name} (${d.vehicleType || 'standard'})`).join('\n')}

Return a JSON response with:
1. "routes": array of { driverId, vehicleId, stops: [{waybillId, lat, lng, distance, eta}], totalDistance (km), totalTime (min) }
2. "insights": { summary, recommendations: string[], estimatedFuelSaving, co2Reduction }`;

    try {
      const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: GROQ_MODEL,
          messages: [{ role: 'user', content: prompt }],
          temperature: 0.1,
          response_format: { type: 'json_object' },
        }),
      });

      if (!response.ok) {
        throw new Error(`Groq API error: ${response.status}`);
      }

      const data = await response.json();
      const content = JSON.parse(data.choices[0].message.content);
      const routes = Array.isArray(content?.routes) ? content.routes : [];
      const insights =
        content?.insights && typeof content.insights === 'object' && !Array.isArray(content.insights)
          ? content.insights
          : null;
      return { routes, insights };
    } catch (error) {
      this.logger.warn(`Groq optimization failed, using fallback: ${error.message}`);
      return {
        routes: this.nearestNeighbourOptimize(waybills, drivers, depot),
        insights: { summary: 'Fallback algorithm used (Groq unavailable)', recommendations: [] },
      };
    }
  }

  private nearestNeighbourOptimize(waybills: any[], drivers: any[], depot: any) {
    const depotLat = depot?.lat || -26.2041;
    const depotLng = depot?.lng || 28.0473;
    const perVehicle = Math.ceil(waybills.length / Math.max(drivers.length, 1));
    const routes = [];

    for (let d = 0; d < drivers.length; d++) {
      const assigned = waybills.slice(d * perVehicle, (d + 1) * perVehicle);
      if (!assigned.length) continue;

      // Sort by distance from depot (simple nearest-neighbour)
      const sorted = assigned.sort((a, b) => {
        const distA = this.haversine(depotLat, depotLng, a.recipientLat || depotLat, a.recipientLng || depotLng);
        const distB = this.haversine(depotLat, depotLng, b.recipientLat || depotLat, b.recipientLng || depotLng);
        return distA - distB;
      });

      let totalDistance = 0;
      let prevLat = depotLat;
      let prevLng = depotLng;
      const stops = sorted.map((w) => {
        const dist = this.haversine(prevLat, prevLng, w.recipientLat || depotLat, w.recipientLng || depotLng);
        totalDistance += dist;
        prevLat = w.recipientLat || depotLat;
        prevLng = w.recipientLng || depotLng;
        return { waybillId: w.id, lat: prevLat, lng: prevLng, distance: Math.round(dist * 10) / 10 };
      });

      routes.push({
        driverId: drivers[d].id,
        vehicleId: drivers[d].id,
        stops,
        totalDistance: Math.round(totalDistance * 10) / 10,
        totalTime: Math.round(totalDistance * 2.5), // ~24km/h avg urban speed
      });
    }

    return routes;
  }

  private haversine(lat1: number, lon1: number, lat2: number, lon2: number): number {
    const R = 6371;
    const dLat = this.deg2rad(lat2 - lat1);
    const dLon = this.deg2rad(lon2 - lon1);
    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(this.deg2rad(lat1)) * Math.cos(this.deg2rad(lat2)) *
      Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  private deg2rad(deg: number): number {
    return deg * (Math.PI / 180);
  }

  /**
   * Savings % vs a real "unoptimised" baseline: dispatching each parcel as its
   * own out-and-back trip from the depot (2 × the great-circle distance
   * depot→stop). This is a genuine, computed baseline from the actual stop
   * coordinates — not the old hardcoded `count × 15km` guess. Falls back to 0
   * when coordinates are missing so we never report a fabricated number.
   */
  private calculateSavings(
    waybills: any[],
    optimizedDistance: number,
    depot?: { lat?: number; lng?: number },
  ): number {
    const depotLat = depot?.lat ?? -26.2041; // Johannesburg CBD default
    const depotLng = depot?.lng ?? 28.0473;
    let naiveDistance = 0;
    for (const w of waybills) {
      if (w.recipientLat == null || w.recipientLng == null) continue;
      // Out-and-back = 2 × one-way distance from the depot.
      naiveDistance += 2 * this.haversine(depotLat, depotLng, w.recipientLat, w.recipientLng);
    }
    if (naiveDistance <= 0 || optimizedDistance <= 0) return 0;
    const pct = ((naiveDistance - optimizedDistance) / naiveDistance) * 100;
    // Clamp to [0, 95] — never report negative or implausibly perfect savings.
    return Math.round(Math.min(95, Math.max(0, pct)) * 10) / 10;
  }
}
