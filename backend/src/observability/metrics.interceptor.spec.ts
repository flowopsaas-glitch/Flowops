import { CallHandler, ExecutionContext } from '@nestjs/common';
import { HttpException, NotFoundException } from '@nestjs/common';
import { firstValueFrom, of, throwError } from 'rxjs';
import { MetricsInterceptor, normalizePath, resolveRouteLabel } from './metrics.interceptor';
import { MetricsService } from './metrics.service';

/**
 * The interceptor is where cardinality and accuracy are decided, so the tests
 * are about labels and status codes rather than about counting.
 */
describe('MetricsInterceptor', () => {
  let metrics: MetricsService;
  let interceptor: MetricsInterceptor;

  const makeContext = (overrides: {
    method?: string;
    originalUrl?: string;
    statusCode?: number;
    routePath?: string;
    type?: string;
    baseUrl?: string;
  } = {}) => {
    const request: any = {
      method: overrides.method ?? 'GET',
      originalUrl: overrides.originalUrl ?? '/api/v1/waybills',
      url: overrides.originalUrl ?? '/api/v1/waybills',
      baseUrl: overrides.baseUrl ?? '',
    };
    if (overrides.routePath) request.route = { path: overrides.routePath };

    const response: any = { statusCode: overrides.statusCode ?? 200 };

    return {
      getType: () => overrides.type ?? 'http',
      switchToHttp: () => ({ getRequest: () => request, getResponse: () => response }),
    } as unknown as ExecutionContext;
  };

  const handler = (value: unknown = { ok: true }): CallHandler => ({ handle: () => of(value) });

  beforeEach(() => {
    metrics = new MetricsService();
    metrics.reset();
    interceptor = new MetricsInterceptor(metrics);
  });

  const scrape = () => metrics.render();

  it('records a successful request with its route pattern and status', async () => {
    await firstValueFrom(
      interceptor.intercept(makeContext({ routePath: '/api/v1/waybills/:id' }), handler()),
    );

    expect(await scrape()).toContain(
      'flowops_http_requests_total{method="GET",route="/api/v1/waybills/:id",status="200"} 1',
    );
  });

  it('records the status from the thrown HttpException, not a cached 200', async () => {
    // The exception filter sets the final status after the interceptor unwinds,
    // so `response.statusCode` is still 200 here. Reading it would label every
    // error a success and make the error-rate alert unable to fire.
    const ctx = makeContext({ statusCode: 200 });
    await expect(
      firstValueFrom(interceptor.intercept(ctx, { handle: () => throwError(() => new NotFoundException('nope')) })),
    ).rejects.toBeInstanceOf(NotFoundException);

    expect(await scrape()).toContain('status="404"} 1');
  });

  it('records an HttpException with an explicit non-404 status', async () => {
    const ctx = makeContext();
    await expect(
      firstValueFrom(
        interceptor.intercept(ctx, { handle: () => throwError(() => new HttpException('boom', 503)) }),
      ),
    ).rejects.toBeTruthy();

    expect(await scrape()).toContain('status="503"} 1');
  });

  it('never labels a concrete id — that is the cardinality guarantee', async () => {
    await firstValueFrom(
      interceptor.intercept(
        makeContext({ originalUrl: '/api/v1/waybills/cm4x9f2a10000abcd1234efgh' }),
        handler(),
      ),
    );

    const text = await scrape();
    expect(text).not.toContain('cm4x9f2a10000abcd1234efgh');
    expect(text).toContain('route="/api/v1/waybills/:id"');
  });

  it.each(['/health', '/api/v1/health', '/metrics', '/docs', '/docs/swagger'])(
    'does not instrument %s',
    async (path) => {
      // Instrumenting probes would make the monitoring system the busiest route
      // in the dashboard and drown real traffic.
      await firstValueFrom(interceptor.intercept(makeContext({ originalUrl: path }), handler()));
      expect(await scrape()).not.toContain('flowops_http_requests_total{');
    },
  );

  it('returns in-flight to zero even when the handler throws', async () => {
    const ctx = makeContext();
    await expect(
      firstValueFrom(
        interceptor.intercept(ctx, { handle: () => throwError(() => new Error('kaboom')) }),
      ),
    ).rejects.toBeTruthy();

    expect(await scrape()).toContain('flowops_http_in_flight_requests 0');
  });

  it('passes through non-HTTP contexts untouched (cron, websocket)', async () => {
    const ctx = makeContext({ type: 'rpc' });
    const result = await firstValueFrom(interceptor.intercept(ctx, handler({ ran: true })));
    expect(result).toEqual({ ran: true });
    expect(await scrape()).not.toContain('flowops_http_requests_total{');
  });
});

describe('normalizePath', () => {
  it.each([
    ['/api/v1/waybills/cm4x9f2a10000abcd1234efgh', '/api/v1/waybills/:id'],
    ['/api/v1/invoices/42', '/api/v1/invoices/:id'],
    ['/api/v1/claims/3f2504e0-4f89-11d3-9a0c-0305e82c3301', '/api/v1/claims/:id'],
    ['/api/v1/waybills/0123456789abcdef', '/api/v1/waybills/:id'],
    // Static segments must survive: collapsing "waybills" into ":id" would merge
    // unrelated routes into one series.
    ['/api/v1/waybills/summary', '/api/v1/waybills/summary'],
    ['/api/v1/owner/tenants/presence', '/api/v1/owner/tenants/presence'],
  ])('%s → %s', (input, expected) => {
    expect(normalizePath(input)).toBe(expected);
  });
});

describe('resolveRouteLabel', () => {
  it('prefers the registered route pattern', () => {
    expect(
      resolveRouteLabel({ route: { path: '/api/v1/waybills/:id' } }, '/api/v1/waybills/abc'),
    ).toBe('/api/v1/waybills/:id');
  });

  it('prepends baseUrl when the route path is relative to a mounted router',
    () => {
      expect(
        resolveRouteLabel(
          { route: { path: '/:id' }, baseUrl: '/api/v1/waybills' },
          '/api/v1/waybills/abc',
        ),
      ).toBe('/api/v1/waybills/:id');
    });

  it('falls back to normalising the URL when there is no route (a 404)', () => {
    expect(resolveRouteLabel({}, '/api/v1/waybills/cm4x9f2a10000abcd1234efgh')).toBe(
      '/api/v1/waybills/:id',
    );
  });
});
