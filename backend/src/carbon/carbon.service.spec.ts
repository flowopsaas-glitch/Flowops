import { CarbonService, resolveVehicle } from './carbon.service';
import { GeocodingService } from '../geocoding/geocoding.service';

/** A real route, so the fleet fixtures measure something rather than invent it. */
const JHB = { lat: -26.2041, lng: 28.0473 };
const PTA = { lat: -25.7479, lng: 28.2293 };
const JHB_PTA_KM = GeocodingService.haversineKm(JHB.lat, JHB.lng, PTA.lat, PTA.lng) * 1.3;

/**
 * The carbon module had no tests, which is how a one-word gap in its lookup
 * table survived: the schema default for `Driver.vehicleType` is "motorbike",
 * it was not a key in VEHICLE_MAP, and the fallback is the average diesel van.
 *
 * These tests are about the mapping table rather than the arithmetic — the
 * arithmetic is DEFRA factors applied literally. What matters is that every
 * vehicle string this platform can actually produce resolves to a real factor
 * instead of silently landing on DEFAULT.
 */

const svc = new CarbonService({} as never);

/** Values the driver form can create (frontend VEHICLE_TYPES). */
const UI_VEHICLE_TYPES = ['CAR', 'VAN', 'BAKKIE', 'MOTORCYCLE', 'TRUCK', 'BICYCLE'];

/**
 * Wraps a plain model map into a Prisma double that answers on a TRANSACTION
 * client and records which connection each operation was issued on.
 *
 * `withTenant` and `scoped` are both defined. A double with one and not the
 * other is a trap: a service that adopts `scoped` throws "scoped is not a
 * function", and where the call sits inside a try/catch the effect simply never
 * happens and the test reports a domain bug instead of a missing stub. The
 * repo's parity check fails the build on exactly that.
 */
function withContext(models: Record<string, Record<string, (...a: any[]) => any>>) {
  const opened: string[] = [];
  const txOps: string[] = [];
  const bareOps: string[] = [];

  const client = (sink: string[]) => {
    const out: Record<string, any> = {};
    for (const [model, ops] of Object.entries(models)) {
      out[model] = {};
      for (const [op, impl] of Object.entries(ops)) {
        out[model][op] = (...args: any[]) => {
          sink.push(`${model}.${op}`);
          return impl(...args);
        };
      }
    }
    return out;
  };

  const bare = client(bareOps);
  return {
    ...bare,
    withTenant: jest.fn(async (companyId: string, fn: any) => {
      opened.push(companyId);
      return fn(client(txOps));
    }),
    scoped: jest.fn(async (companyId: string, tx: any, fn: any) =>
      tx ? fn(tx) : (opened.push(companyId), fn(client(txOps))),
    ),
    __opened: opened,
    __txOps: txOps,
    __bareOps: bareOps,
  };
}

describe('CarbonService.calculateShipment — vehicle mapping', () => {
  it.each(UI_VEHICLE_TYPES)('maps the driver-form value %s to a real factor', (vehicleType) => {
    const result = svc.calculateShipment(100, vehicleType);
    expect(result.vehicleType).not.toBe('DEFAULT');
  });

  it('maps the schema default "motorbike" instead of falling back to a van', () => {
    // Driver.vehicleType @default("motorbike")
    const result = svc.calculateShipment(100, 'motorbike');
    expect(result.vehicleType).toBe('MOTORCYCLE');
    // The van fallback is 2.2x the motorcycle factor — a material overstatement
    // in a report a client may use for Scope 3 disclosure.
    expect(result.emissionFactor).toBeLessThan(0.2);
  });

  it('is case-insensitive, because the UI stores upper case and seeds may not', () => {
    expect(svc.calculateShipment(10, 'BAKKIE').vehicleType).toBe('VAN_DIESEL');
    expect(svc.calculateShipment(10, 'bakkie').vehicleType).toBe('VAN_DIESEL');
    expect(svc.calculateShipment(10, 'Bakkie').vehicleType).toBe('VAN_DIESEL');
  });

  it('treats a bicycle as zero-emission rather than "unknown"', () => {
    const result = svc.calculateShipment(25, 'BICYCLE');
    expect(result.vehicleType).toBe('BICYCLE');
    expect(result.co2Kg).toBe(0);
    expect(result.offsetCostZar).toBe(0);
  });

  it('still falls back to DEFAULT for a genuinely unknown type', () => {
    // An unknown string must not throw on a read path; it must also stay
    // labelled DEFAULT so the report shows the assumption rather than hiding it.
    expect(svc.calculateShipment(10, 'hovercraft').vehicleType).toBe('DEFAULT');
    expect(svc.calculateShipment(10).vehicleType).toBe('DEFAULT');
  });
});

describe('CarbonService.calculateShipment — arithmetic', () => {
  it('scales linearly with distance', () => {
    const short = svc.calculateShipment(10, 'truck');
    const long = svc.calculateShipment(100, 'truck');
    expect(long.co2Kg).toBeCloseTo(short.co2Kg * 10, 1);
  });

  it('applies a weight multiplier only for heavier loads', () => {
    const light = svc.calculateShipment(100, 'truck', 1);
    const base = svc.calculateShipment(100, 'truck');
    const heavy = svc.calculateShipment(100, 'truck', 500);
    expect(light.co2Kg).toBeLessThan(base.co2Kg);
    expect(heavy.co2Kg).toBeGreaterThan(base.co2Kg);
  });

  it('converts kg to tonnes and prices the offset consistently', () => {
    const result = svc.calculateShipment(1000, 'truck');
    expect(result.co2Tonnes).toBeCloseTo(result.co2Kg / 1000, 4);
    expect(result.offsetCostZar).toBeGreaterThan(0);
  });
});

describe('CarbonService.getFleetReport — the same zero-factor trap, second code path', () => {
  /**
   * The fleet report repeats the lookup inline rather than calling
   * calculateShipment, so it needs its own assertion: a bicycle-only fleet must
   * report zero, not the diesel-van fallback.
   */
  const fleet = (vehicleTypes: string[]) => ({
    waybill: {
      findMany: async () =>
        vehicleTypes.map((vehicleType, i) => ({
          id: `wb-${i}`,
          weight: null,
          senderLat: JHB.lat,
          senderLng: JHB.lng,
          recipientLat: PTA.lat,
          recipientLng: PTA.lng,
          createdAt: new Date('2026-11-01T08:00:00.000Z'),
          shipments: [{ driver: { vehicleType } }],
        })),
    },
  });

  it('reports zero for a bicycle fleet', async () => {
    const report = await new CarbonService(withContext(fleet(['BICYCLE', 'BICYCLE'])) as never).getFleetReport('A');
    expect(report.totalCo2Kg).toBe(0);
    expect(report.byVehicleType.BICYCLE.shipments).toBe(2);
  });

  it('labels a bicycle fleet as BICYCLE, not DEFAULT', async () => {
    const report = await new CarbonService(withContext(fleet(['bicycle'])) as never).getFleetReport('A');
    expect(Object.keys(report.byVehicleType)).toEqual(['BICYCLE']);
  });

  it('still counts a mixed fleet correctly', async () => {
    const report = await new CarbonService(withContext(fleet(['BICYCLE', 'TRUCK'])) as never).getFleetReport('A');
    expect(report.byVehicleType.BICYCLE.shipments).toBe(1);
    expect(report.byVehicleType.TRUCK_SMALL_DIESEL.shipments).toBe(1);
    expect(report.totalCo2Kg).toBeGreaterThan(0);
  });
});

/**
 * `Driver.vehicleType` is free text with a schema default, so the platform's own
 * form and an imported spreadsheet can disagree on spelling for years without
 * anyone noticing — as long as the report still produces a number.
 */
describe('resolveVehicle — spelling is not a vehicle type', () => {
  it.each([
    ['truck', 'TRUCK_SMALL_DIESEL'],
    ['Truck', 'TRUCK_SMALL_DIESEL'],
    ['TRUCK', 'TRUCK_SMALL_DIESEL'],
    ['medium truck', 'TRUCK_MEDIUM_DIESEL'],
    ['Medium_Truck', 'TRUCK_MEDIUM_DIESEL'],
    ['medium-truck', 'TRUCK_MEDIUM_DIESEL'],
    ['  large truck  ', 'TRUCK_LARGE_DIESEL'],
    ['E_BIKE', 'E_BIKE'],
    ['e bike', 'E_BIKE'],
  ])('resolves %s to %s', (input, expected) => {
    const resolved = resolveVehicle(input);
    expect(resolved.key).toBe(expected);
    expect(resolved.recognised).toBe(true);
  });

  it('marks an unrecognised type as unrecognised instead of pretending it is a van', () => {
    const resolved = resolveVehicle('Isuzu FVR 850');
    expect(resolved.key).toBe('DEFAULT');
    expect(resolved.recognised).toBe(false);
    expect(resolved.input).toBe('Isuzu FVR 850');
  });

  it('distinguishes "nothing recorded" from "something unrecognised"', () => {
    expect(resolveVehicle(undefined).input).toBeNull();
    expect(resolveVehicle('').input).toBeNull();
    expect(resolveVehicle('   ').input).toBeNull();
    expect(resolveVehicle('hovercraft').input).toBe('hovercraft');
  });

  it('keeps the zero-emission factor for a bicycle, which is falsy', () => {
    expect(resolveVehicle('bicycle').factor).toBe(0);
    expect(resolveVehicle('bicycle').recognised).toBe(true);
  });
});

describe('CarbonService.calculateShipment — the assumption is stated', () => {
  it('says nothing when the type was understood', () => {
    const result = svc.calculateShipment(10, 'bakkie');
    expect(result.vehicleTypeRecognised).toBe(true);
    expect(result.emissionAssumption).toBeNull();
  });

  it('names the unrecognised value it substituted', () => {
    const result = svc.calculateShipment(10, 'Isuzu FVR 850');
    expect(result.vehicleTypeRecognised).toBe(false);
    expect(result.emissionAssumption).toContain('Isuzu FVR 850');
    expect(result.emissionAssumption).toContain('average diesel van');
  });

  it('says when nothing was recorded at all', () => {
    const result = svc.calculateShipment(10);
    expect(result.vehicleTypeRecognised).toBe(false);
    expect(result.emissionAssumption).toContain('No vehicle type recorded');
  });
});

describe('FleetCarbonReport — one mapping, so the totals cannot disagree', () => {
  const fleetOf = (vehicleTypes: Array<string | null>) => ({
    waybill: {
      findMany: async () =>
        vehicleTypes.map((vehicleType, i) => ({
          id: `wb-${i}`,
          weight: null,
          senderLat: JHB.lat,
          senderLng: JHB.lng,
          recipientLat: PTA.lat,
          recipientLng: PTA.lng,
          createdAt: new Date('2026-11-01T08:00:00.000Z'),
          shipments: [{ driver: { vehicleType } }],
        })),
    },
  });

  it('matches the per-shipment figure for the same vehicle', async () => {
    const report = await new CarbonService(withContext(fleetOf(['Medium Truck'])) as never).getFleetReport('A');
    const perShipment = svc.calculateShipment(JHB_PTA_KM, 'medium_truck');
    expect(Object.keys(report.byVehicleType)).toEqual([perShipment.vehicleType]);
    expect(report.totalCo2Kg).toBeCloseTo(perShipment.co2Kg, 2);
  });

  it('lists the recorded values it could not understand', async () => {
    const report = await new CarbonService(withContext(fleetOf(['Isuzu FVR 850', 'hovercraft', 'truck'])) as never).getFleetReport('A');
    expect(report.unrecognisedVehicleTypes).toEqual(['Isuzu FVR 850', 'hovercraft']);
  });

  it('lists nothing when every driver type is understood', async () => {
    const report = await new CarbonService(withContext(fleetOf(['bicycle', 'bakkie'])) as never).getFleetReport('A');
    expect(report.unrecognisedVehicleTypes).toEqual([]);
  });
});

describe('CarbonService.getFleetReport — distance it cannot measure stays unmeasured', () => {
  /**
   * The report used to charge a flat 10 km to any waybill without coordinates.
   * Ten assumed kilometres is small only until it is multiplied by a fleet, an
   * emission factor and a year — and it makes the total unfalsifiable, because
   * nothing downstream can tell a measured kilometre from an assumed one.
   */
  const waybills = (rows: Array<{ vehicleType: string | null; hasRoute: boolean }>) => ({
    waybill: {
      findMany: async () =>
        rows.map((row, i) => ({
          id: `wb-${i}`,
          weight: null,
          senderLat: row.hasRoute ? JHB.lat : null,
          senderLng: row.hasRoute ? JHB.lng : null,
          recipientLat: row.hasRoute ? PTA.lat : null,
          recipientLng: row.hasRoute ? PTA.lng : null,
          createdAt: new Date('2026-11-01T08:00:00.000Z'),
          shipments: [{ driver: { vehicleType: row.vehicleType } }],
        })),
    },
  });

  const report = (rows: Array<{ vehicleType: string | null; hasRoute: boolean }>) =>
    new CarbonService(withContext(waybills(rows)) as never).getFleetReport('A');

  it('reports no distance and no emissions rather than assume ten kilometres', async () => {
    const measured = await report([{ vehicleType: 'truck', hasRoute: false }]);
    expect(measured.totalDistanceKm).toBe(0);
    expect(measured.totalCo2Kg).toBe(0);
    expect(measured.offsetCostZar).toBe(0);
  });

  it('says how many waybills it could not measure', async () => {
    const result = await report([{ vehicleType: 'truck', hasRoute: false }]);
    expect(result.distanceNotMeasured).toBe(1);
    expect(result.measuredShipments).toBe(0);
    expect(result.totalShipments).toBe(1);
  });

  it('totals only the waybills that had a route', async () => {
    const result = await report([
      { vehicleType: 'truck', hasRoute: true },
      { vehicleType: 'truck', hasRoute: false },
    ]);
    expect(result.totalShipments).toBe(2);
    expect(result.measuredShipments).toBe(1);
    expect(result.distanceNotMeasured).toBe(1);
    expect(result.totalDistanceKm).toBeCloseTo(Math.round(JHB_PTA_KM * 100) / 100, 2);
  });

  it('divides per-shipment emissions by the shipments it measured', async () => {
    const mixed = await report([
      { vehicleType: 'truck', hasRoute: true },
      { vehicleType: 'truck', hasRoute: false },
    ]);
    const single = await report([{ vehicleType: 'truck', hasRoute: true }]);
    // Same denominator as the one-waybill report: the unmeasured shipment must
    // not drag the average down.
    expect(mixed.avgCo2PerShipment).toBe(single.avgCo2PerShipment);
  });

  it('keeps an unmeasured shipment in its vehicle and month counts', async () => {
    const result = await report([
      { vehicleType: 'truck', hasRoute: true },
      { vehicleType: 'truck', hasRoute: false },
    ]);
    expect(result.byVehicleType.TRUCK_SMALL_DIESEL.shipments).toBe(2);
    expect(result.byMonth[0].shipments).toBe(2);
    // ...while the sums beside those counts stay measured-only.
    expect(result.byVehicleType.TRUCK_SMALL_DIESEL.distanceKm).toBeCloseTo(
      Math.round(JHB_PTA_KM * 100) / 100, 2,
    );
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// The connection the report is read on
//
// Both reads used to run on `this.prisma`, which has no app.company_id set.
// Under Phase 2 they match zero rows, so a fleet emissions report — the thing a
// tenant is measured on — opens empty for every tenant on the day isolation is
// switched on.
// ══════════════════════════════════════════════════════════════════════════════
describe('CarbonService — the report is read on the tenant’s connection', () => {
  const waybill = (id: string, companyId: string) => ({
    id,
    weight: null,
    senderLat: JHB.lat,
    senderLng: JHB.lng,
    recipientLat: PTA.lat,
    recipientLng: PTA.lng,
    createdAt: new Date('2026-11-01T08:00:00.000Z'),
    shipments: [{ driver: { vehicleType: 'TRUCK' } }],
    companyId,
  });

  it('getFleetReport reads inside the tenant context, and nowhere else', async () => {
    const rows = [waybill('wb-1', 'A'), waybill('wb-2', 'B')];
    const prisma = withContext({
      waybill: {
        findMany: async ({ where }: any) => rows.filter((r) => r.companyId === where?.companyId),
      },
    });

    const report = await new CarbonService(prisma as never).getFleetReport('A');

    expect(prisma.__opened).toEqual(['A']);
    expect(prisma.__txOps).toEqual(['waybill.findMany']);
    expect(prisma.__bareOps).toEqual([]);
    expect(report.totalShipments).toBe(1);
  });

  it('calculateWaybill reads inside the tenant context', async () => {
    const prisma = withContext({
      waybill: {
        findFirst: async ({ where }: any) =>
          where.id === 'wb-1' && where.companyId === 'A' ? waybill('wb-1', 'A') : null,
      },
    });

    const out = await new CarbonService(prisma as never).calculateWaybill('wb-1', 'A');

    expect(prisma.__opened).toEqual(['A']);
    expect(prisma.__txOps).toEqual(['waybill.findFirst']);
    expect(prisma.__bareOps).toEqual([]);
    expect(out.waybillId).toBe('wb-1');
  });

  it('cannot calculate the emissions of another tenant’s waybill', async () => {
    // The id is enough today only because the where clause repeats companyId.
    // Under Phase 2 the context is what decides, and this is the case where a
    // tenant-supplied id points at someone else's row.
    const prisma = withContext({
      waybill: {
        findFirst: async ({ where }: any) =>
          where.id === 'wb-rival' && where.companyId === 'B' ? waybill('wb-rival', 'B') : null,
      },
    });

    await expect(
      new CarbonService(prisma as never).calculateWaybill('wb-rival', 'A'),
    ).rejects.toThrow(/not found/i);
    expect(prisma.__opened).toEqual(['A']);
  });
});
