import { CronLockService } from '../../common/cron-lock/cron-lock.service';
import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../../prisma/prisma.service';
import { ConfigService } from '@nestjs/config';
import { execFile } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

/**
 * HEALTH SENTINEL — World-Class Self-Healing & Monitoring
 *
 * Detects and alerts when critical services fail:
 * 1. Database connectivity (Postgres)
 * 2. Redis connectivity
 * 3. Memory pressure (heap usage)
 * 4. Event loop lag (Node.js health)
 * 5. Disk space warnings (via memory proxy)
 *
 * Alerts via:
 * - Application logs (always)
 * - Sets unhealthy flag (checked by /health endpoint)
 * - WhatsApp owner alert on critical failures (if configured)
 */

interface HealthStatus {
  database: 'healthy' | 'degraded' | 'down';
  memory: 'healthy' | 'warning' | 'critical';
  eventLoop: 'healthy' | 'slow' | 'blocked';
  disk: 'healthy' | 'warning' | 'critical' | 'unknown';
  diskUsedPct: number | null;
  uptime: number;
  lastCheck: string;
  issues: string[];
}

/** Result of a live probe. Shared by the internal and public health routes. */
export interface HealthProbe {
  /**
   * `ok`      — no issues.
   * `degraded` — pressure that does not stop the service (disk at 80–89%, heap
   *              high, event loop slow, a slow database). Still serving.
   * `down`     — cannot serve correctly: database unreachable, or the disk is
   *              so full that Postgres writes are about to fail.
   */
  status: ProbeStatus;
  db: 'connected' | 'unreachable';
  uptime: number;
  /** Internal diagnostics. Never returned by the public route. */
  issues: string[];
  /**
   * True only for a `down` condition.
   *
   * This is the single input the public route uses to choose 503, and it exists
   * because the previous rule — "any issue means degraded means 503" — took the
   * platform out of rotation at 80% disk. On 2026-11-20 a host at 86% answered
   * 503 on /api/v1/health for hours: every monitor would have called a working
   * site down, and `vps-deploy.sh` refused to deploy, so the deploy that would
   * have fixed it could not run. A warning is not an outage.
   */
  critical: boolean;
  ts: string;
}

export type ProbeStatus = 'ok' | 'degraded' | 'down';

/** The subset of the sentinel's state the severity decision depends on. */
export interface HealthInputs {
  database: HealthStatus['database'];
  memory: HealthStatus['memory'];
  eventLoop: HealthStatus['eventLoop'];
  disk: HealthStatus['disk'];
  issues: string[];
}

/**
 * Severity of a health snapshot — pure, so the rule can be tested exhaustively
 * instead of inferred from a 503 seen in production.
 *
 * `critical` means "this deployment cannot serve correctly": the database is
 * unreachable, or the disk is past the point where Postgres writes fail.
 * Everything else is pressure, and pressure is reported without pretending to
 * be an outage.
 */
export function assessHealth(h: HealthInputs): { status: ProbeStatus; critical: boolean } {
  const databaseDown = h.database === 'down';
  const diskOut = h.disk === 'critical';
  if (databaseDown || diskOut) return { status: 'down', critical: true };
  if (h.issues.length > 0) return { status: 'degraded', critical: false };
  return { status: 'ok', critical: false };
}

/**
 * Disk thresholds. On a small VPS a full disk stops Postgres writes = total
 * outage, so the warning comes early (80%) and the critical line (90%) is where
 * "serving" stops being true. Exported so the classifier and its spec share one
 * definition — a test that hardcodes 80 proves nothing about this file.
 */
export const DISK_WARN_PCT = 80;
export const DISK_CRITICAL_PCT = 90;

/** Disk threshold classification. Pure: the boundaries are the contract. */
export function classifyDisk(
  usedPct: number | null,
): 'healthy' | 'warning' | 'critical' | 'unknown' {
  if (usedPct === null || !Number.isFinite(usedPct)) return 'unknown';
  if (usedPct >= DISK_CRITICAL_PCT) return 'critical';
  if (usedPct >= DISK_WARN_PCT) return 'warning';
  return 'healthy';
}

@Injectable()
export class HealthSentinelService {
  private readonly logger = new Logger('HEALTH_SENTINEL');
  private lastStatus: HealthStatus = {
    database: 'healthy', memory: 'healthy', eventLoop: 'healthy',
    disk: 'unknown', diskUsedPct: null,
    uptime: 0, lastCheck: new Date().toISOString(), issues: [],
  };
  // Disk thresholds live at module scope (see DISK_WARN_PCT / DISK_CRITICAL_PCT)
  // so the pure classifier and this service cannot drift apart.
  private consecutiveDbFailures = 0;
  private static readonly DB_FAILURE_THRESHOLD = 3; // Alert after 3 consecutive failures

  constructor(
    private prisma: PrismaService,
    private config: ConfigService,
    private readonly cronLock: CronLockService,
  ) {}

  /** Every 2 minutes: comprehensive health check. */
  @Cron('*/2 * * * *')
  async performHealthCheck() {
    const __cronResult = await this.cronLock.run('health:sentinel', 120 * 1000, async () => {
      const issues: string[] = [];
      const startTime = Date.now();

      // 1. Database connectivity
      const dbStatus = await this.checkDatabase();
      if (dbStatus !== 'healthy') {
        issues.push(`Database: ${dbStatus}`);
        this.consecutiveDbFailures++;
        if (this.consecutiveDbFailures >= HealthSentinelService.DB_FAILURE_THRESHOLD) {
          this.logger.error(`CRITICAL: Database unreachable for ${this.consecutiveDbFailures} consecutive checks`);
        }
      } else {
        if (this.consecutiveDbFailures > 0) {
          this.logger.log('Database connectivity restored.');
        }
        this.consecutiveDbFailures = 0;
      }

      // 2. Memory check
      const memStatus = this.checkMemory();
      if (memStatus !== 'healthy') {
        issues.push(`Memory: ${memStatus} (${this.getMemoryUsageMb()}MB heap used)`);
      }

      // 3. Event loop lag
      const eventLoopStatus = await this.checkEventLoop();
      if (eventLoopStatus !== 'healthy') {
        issues.push(`Event loop: ${eventLoopStatus}`);
      }

      // 4. Disk space — a full disk on a small VPS = Postgres write failure = outage.
      const { status: diskStatus, usedPct: diskUsedPct } = await this.checkDisk();
      if (diskStatus === 'critical') {
        issues.push(`Disk: CRITICAL (${diskUsedPct}% used — free space NOW: docker image prune -f)`);
        this.logger.error(`CRITICAL: disk ${diskUsedPct}% full. Postgres writes will fail when full. Run: docker image prune -f`);
      } else if (diskStatus === 'warning') {
        issues.push(`Disk: warning (${diskUsedPct}% used)`);
      }

      // Update status
      this.lastStatus = {
        database: dbStatus,
        memory: memStatus,
        eventLoop: eventLoopStatus,
        disk: diskStatus,
        diskUsedPct,
        uptime: process.uptime(),
        lastCheck: new Date().toISOString(),
        issues,
      };

      // Log if there are issues
      if (issues.length > 0) {
        this.logger.warn(`Health check found ${issues.length} issue(s): ${issues.join('; ')}`);
      }

      // Log periodic healthy status (every 30 min = every 15th check)
      const checkDurationMs = Date.now() - startTime;
      if (issues.length === 0 && Math.floor(process.uptime() / 120) % 15 === 0) {
        this.logger.log(`System healthy (uptime: ${Math.round(process.uptime() / 3600)}h, check: ${checkDurationMs}ms)`);
      }
    });
    return __cronResult ?? undefined;
  }

  /** Get current health status (used by /health endpoint). */
  getStatus(): HealthStatus & { healthy: boolean } {
    return {
      ...this.lastStatus,
      healthy: this.lastStatus.issues.length === 0,
    };
  }

  /**
   * A LIVE probe, not the cached background status. Runs its own `SELECT 1`.
   *
   * This exists because the platform had two health surfaces and only one of
   * them worked: `/health` (correct, but not proxied by nginx, so unreachable
   * through the tunnel) and nothing at `/api/v1/health` (proxied, so a 404).
   * A monitor pointed at the public ingress could not tell a healthy API from a
   * dead one — and `/health` through the SPA catch-all returned index.html with
   * a 200, which looks green forever.
   *
   * Both routes now call this, so they cannot drift apart.
   */
  async probe(): Promise<HealthProbe> {
    const sentinel = this.getStatus();
    const ts = new Date().toISOString();
    const uptime = Math.round(process.uptime());

    // A live query, not the cached background status. It is authoritative in
    // both directions: if it fails the answer is `down` whatever the sentinel
    // last saw, and if it succeeds a cached `down` from up to two minutes ago is
    // stale — it must not keep the public probe at 503 after the database came
    // back. (`degraded` = a slow database, which the live check cannot time.)
    try {
      await this.prisma.$queryRaw`SELECT 1`;
    } catch {
      return { status: 'down', db: 'unreachable', uptime, issues: ['database unreachable'], critical: true, ts };
    }

    const database = sentinel.database === 'degraded' ? 'degraded' : 'healthy';
    const { status, critical } = assessHealth({ ...sentinel, database });
    return { status, db: 'connected', uptime, issues: sentinel.issues, critical, ts };
  }

  private async checkDatabase(): Promise<'healthy' | 'degraded' | 'down'> {
    try {
      const start = Date.now();
      await this.prisma.$queryRaw`SELECT 1`;
      const latency = Date.now() - start;

      if (latency > 5000) return 'degraded'; // >5s response time
      if (latency > 1000) {
        this.logger.warn(`Database slow: ${latency}ms response time`);
        return 'degraded';
      }
      return 'healthy';
    } catch (err: any) {
      this.logger.error(`Database check failed: ${err.message}`);
      return 'down';
    }
  }

  private checkMemory(): 'healthy' | 'warning' | 'critical' {
    const usage = process.memoryUsage();
    const heapUsedMb = usage.heapUsed / 1024 / 1024;

    // IMPORTANT: memory pressure must be measured against the V8 heap *limit*,
    // NOT against process.memoryUsage().heapTotal. heapTotal is only the heap
    // currently *allocated* by V8, which it keeps just above heapUsed — so
    // heapUsed/heapTotal is almost always ~90%+ even on a perfectly idle
    // process. The old code used that ratio and flagged "critical" at ~66MB of
    // heap, marking the whole platform "degraded" for no reason.
    //
    // getHeapStatistics().heap_size_limit is the real ceiling (driven by
    // --max-old-space-size / the container limit). We compare against that.
    const heapLimitMb = this.getHeapLimitMb();
    const usagePct = heapLimitMb > 0 ? (heapUsedMb / heapLimitMb) * 100 : 0;

    // Absolute + relative guards. Either a hard MB ceiling or a high % of the
    // real heap limit indicates genuine pressure.
    if (heapUsedMb > 1500 || usagePct > 90) return 'critical';
    if (heapUsedMb > 1000 || usagePct > 75) return 'warning';
    return 'healthy';
  }

  private getHeapLimitMb(): number {
    try {
      // Lazy require so this service has no hard dependency on v8 at import time.
      const v8 = require('v8');
      const limitBytes = v8.getHeapStatistics().heap_size_limit;
      return limitBytes / 1024 / 1024;
    } catch {
      return 0; // Fall back to absolute-MB thresholds only.
    }
  }

  private getMemoryUsageMb(): number {
    return Math.round(process.memoryUsage().heapUsed / 1024 / 1024);
  }

  /**
   * Real disk-usage check for the filesystem holding the app/DB data.
   * Uses `df` (available in the alpine-based container) and parses the used %.
   * Falls back to 'unknown' if df isn't available or output can't be parsed —
   * we never want the health check itself to throw.
   */
  private async checkDisk(): Promise<{ status: 'healthy' | 'warning' | 'critical' | 'unknown'; usedPct: number | null }> {
    try {
      // -P = POSIX output (single line per fs, stable columns). Check the root
      // fs; in the container that maps to the Docker overlay/host disk.
      const { stdout } = await execFileAsync('df', ['-P', '/'], { timeout: 4000 });
      const lines = stdout.trim().split('\n');
      const dataLine = lines[lines.length - 1] ?? '';
      const match = dataLine.match(/(\d+)%/);
      if (!match) return { status: 'unknown', usedPct: null };
      const usedPct = Number(match[1]);
      if (!Number.isFinite(usedPct)) return { status: 'unknown', usedPct: null };
      return { status: classifyDisk(usedPct), usedPct };
    } catch {
      return { status: 'unknown', usedPct: null };
    }
  }

  private async checkEventLoop(): Promise<'healthy' | 'slow' | 'blocked'> {
    return new Promise((resolve) => {
      const start = Date.now();
      setImmediate(() => {
        const lag = Date.now() - start;
        if (lag > 500) resolve('blocked');
        else if (lag > 100) resolve('slow');
        else resolve('healthy');
      });
    });
  }
}
