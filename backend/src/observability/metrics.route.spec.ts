import { INestApplication, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { MetricsController } from './metrics.controller';
import { MetricsService } from './metrics.service';
import { GLOBAL_PREFIX_EXCLUDE } from '../common/health/health-routes';

/**
 * Routing tests for `/metrics`.
 *
 * A booted app, not a controller unit test, for the same reason
 * `public-health.controller.route.spec.ts` exists: the failure mode lives in
 * the router. Two specific ways this route can be "working" and still useless:
 *
 *   1. It lands under the global prefix (`/api/v1/metrics`), so the scrape
 *      target in prometheus-config.yaml — `metrics_path: /metrics` — 404s and
 *      every alert built on these metrics silently never fires.
 *   2. The app-wide TransformInterceptor wraps the payload as
 *      `{data, statusCode, message}`, which is valid JSON and invalid
 *      Prometheus exposition format. The scrape fails with a parse error while
 *      the endpoint looks perfectly healthy to `curl`.
 *
 * Both are asserted here against a real HTTP response.
 */
@Module({
  controllers: [MetricsController],
  providers: [MetricsService],
})
class MetricsRouteCheckModule {}

describe('metrics route registration', () => {
  let app: INestApplication;
  let base: string;

  beforeAll(async () => {
    app = await NestFactory.create(MetricsRouteCheckModule, { logger: false });
    app.setGlobalPrefix('api/v1', { exclude: [...GLOBAL_PREFIX_EXCLUDE] });
    await app.listen(0, '127.0.0.1');
    const address = app.getHttpServer().address();
    base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  }, 30000);

  afterAll(async () => {
    await app?.close();
  });

  it('serves the scrape endpoint at /metrics, un-prefixed — the configured path', async () => {
    const res = await fetch(`${base}/metrics`);
    const body = await res.text();

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/plain');
    // The name the dashboards and alert rules actually query.
    expect(body).toContain('flowops_http_requests_total');
    expect(body).toContain('flowops_cron_last_success_timestamp_seconds');
  });

  it('does not serve it under the API prefix', async () => {
    // If /metrics is ever picked up by the prefix, prometheus-config.yaml
    // scrapes a 404 and Prometheus reports the API as permanently down.
    expect((await fetch(`${base}/api/v1/metrics`)).status).toBe(404);
  });

  it('is not wrapped in the response envelope', async () => {
    const body = await (await fetch(`${base}/metrics`)).text();
    expect(body.startsWith('{')).toBe(false);
    expect(body).not.toContain('"statusCode"');
    expect(body).toContain('# HELP');
  });

  it('forbids caching a scrape', async () => {
    const res = await fetch(`${base}/metrics`);
    expect(res.headers.get('cache-control')).toContain('no-store');
  });
});
