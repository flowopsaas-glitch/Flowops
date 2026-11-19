import { Controller, Get, INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createServer, Server } from 'http';
import { AddressInfo } from 'net';
import { ReadableSpan } from '@opentelemetry/sdk-trace-base';
import { JsonTraceSerializer } from '@opentelemetry/otlp-transformer';
import { TracingModule } from './tracing.module';
import {
  buildTracingConfig,
  shutdownTracing,
  startTracing,
  __resetTracingForTests,
} from './tracing';

/**
 * The wire format, proved without Docker.
 *
 * A stub server stands in for the collector. The spans are serialised by the
 * official `JsonTraceSerializer` — the same code the OTLP exporter uses — and
 * POSTed over real HTTP, so what is asserted here is the OTLP/JSON envelope a
 * collector will actually parse: resource attributes, span name, kind, status
 * and a 32-hex trace id.
 *
 * WHY NOT THE REAL `OTLPTraceExporter` HERE
 *
 * `@opentelemetry/otlp-exporter-base` loads its transport with
 * `await import('http')`. Jest's CJS VM refuses a dynamic import callback
 * without `--experimental-vm-modules` and reports it as a bare TypeError with no
 * stack — the same constraint this repo already documents for PGlite, which is
 * why those tests run under `node --test` instead. The production path is
 * verified by running the real exporter in plain Node (see docs/OBSERVABILITY.md
 * §6); what it does differently is only the transport, and the serialiser and
 * the envelope are pinned here.
 */
class JsonHttpExporter {
  constructor(
    private readonly url: string,
    private readonly received: any[],
  ) {}

  export(spans: ReadableSpan[], done: (result: { code: number }) => void): void {
    const body = JsonTraceSerializer.serializeRequest(spans);
    if (!body) {
      done({ code: 1 });
      return;
    }
    fetch(this.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: body as unknown as BodyInit,
    })
      .then(async (res) => {
        this.received.push({
          url: this.url,
          contentType: res.headers.get('content-type'),
          status: res.status,
          body: JSON.parse(new TextDecoder().decode(body)),
        });
        done({ code: res.ok ? 0 : 1 });
      })
      .catch(() => done({ code: 1 }));
  }

  async shutdown(): Promise<void> {}
  async forceFlush(): Promise<void> {}
}

@Controller()
class SampleController {
  @Get('waybills/:id')
  waybill() {
    return { id: 'wb-1' };
  }
}

/** Boots the interceptor over HTTP with tracing already started. */
async function bootApp(): Promise<{ app: INestApplication; base: string }> {
  const moduleRef = await Test.createTestingModule({
    imports: [TracingModule],
    controllers: [SampleController],
  }).compile();
  const app = moduleRef.createNestApplication({ logger: false });
  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address() as AddressInfo;
  return { app, base: `http://127.0.0.1:${address.port}` };
}

describe('OTLP export', () => {
  let server: Server;
  let app: any;
  let base: string;
  let handle: ReturnType<typeof startTracing>;
  const received: any[] = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(Buffer.from(c)));
      req.on('end', () => {
        if (req.url === '/v1/traces') {
          received.push({
            url: req.url,
            contentType: req.headers['content-type'],
            body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
          });
        }
        res.statusCode = 200;
        res.end('{}');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;

    const config = buildTracingConfig({
      OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${port}`,
      OTEL_SERVICE_NAME: 'flowops-api',
      OTEL_TRACES_SAMPLER_ARG: '1',
      NODE_ENV: 'test',
      APP_VERSION: '9.9.9',
    });
    // The exporter is pointed at exactly the URL the config built, so a wrong
    // `/v1/traces` path fails this test rather than production.
    handle = startTracing(config, new JsonHttpExporter(config.tracesUrl!, received) as any);
    expect(handle).not.toBeNull();

    ({ app, base } = await bootApp());
  }, 30000);

  afterAll(async () => {
    await app?.close();
    await shutdownTracing();
    __resetTracingForTests();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('POSTs an OTLP/JSON envelope the collector can parse', async () => {
    await fetch(`${base}/waybills/wb-otlp`);
    await handle?.provider.forceFlush();
    // The stub exports asynchronously over HTTP; give the POST a turn.
    for (let i = 0; i < 50 && received.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }

    const payload = received[0];
    expect(payload).toBeDefined();
    expect(payload.url).toBe('/v1/traces');
    expect(payload.contentType).toContain('application/json');

    const spans = payload.body.resourceSpans.flatMap((rs: any) =>
      rs.scopeSpans.flatMap((ss: any) => ss.spans),
    );
    const span = spans.find((s: any) => s.name === 'GET /waybills/:id');
    expect(span).toBeDefined();

    const resourceAttrs = Object.fromEntries(
      payload.body.resourceSpans[0].resource.attributes.map((a: any) => [a.key, a.value.stringValue]),
    );
    expect(resourceAttrs['service.name']).toBe('flowops-api');
    expect(resourceAttrs['service.version']).toBe('9.9.9');
    expect(resourceAttrs['deployment.environment.name']).toBe('test');

    expect(span.traceId).toMatch(/^[0-9a-f]{32}$/);
    // OTLP/JSON numbers the kinds differently from the SDK enum: 2 is SERVER
    // here, while the same span is SpanKind.SERVER (1) in-process. Getting this
    // wrong in the assertion is a good reminder that the wire format is its own
    // contract.
    expect(span.kind).toBe(2); // SPAN_KIND_SERVER
    expect(span.attributes.some((a: any) => a.key === 'http.route')).toBe(true);
  }, 15000);
});
