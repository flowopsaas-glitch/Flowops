import { assessHealth, classifyDisk, type HealthInputs } from './health-sentinel.service';

/**
 * The severity rule behind /api/v1/health.
 *
 * This spec exists because the rule was wrong in production and nothing tested
 * it. On 2026-11-20 the host reached 86% disk, the sentinel recorded a *warning*
 * ("Disk: warning (86% used)"), and the public probe answered 503:
 *
 *   - every uptime monitor would have reported a working site as down,
 *   - `vps-deploy.sh` refused to deploy — so the deploy that clears the disk
 *     could not run, and the state could only be escaped by hand.
 *
 * The rule is now a pure function so the boundaries are asserted directly
 * instead of inferred from a 503 someone noticed hours later.
 */

const baseline: HealthInputs = {
  database: 'healthy',
  memory: 'healthy',
  eventLoop: 'healthy',
  disk: 'healthy',
  issues: [],
};

const withIssues = (issues: string[], over: Partial<HealthInputs> = {}): HealthInputs => ({
  ...baseline,
  ...over,
  issues,
});

describe('assessHealth', () => {
  it('is ok with no issues', () => {
    expect(assessHealth(baseline)).toEqual({ status: 'ok', critical: false });
  });

  describe('pressure is reported, not escalated', () => {
    it.each([
      ['disk warning', withIssues(['Disk: warning (86% used)'], { disk: 'warning' })],
      ['memory warning', withIssues(['Memory: warning (1100MB heap used)'], { memory: 'warning' })],
      ['memory critical', withIssues(['Memory: critical (1600MB heap used)'], { memory: 'critical' })],
      ['event loop slow', withIssues(['Event loop: slow'], { eventLoop: 'slow' })],
      ['event loop blocked', withIssues(['Event loop: blocked'], { eventLoop: 'blocked' })],
      ['database slow', withIssues(['Database: degraded'], { database: 'degraded' })],
      ['disk status unreadable', withIssues(['Disk: unknown'], { disk: 'unknown' })],
    ])('%s → degraded but serving', (_label, input) => {
      expect(assessHealth(input)).toEqual({ status: 'degraded', critical: false });
    });
  });

  describe('only an availability failure is critical', () => {
    it('database down', () => {
      expect(assessHealth(withIssues(['Database: down'], { database: 'down' }))).toEqual({
        status: 'down',
        critical: true,
      });
    });

    it('disk critical', () => {
      expect(assessHealth(withIssues(['Disk: CRITICAL (93% used)'], { disk: 'critical' }))).toEqual({
        status: 'down',
        critical: true,
      });
    });

    it('database down outranks a healthy disk', () => {
      expect(
        assessHealth(withIssues(['Database: down'], { database: 'down', disk: 'healthy' })),
      ).toEqual({ status: 'down', critical: true });
    });

    it('an availability failure is critical even before the issue list is filled', () => {
      // The lists are built in the same pass, but the decision must not depend
      // on the text: a future issue string must not be able to downgrade a down
      // database to "degraded" just by not being in the array.
      expect(assessHealth({ ...baseline, database: 'down' })).toEqual({
        status: 'down',
        critical: true,
      });
    });
  });
});

describe('classifyDisk', () => {
  // Boundaries are the contract: 80 is the first warning, 90 the first critical.
  it.each([
    [0, 'healthy'],
    [79, 'healthy'],
    [80, 'warning'],
    [86, 'warning'], // the production value, and it must not be critical
    [89, 'warning'],
    [90, 'critical'],
    [100, 'critical'],
  ])('%i%% → %s', (pct, expected) => {
    expect(classifyDisk(pct)).toBe(expected);
  });

  it('treats an unreadable disk as unknown rather than healthy or critical', () => {
    expect(classifyDisk(null)).toBe('unknown');
    expect(classifyDisk(Number.NaN)).toBe('unknown');
  });
});

/**
 * probe(): the live query is authoritative in both directions.
 *
 * The pure rule above is only half of it. `probe()` also decides which database
 * state to feed it, and that decision has failed in production before: the
 * status used to be read from the background sentinel, refreshed every two
 * minutes. These cases pin that the live query wins.
 */
describe('HealthSentinelService.probe()', () => {
  // Imported lazily: the service pulls in Prisma/Nest decorators, and this file
  // is otherwise pure.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { HealthSentinelService } = require('./health-sentinel.service');

  const buildSentinel = (queryRaw: () => Promise<unknown>, cached: Record<string, unknown>) => {
    const service = new HealthSentinelService(
      { $queryRaw: queryRaw },
      { get: () => undefined },
      { run: (_k: string, _t: number, fn: () => Promise<unknown>) => fn() },
    );
    // The cached snapshot the background job last produced.
    (service as any).lastStatus = {
      database: 'healthy',
      memory: 'healthy',
      eventLoop: 'healthy',
      disk: 'healthy',
      diskUsedPct: 40,
      uptime: 100,
      lastCheck: '2026-11-20T10:00:00.000Z',
      issues: [],
      ...cached,
    };
    return service;
  };

  it('is ok when the database answers and nothing is wrong', async () => {
    const probe = await buildSentinel(async () => [{ 1: 1 }], {}).probe();
    expect(probe).toMatchObject({ status: 'ok', db: 'connected', critical: false });
  });

  it('is degraded, not down, for a disk warning — the 2026-11-20 case', async () => {
    const probe = await buildSentinel(async () => [{ 1: 1 }], {
      disk: 'warning',
      diskUsedPct: 86,
      issues: ['Disk: warning (86% used)'],
    }).probe();

    expect(probe.status).toBe('degraded');
    expect(probe.critical).toBe(false);
    expect(probe.db).toBe('connected');
  });

  it('is down when the live query fails, whatever the cache says', async () => {
    const probe = await buildSentinel(async () => {
      throw new Error('ECONNREFUSED');
    }, {}).probe();

    expect(probe).toMatchObject({ status: 'down', db: 'unreachable', critical: true });
  });

  it('forgets a cached database failure once the live query succeeds', async () => {
    // Otherwise the public probe stays at 503 for up to two minutes after a
    // blip — long enough for a monitor to page.
    const probe = await buildSentinel(async () => [{ 1: 1 }], {
      database: 'down',
      issues: ['Database: down'],
    }).probe();

    expect(probe.critical).toBe(false);
    expect(probe.db).toBe('connected');
  });

  it('keeps a slow database visible', async () => {
    const probe = await buildSentinel(async () => [{ 1: 1 }], {
      database: 'degraded',
      issues: ['Database: degraded'],
    }).probe();

    expect(probe).toMatchObject({ status: 'degraded', critical: false });
  });
});
