import { MetricsService } from './metrics.service';

/**
 * The registry contract.
 *
 * Assertions are made against the rendered exposition text rather than the
 * metric objects, because the text is what Prometheus actually parses: a label
 * name that renders as `route` is different from one that renders as
 * `routePattern`, and only the text reveals which one happened.
 */
describe('MetricsService', () => {
  let metrics: MetricsService;

  beforeEach(() => {
    metrics = new MetricsService();
    // The registry is process-wide by design (see MetricsService), so each case
    // starts from zero rather than inheriting the previous case's counters.
    metrics.reset();
  });

  const scrape = () => metrics.render();

  describe('http observation', () => {
    it('renders a counter and a histogram sample for a request', async () => {
      metrics.observeHttp({
        method: 'GET',
        route: '/api/v1/waybills/:id',
        status: 200,
        durationSeconds: 0.042,
      });

      const text = await scrape();
      expect(text).toContain('flowops_http_requests_total{method="GET",route="/api/v1/waybills/:id",status="200"} 1');
      expect(text).toContain('flowops_http_request_duration_seconds_sum{method="GET",route="/api/v1/waybills/:id",status="200"}');
      expect(text).toContain('flowops_http_request_duration_seconds_count{method="GET",route="/api/v1/waybills/:id",status="200"} 1');
    });

    it('keeps status codes as separate series so a 5xx is distinguishable', async () => {
      metrics.observeHttp({ method: 'GET', route: '/r', status: 200, durationSeconds: 0.01 });
      metrics.observeHttp({ method: 'GET', route: '/r', status: 503, durationSeconds: 0.01 });

      const text = await scrape();
      expect(text).toContain('flowops_http_requests_total{method="GET",route="/r",status="200"} 1');
      expect(text).toContain('flowops_http_requests_total{method="GET",route="/r",status="503"} 1');
    });

    it('never throws on observation, whatever it is handed', () => {
      // Observability must not be able to fail a request. NaN durations are the
      // realistic bad input: they come from a clock that went backwards.
      expect(() =>
        metrics.observeHttp({ method: 'GET', route: '/r', status: 200, durationSeconds: Number.NaN }),
      ).not.toThrow();
      expect(() => metrics.observeHttp({} as any)).not.toThrow();
    });
  });

  describe('in-flight gauge', () => {
    it('tracks concurrency and returns to zero', async () => {
      metrics.incInFlight();
      metrics.incInFlight();
      expect(await scrape()).toContain('flowops_http_in_flight_requests 2');
      metrics.decInFlight();
      metrics.decInFlight();
      expect(await scrape()).toContain('flowops_http_in_flight_requests 0');
    });

    it('cannot be driven negative', async () => {
      metrics.decInFlight();
      expect(await scrape()).toContain('flowops_http_in_flight_requests 0');
    });
  });

  describe('cron outcomes', () => {
    it('separates success from every skip reason', async () => {
      metrics.recordCron('invoices:auto', 'success', 1.5);
      metrics.recordCron('invoices:auto', 'skipped_held');
      metrics.recordCron('invoices:auto', 'skipped_local');
      metrics.recordCron('invoices:auto', 'skipped_redis_unavailable');

      const text = await scrape();
      expect(text).toContain('flowops_cron_runs_total{job="invoices:auto",outcome="success"} 1');
      expect(text).toContain('flowops_cron_runs_total{job="invoices:auto",outcome="skipped_held"} 1');
      expect(text).toContain('flowops_cron_runs_total{job="invoices:auto",outcome="skipped_local"} 1');
      expect(text).toContain('flowops_cron_runs_total{job="invoices:auto",outcome="skipped_redis_unavailable"} 1');
    });

    it('stamps last-success only on success', async () => {
      const before = Math.floor(Date.now() / 1000);
      metrics.recordCron('webhooks:retries', 'error', 0.2);
      let text = await scrape();
      // An error must not look like a fresh success — that is the whole point
      // of a last-success gauge.
      expect(text).not.toContain('flowops_cron_last_success_timestamp_seconds{job="webhooks:retries"}');

      metrics.recordCron('webhooks:retries', 'success', 0.3);
      text = await scrape();
      const match = text.match(/flowops_cron_last_success_timestamp_seconds\{job="webhooks:retries"\} (\d+)/);
      expect(match).not.toBeNull();
      expect(Number(match![1])).toBeGreaterThanOrEqual(before);
    });

    it('does not record a duration for a skipped run', async () => {
      metrics.recordCron('outbox:drain', 'skipped_held');
      const text = await scrape();
      // A skipped job has no duration. Recording 0 would flatter the average of
      // the runs that did happen.
      expect(text).not.toContain('flowops_cron_duration_seconds_count{job="outbox:drain"}');
    });
  });

  describe('queue gauges', () => {
    it('renders depth by queue and state, and staleness by queue', async () => {
      metrics.setQueueDepth('outbox', 'PENDING', 12);
      metrics.setQueueDepth('webhook_deliveries', 'EXHAUSTED', 3);
      metrics.setQueueOldestAge('outbox', 900);

      const text = await scrape();
      expect(text).toContain('flowops_queue_depth{queue="outbox",state="PENDING"} 12');
      expect(text).toContain('flowops_queue_depth{queue="webhook_deliveries",state="EXHAUSTED"} 3');
      expect(text).toContain('flowops_queue_oldest_age_seconds{queue="outbox"} 900');
    });

    it('carries no tenant label anywhere — this endpoint is unauthenticated', async () => {
      metrics.setQueueDepth('outbox', 'PENDING', 1);
      metrics.observeHttp({ method: 'GET', route: '/r', status: 200, durationSeconds: 0.01 });
      const text = await scrape();

      expect(text).not.toMatch(/companyId|company_id|tenant/i);
    });
  });

  describe('build identity', () => {
    it('exposes which build this is', async () => {
      expect(await scrape()).toContain('flowops_build_info{');
    });
  });

  describe('process metrics', () => {
    it('includes the default collectors with the flowops_ prefix', async () => {
      const text = await scrape();
      expect(text).toContain('flowops_process_cpu_user_seconds_total');
      expect(text).toContain('flowops_nodejs_heap_size_used_bytes');
    });
  });

  it('advertises the Prometheus text content type', () => {
    expect(metrics.contentType).toContain('text/plain');
  });
});
