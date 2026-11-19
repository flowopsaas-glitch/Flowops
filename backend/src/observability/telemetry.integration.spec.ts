import { Controller, Get, INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { LoggerModule, Logger as PinoLogger } from 'nestjs-pino';
import { MetricsModule } from './metrics.module';
import { PrismaService } from '../prisma/prisma.service';
import { PlatformPrismaService } from '../prisma/platform-prisma.service';
import { buildLoggerParams } from './logging';
import { GLOBAL_PREFIX_EXCLUDE } from '../common/health/health-routes';

/**
 * The integration that unit tests cannot prove: a real booted app with the pino
 * logger, the metrics interceptor and the `/metrics` route all mounted together.
 *
 * Each of the three has unit coverage; what has bitten this codebase before is
 * the wiring — a middleware that shadows a route, an interceptor that rewrites
 * a body, a logger that never installs. So this boots Nest over HTTP and reads
 * the actual bytes.
 */
@Controller()
class SampleController {
  @Get('waybills/:id')
  waybill() {
    return { id: 'wb-1' };
  }
}

/** Never touches a database: the collector's own spec covers its queries. */
const prismaStub = {
  outboxEvent: {
    groupBy: async () => [],
    findFirst: async () => null,
  },
  webhookDelivery: {
    count: async () => 0,
    findFirst: async () => null,
  },
};

describe('telemetry wiring', () => {
  let app: INestApplication;
  let base: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        LoggerModule.forRoot(
          buildLoggerParams({ NODE_ENV: 'production', LOG_LEVEL: 'silent' } as any),
        ),
        MetricsModule,
      ],
      controllers: [SampleController],
    })
      .overrideProvider(PrismaService)
      .useValue(prismaStub)
      .overrideProvider(PlatformPrismaService)
      .useValue(undefined)
      .compile();

    app = moduleRef.createNestApplication({ bufferLogs: true });
    // The same line main.ts runs, exercised here so a broken LoggerModule
    // registration fails in CI rather than at boot on the host.
    app.useLogger(app.get(PinoLogger));
    app.setGlobalPrefix('api/v1', { exclude: [...GLOBAL_PREFIX_EXCLUDE] });

    await app.listen(0, '127.0.0.1');
    const address = app.getHttpServer().address();
    base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  }, 30000);

  afterAll(async () => {
    await app?.close();
  });

  it('serves /metrics while pino is installed, un-prefixed and unwrapped', async () => {
    const res = await fetch(`${base}/metrics`);
    const body = await res.text();

    expect(res.status).toBe(200);
    expect(body.startsWith('{')).toBe(false);
    expect(body).toContain('flowops_http_requests_total');
  });

  it('returns a correlation id on an ordinary API request', async () => {
    const res = await fetch(`${base}/api/v1/waybills/abc`);
    expect(res.status).toBe(200);
    // Without this header a support ticket cannot be tied to log lines.
    expect(res.headers.get('x-request-id')).toBeTruthy();
  });

  it('propagates an inbound correlation id rather than replacing it', async () => {
    const res = await fetch(`${base}/api/v1/waybills/abc`, {
      headers: { 'x-request-id': 'upstream-trace-42' },
    });
    expect(res.headers.get('x-request-id')).toBe('upstream-trace-42');
  });

  it('records the request it just served, under the route pattern', async () => {
    await fetch(`${base}/api/v1/waybills/cm4x9f2a10000abcd1234efgh`);
    const body = await (await fetch(`${base}/metrics`)).text();

    // Registered pattern, not the concrete id — the cardinality guarantee,
    // asserted end-to-end rather than only on the normaliser.
    expect(body).toContain('route="/api/v1/waybills/:id"');
    expect(body).not.toContain('cm4x9f2a10000abcd1234efgh');
  });

  it('does not record scrapes as product traffic', async () => {
    await fetch(`${base}/metrics`);
    const body = await (await fetch(`${base}/metrics`)).text();
    expect(body).not.toContain('route="/metrics"');
  });
});
