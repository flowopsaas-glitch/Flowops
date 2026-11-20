import { HttpException } from '@nestjs/common';

// The controller only needs the sentinel's type for DI metadata; the real class
// drags in PrismaClient (and therefore a generated client + engine) into a unit
// test that never touches a database.
jest.mock('../guards/health-sentinel.service', () => ({
  HealthSentinelService: class HealthSentinelService {},
}));

import { PublicHealthController } from './public-health.controller';
import { HealthSentinelService, type HealthProbe } from '../guards/health-sentinel.service';

/**
 * The public health route is the only health URL reachable through the tunnel
 * (nginx proxies `/api/` only), so two things must hold and neither is visible
 * from the route's shape:
 *
 *  1. **503 means "cannot serve", not "unhappy".** The earlier rule was any
 *     issue ⇒ 503, and on 2026-11-20 a host at 86% disk (a *warning*: Postgres
 *     still had ~3GB) answered 503 for hours. An uptime monitor would have
 *     called a working site down, and `vps-deploy.sh` refused to deploy — so the
 *     deploy that would have cleared the disk could not run. The status code now
 *     follows `critical` only: database unreachable, or disk critical.
 *  2. The body must not carry internal diagnostics. The internal probe reports
 *     heap pressure, disk percentages and failure strings; none of that belongs
 *     on an unauthenticated endpoint.
 */
describe('PublicHealthController', () => {
  const build = (probe: HealthProbe) => {
    const sentinel = { probe: jest.fn().mockResolvedValue(probe) } as unknown as HealthSentinelService;
    return new PublicHealthController(sentinel);
  };

  /** Unwrap the thrown HttpException; the controller returns a body on success. */
  const rejection = async (c: PublicHealthController): Promise<HttpException> => {
    try {
      await c.check();
    } catch (e) {
      return e as HttpException;
    }
    throw new Error('expected the controller to throw');
  };

  const healthy: HealthProbe = {
    status: 'ok',
    db: 'connected',
    uptime: 101447,
    issues: [],
    critical: false,
    ts: '2026-11-04T03:29:45.574Z',
  };

  it('answers 200 with status/db/ts when healthy', async () => {
    const body = await build(healthy).check();
    expect(body).toEqual({ status: 'ok', db: 'connected', ts: healthy.ts });
  });

  it('answers 503 only when the deployment cannot serve', async () => {
    const down: HealthProbe = {
      ...healthy,
      status: 'down',
      db: 'unreachable',
      issues: ['database unreachable'],
      critical: true,
    };
    const call = build(down).check();
    await expect(call).rejects.toBeInstanceOf(HttpException);
    await expect(build(down).check()).rejects.toMatchObject({ status: 503 });

    // The body survives the exception — a monitor may want the reason.
    const err = await rejection(build(down));
    expect(err.getResponse()).toEqual({ status: 'down', db: 'unreachable', ts: healthy.ts });
  });

  it('answers 200 for pressure that does not stop the service', async () => {
    // The production case: disk at 86%, a warning, Postgres still writing. This
    // answered 503 before, which failed the deploy and told monitors the site
    // was down.
    const pressure: HealthProbe = {
      ...healthy,
      status: 'degraded',
      issues: ['Disk: warning (86% used)'],
      critical: false,
    };

    await expect(build(pressure).check()).resolves.toEqual({
      status: 'degraded',
      db: 'connected',
      ts: healthy.ts,
    });
  });

  it('never exposes internal diagnostics', async () => {
    const degraded: HealthProbe = {
      status: 'down',
      db: 'unreachable',
      uptime: 101447,
      issues: ['heap 92%', 'disk 85% at /var/lib/docker', 'redis timeout'],
      critical: true,
      ts: '2026-11-04T03:29:45.574Z',
    };
    const err = await rejection(build(degraded));
    const serialised = JSON.stringify(err.getResponse());

    expect(serialised).not.toMatch(/heap/i);
    expect(serialised).not.toMatch(/disk/i);
    expect(serialised).not.toMatch(/redis/i);
    expect(serialised).not.toContain('101447');
    expect(Object.keys(err.getResponse() as object).sort()).toEqual(['db', 'status', 'ts']);
  });

  it('never exposes uptime, which reveals when the process last restarted', async () => {
    const body = await build(healthy).check();
    expect(Object.keys(body).sort()).toEqual(['db', 'status', 'ts']);
  });
});
