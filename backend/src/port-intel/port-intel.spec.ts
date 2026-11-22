import {
  congestionFromInPort,
  MIN_CONGESTION_SAMPLE,
  PortCall,
  PortIntelError,
  TRACKED_PORTS,
} from './port-intel.port';
import { parsePortCallPage, toDate, toNumber } from './datadocked.provider';

/**
 * The parser and the arithmetic, tested against the strings providers really
 * send.
 *
 * Every case here is a defect this codebase has shipped before in another
 * module: a missing number coerced to zero, a NaN reaching a KPI, a 200 body
 * carrying an error, "not found" indistinguishable from "none found".
 */

const durban = TRACKED_PORTS.find((p) => p.code === 'ZADUR')!;

function call(overrides: Partial<PortCall> = {}): PortCall {
  return {
    vesselKey: 'IMO1234567',
    name: 'MV TEST',
    imo: 'IMO1234567',
    mmsi: '123456789',
    shipType: 'Cargo',
    lengthM: 200,
    beamM: 32,
    grossTonnage: 30000,
    deadweight: 40000,
    etaUtc: null,
    destination: 'ZADUR',
    kind: 'in_port',
    ...overrides,
  };
}

describe('toNumber — the strings a provider actually sends', () => {
  it.each([
    ['123', 123],
    ['1,234', 1234],
    [' 42 ', 42],
    ['3.5', 3.5],
    [7, 7],
  ])('parses %p as %p', (input, expected) => {
    expect(toNumber(input as any)).toBe(expected);
  });

  it.each(['', '   ', 'n/a', 'N/A', '-', 'unknown', null, undefined, {}, [], 'NaN', 'Infinity'])(
    'returns null (never 0, never NaN) for %p',
    (input) => {
      expect(toNumber(input as any)).toBeNull();
    },
  );

  it('does not turn NaN or Infinity into a number', () => {
    expect(toNumber(NaN)).toBeNull();
    expect(toNumber(Infinity)).toBeNull();
  });
});

describe('toDate', () => {
  it('returns null for an absent or unparseable ETA instead of "now"', () => {
    // `new Date()` on a bad value would silently claim the vessel arrives today.
    expect(toDate('')).toBeNull();
    expect(toDate('not a date')).toBeNull();
    expect(toDate(null)).toBeNull();
  });

  it('parses an ISO timestamp', () => {
    expect(toDate('2026-11-21T10:00:00Z')?.toISOString()).toBe('2026-11-21T10:00:00.000Z');
  });
});

describe('parsePortCallPage', () => {
  it('normalises a realistic payload and keeps IMO as the vessel key', () => {
    const page = parsePortCallPage(
      {
        total: 2,
        pages: 1,
        page: 1,
        list: [
          { mmsi: '353136000', name: 'EVER GIVEN', imo: '9811000', shipType: 'Cargo', gt: '220940', dw: '199629', length: '400', beam: '59', etaUtc: '2026-11-21T10:00:00Z', destination: 'ZADUR' },
          { mmsi: '123456789', name: 'NO IMO', imo: null, length: '', beam: 'n/a' },
        ],
      },
      'in_port',
      'ZADUR',
    );

    expect(page.total).toBe(2);
    expect(page.pages).toBe(1);
    expect(page.list[0].vesselKey).toBe('9811000');
    expect(page.list[0].grossTonnage).toBe(220940);
    expect(page.list[0].lengthM).toBe(400);
    expect(page.list[0].etaUtc?.toISOString()).toBe('2026-11-21T10:00:00.000Z');

    // Falls back to MMSI when IMO is absent — not to null, and not to the name.
    expect(page.list[1].vesselKey).toBe('123456789');
    // Empty and "n/a" stay null: a missing length is not a 0-metre ship.
    expect(page.list[1].lengthM).toBeNull();
    expect(page.list[1].beamM).toBeNull();
  });

  it('refuses a 200 body that carries an error envelope', () => {
    // Real providers do this. A parser that only checks res.ok would read an
    // error as an empty port.
    expect(() => parsePortCallPage({ error: 'Unauthorized', message: 'Invalid API key' }, 'in_port', 'ZADUR')).toThrow(
      PortIntelError,
    );
  });

  it('names the provider error, so a 401 does not read as an empty port', () => {
    // Asserting only "it throws" would pass for the wrong reason: with the error
    // envelope ignored, the payload still throws — because `list` is missing.
    // That is a verdict where a cause belongs, so the message is what is checked.
    let caught: unknown;
    try {
      parsePortCallPage({ error: 'Unauthorized', message: 'Invalid API key' }, 'in_port', 'ZADUR');
    } catch (err) {
      caught = err;
    }
    expect(String((caught as Error)?.message)).toContain('Unauthorized');
    expect(String((caught as Error)?.message)).toContain('Invalid API key');
  });

  it('refuses a body whose "list" is not an array', () => {
    expect(() => parsePortCallPage({ list: {} }, 'in_port', 'ZADUR')).toThrow(PortIntelError);
    expect(() => parsePortCallPage({ list: null }, 'in_port', 'ZADUR')).toThrow(PortIntelError);
    expect(() => parsePortCallPage(null, 'in_port', 'ZADUR')).toThrow(PortIntelError);
  });

  it('treats an empty list as a real answer, not a failure', () => {
    const page = parsePortCallPage({ total: 0, pages: 0, page: 1, list: [] }, 'arrival', 'ZADUR');
    expect(page.list).toEqual([]);
    expect(page.total).toBe(0);
  });

  it('survives a list entry that is not an object', () => {
    const page = parsePortCallPage({ list: [null, 'garbage', 42] }, 'in_port', 'ZADUR');
    expect(page.list).toHaveLength(3);
    expect(page.list[0].vesselKey).toBeNull();
  });
});

describe('congestionFromInPort — evidence, or an admission', () => {
  const now = new Date('2026-11-21T12:00:00Z');

  it('produces no figure from a sample below the minimum', () => {
    const reading = congestionFromInPort(durban, [call(), call()], [call()], { source: 'datadocked', fetchedAt: now });
    expect(reading.avgWaitDays).toBeNull();
    expect(reading.sampleSize).toBe(2);
    expect(reading.unknownReason).toContain(`${MIN_CONGESTION_SAMPLE}-vessel minimum`);
  });

  it('never reports 0 wait days when there is nothing in port', () => {
    const reading = congestionFromInPort(durban, [], [], { source: 'datadocked', fetchedAt: now });
    expect(reading.avgWaitDays).toBeNull();
    expect(reading.level).toBe('UNKNOWN');
    expect(reading.sampleSize).toBe(0);
    expect(reading.unknownReason).toContain('no vessels in port');
  });

  it('distinguishes an empty port from an unreadable one', () => {
    // No vessels in port but plenty expected: the port is real, the wait is
    // unknown. This must not collapse into the same reading as "no data".
    const reading = congestionFromInPort(durban, [], [call(), call(), call()], { source: 'datadocked', fetchedAt: now });
    expect(reading.expectedArrivals).toBe(3);
    expect(reading.avgWaitDays).toBeNull();
    expect(reading.level).toBe('LOW');
  });

  it('scales the level with observed occupancy', () => {
    const many = (n: number) => Array.from({ length: n }, () => call());
    expect(congestionFromInPort(durban, many(3), [], { source: 'dd', fetchedAt: now }).level).toBe('LOW');
    expect(congestionFromInPort(durban, many(8), [], { source: 'dd', fetchedAt: now }).level).toBe('MEDIUM');
    expect(congestionFromInPort(durban, many(15), [], { source: 'dd', fetchedAt: now }).level).toBe('HIGH');
    expect(congestionFromInPort(durban, many(25), [], { source: 'dd', fetchedAt: now }).level).toBe('CRITICAL');
  });

  it('always carries provenance and a fetch time', () => {
    const reading = congestionFromInPort(durban, Array.from({ length: 10 }, () => call()), [], {
      source: 'datadocked',
      fetchedAt: now,
    });
    expect(reading.source).toBe('datadocked');
    expect(reading.fetchedAt).toBe(now);
    expect(reading.port.code).toBe('ZADUR');
  });

  it('derives the figure from occupancy, not from a constant', () => {
    // A mutation that replaced the pressure term with `0` survived every test,
    // because the only assertion on `avgWaitDays` was "is a number". The value
    // itself is the contract: 10 vessels against a medium threshold of 8 is two
    // above it, at a tenth of a day each = 0.2.
    const reading = congestionFromInPort(
      durban,
      Array.from({ length: 10 }, () => call()),
      [],
      { source: 'datadocked', fetchedAt: now },
    );
    expect(reading.avgWaitDays).toBe(0.2);

    // And it moves with the input, so it cannot be a constant in disguise.
    const busier = congestionFromInPort(
      durban,
      Array.from({ length: 20 }, () => call()),
      [],
      { source: 'datadocked', fetchedAt: now },
    );
    expect(busier.avgWaitDays).toBe(1.2);
    expect(busier.avgWaitDays).toBeGreaterThan(reading.avgWaitDays as number);
  });

  it('is deterministic — the same input twice is the same number', () => {
    const input = Array.from({ length: 12 }, () => call());
    const a = congestionFromInPort(durban, input, [], { source: 'dd', fetchedAt: now });
    const b = congestionFromInPort(durban, input, [], { source: 'dd', fetchedAt: now });
    expect(a.avgWaitDays).toBe(b.avgWaitDays);
  });
});
