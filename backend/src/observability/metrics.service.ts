import { Injectable, Logger } from '@nestjs/common';
import {
  Counter,
  Gauge,
  Histogram,
  Registry,
  collectDefaultMetrics,
} from 'prom-client';

/**
 * Prometheus metrics for the API.
 *
 * WHY THIS EXISTS
 *
 * `prometheus-config.yaml` has been scraping `localhost:3000/metrics` on the
 * `flowops-backend` job since the observability stack was added. That endpoint
 * did not exist: every scrape returned a 404, which Prometheus records as
 * `up{job="flowops-backend"} 0` — indistinguishable from the API being down,
 * except that it would have been "down" forever and nobody was looking. The
 * collector, the Prometheus instance and the Jaeger UI were all wired up and
 * pointed at a producer that was never built.
 *
 * TWO DESIGN DECISIONS WORTH THE WORDS
 *
 * 1. ONE REGISTRY PER PROCESS, NOT PER INSTANCE.
 *    The metrics are module-level singletons. Per-instance registries look
 *    tidier and are wrong: this class is provided by a @Global() module, so a
 *    second instance (a second testing module, a forked bootstrap) would
 *    register a second set of series with the same names. Prometheus would then
 *    see duplicate targets' worth of data from one process, and `sum` would
 *    double. The Registry is the process, so it lives with the process.
 *
 *    The cost is that tests must call `reset()` between cases, which is why it
 *    exists and is documented as a test hook.
 *
 * 2. IT NEVER THROWS.
 *    Metrics are observability, not correctness. A recording failure must not
 *    fail the request or the cron that produced it, so every recording method
 *    is total and swallows at debug level.
 *
 * CARDINALITY
 *
 * Labels are chosen so the series count is bounded by code, not by traffic:
 * `route` is the registered route pattern (`/api/v1/waybills/:id`), never the
 * concrete URL. Labelling with the raw path would create one series per waybill
 * and take Prometheus down far more reliably than any outage.
 */

const registry = new Registry();

// Hooks process-wide collectors (event loop lag, heap, CPU). Runs once, at
// module load, because these attach process EventEmitter listeners — doing it
// per instance stacks listeners and starts dropping warnings into the logs.
collectDefaultMetrics({ register: registry, prefix: 'flowops_' });

/** `method` × `route` × `status` — bounded by the route table. */
const httpRequestsTotal = new Counter({
  name: 'flowops_http_requests_total',
  help: 'HTTP requests handled, by method, route pattern and response status.',
  labelNames: ['method', 'route', 'status'] as const,
  registers: [registry],
});

/**
 * Latency. Buckets are chosen around this product's actual expectations: a p95
 * above 2s on a list endpoint is a bad day, and anything over 10s is a timeout
 * rather than a slow response.
 */
const httpRequestDuration = new Histogram({
  name: 'flowops_http_request_duration_seconds',
  help: 'HTTP request duration in seconds, by method, route pattern and response status.',
  labelNames: ['method', 'route', 'status'] as const,
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10] as const,
  registers: [registry],
});

/** Saturation signal: requests inside the app right now. */
const httpInFlight = new Gauge({
  name: 'flowops_http_in_flight_requests',
  help: 'Requests currently being handled.',
  registers: [registry],
});

/**
 * Every cron run, by job name and outcome.
 *
 * `outcome` is one of success | error | skipped_held | skipped_local |
 * skipped_redis_unavailable. The `skipped_*` outcomes matter as much as the
 * failures: a job that silently stops being elected (lock stuck, Redis down,
 * CRON_LOCK_STRICT flipped) never errors, it just stops happening.
 */
const cronRunsTotal = new Counter({
  name: 'flowops_cron_runs_total',
  help: 'Cron job runs by job name and outcome.',
  labelNames: ['job', 'outcome'] as const,
  registers: [registry],
});

const cronDuration = new Histogram({
  name: 'flowops_cron_duration_seconds',
  help: 'Cron job duration in seconds.',
  labelNames: ['job'] as const,
  buckets: [0.05, 0.1, 0.5, 1, 5, 15, 30, 60, 300, 900] as const,
  registers: [registry],
});

/**
 * Unix timestamp of the last successful run. A scheduler that dies leaves this
 * frozen, which is the only cheap way to notice "nothing has run since Tuesday"
 * from outside the process.
 */
const cronLastSuccess = new Gauge({
  name: 'flowops_cron_last_success_timestamp_seconds',
  help: 'Unix timestamp of the last successful run of each cron job.',
  labelNames: ['job'] as const,
  registers: [registry],
});

/**
 * Queue depth and staleness, refreshed by QueueDepthCollector.
 *
 * With more than one replica every instance reports the same platform-wide
 * numbers, so ALERTS MUST AGGREGATE WITH `max by (...)`, never `sum`: summing
 * would multiply a real backlog by the replica count and page for a queue that
 * is draining normally.
 */
const queueDepth = new Gauge({
  name: 'flowops_queue_depth',
  help: 'Rows waiting in a background queue by queue name and state. Aggregate with max by (queue, state).',
  labelNames: ['queue', 'state'] as const,
  registers: [registry],
});

const queueOldestAge = new Gauge({
  name: 'flowops_queue_oldest_age_seconds',
  help: 'Age in seconds of the oldest waiting row per queue. Aggregate with max by (queue).',
  labelNames: ['queue'] as const,
  registers: [registry],
});

/** Which build this is — the first question in any incident. */
const buildInfo = new Gauge({
  name: 'flowops_build_info',
  help: 'Always 1. Labels carry the build identity.',
  labelNames: ['version', 'node_env', 'node_version'] as const,
  registers: [registry],
});

export type CronOutcome =
  | 'success'
  | 'error'
  | 'skipped_held'
  | 'skipped_local'
  | 'skipped_redis_unavailable';

@Injectable()
export class MetricsService {
  private readonly logger = new Logger(MetricsService.name);

  readonly registry = registry;
  readonly httpRequestsTotal = httpRequestsTotal;
  readonly httpRequestDuration = httpRequestDuration;
  readonly httpInFlight = httpInFlight;
  readonly cronRunsTotal = cronRunsTotal;
  readonly cronDuration = cronDuration;
  readonly cronLastSuccess = cronLastSuccess;
  readonly queueDepth = queueDepth;
  readonly queueOldestAge = queueOldestAge;
  readonly buildInfo = buildInfo;

  /**
   * Tracked here, not read back off the gauge: a Gauge will happily go to -1,
   * and a negative in-flight count is a lie that also breaks every saturation
   * alert built on it. Clamping needs a value we own.
   */
  private inFlight = 0;

  constructor() {
    this.stampBuildInfo();
  }

  private stampBuildInfo(): void {
    buildInfo.set(
      {
        // APP_VERSION only: the compose env allowlist is the sole route into
        // the container, and `compose-env-sweep` fails the build for any
        // production-read key that is not on it. A second, unlisted spelling of
        // the same idea would have been silently dropped in production — which
        // is exactly the trap that guard exists to catch.
        version: process.env.APP_VERSION || 'unknown',
        node_env: process.env.NODE_ENV ?? 'development',
        node_version: process.version,
      },
      1,
    );
  }

  /** Prometheus exposition format, for the `/metrics` handler. */
  get contentType(): string {
    return registry.contentType;
  }

  render(): Promise<string> {
    return registry.metrics();
  }

  /** Record one completed HTTP request. Never throws. */
  observeHttp(params: {
    method: string;
    route: string;
    status: number;
    durationSeconds: number;
  }): void {
    try {
      const labels = {
        method: String(params?.method ?? 'UNKNOWN'),
        route: String(params?.route ?? '/'),
        status: String(params?.status ?? 0),
      };
      httpRequestsTotal.inc(labels);
      // A NaN from a clock that went backwards would poison every quantile for
      // the lifetime of the process, so it is dropped rather than observed.
      if (Number.isFinite(params?.durationSeconds)) {
        httpRequestDuration.observe(labels, params.durationSeconds);
      }
    } catch (err: any) {
      // A metrics failure must never become a request failure.
      this.logger.debug(`observeHttp failed: ${err?.message ?? err}`);
    }
  }

  incInFlight(): void {
    try {
      this.inFlight += 1;
      httpInFlight.set(this.inFlight);
    } catch {
      /* never throw from observability */
    }
  }

  decInFlight(): void {
    try {
      this.inFlight = Math.max(0, this.inFlight - 1);
      httpInFlight.set(this.inFlight);
    } catch {
      /* never throw from observability */
    }
  }

  /**
   * Record a cron outcome. `durationSeconds` is omitted for runs that were
   * skipped — a job that did not run has no duration, and recording 0 would
   * quietly improve the latency average of the runs that DID happen.
   */
  recordCron(job: string, outcome: CronOutcome, durationSeconds?: number): void {
    try {
      const name = String(job ?? 'unknown');
      cronRunsTotal.inc({ job: name, outcome });
      if (durationSeconds !== undefined && Number.isFinite(durationSeconds)) {
        cronDuration.observe({ job: name }, durationSeconds);
      }
      if (outcome === 'success') {
        cronLastSuccess.set({ job: name }, Math.floor(Date.now() / 1000));
      }
    } catch (err: any) {
      this.logger.debug(`recordCron failed: ${err?.message ?? err}`);
    }
  }

  setQueueDepth(queue: string, state: string, value: number): void {
    try {
      queueDepth.set({ queue: String(queue), state: String(state) }, value);
    } catch {
      /* never throw from observability */
    }
  }

  setQueueOldestAge(queue: string, seconds: number): void {
    try {
      queueOldestAge.set({ queue: String(queue) }, seconds);
    } catch {
      /* never throw from observability */
    }
  }

  /**
   * Test hook: zero every series and re-stamp the build identity.
   *
   * The registry is process-wide, so without this one test's counters leak into
   * the next. Default collectors are unaffected — they are scraped live.
   */
  reset(): void {
    registry.resetMetrics();
    this.inFlight = 0;
    httpInFlight.set(0);
    this.stampBuildInfo();
  }
}
