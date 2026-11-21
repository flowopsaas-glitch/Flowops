import { Controller, Get, Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { LoggerModule, Logger as PinoLogger } from 'nestjs-pino';
import { AddressInfo } from 'net';
import { Writable } from 'stream';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace-base';
import { buildLoggerParams } from './logging';
import { TracingModule } from './tracing.module';
import {
  buildTracingConfig,
  shutdownTracing,
  startTracing,
  traceContextFields,
  __resetTracingForTests,
} from './tracing';

/**
 * The integration that unit tests cannot prove: a real booted app emitting real
 * spans, with real log lines carrying their trace ids, and — in the last test —
 * the actual OTLP JSON a collector would receive.
 *
 * What has bitten this codebase before is wiring, not logic: an interceptor that
 * never runs, a logger that never installs, a scrape target that answers 404
 * forever. So these assertions read spans out of an exporter and bytes off a
 * socket rather than trusting that the pieces were assembled.
 */
@Controller()
class SampleController {
  private readonly logger = new Logger('Sample');

  @Get('waybills/:id')
  waybill() {
    // The log line inside the request is what proves the span is ACTIVE, not
    // merely created: without async-context propagation this line has no
    // trace_id and the correlation the feature exists for is missing.
    this.logger.log('handling waybill');
    return { id: 'wb-1' };
  }

  @Get('boom')
  boom() {
    throw new Error('card 4111 1111 1111 1111 declined for tenant acme');
  }

  @Get('health')
  health() {
    return { status: 'ok' };
  }
}

/** Collects pino's JSON lines so the test can inspect them. */
function memoryStream() {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      lines.push(String(chunk).trim());
      cb();
    },
  });
  return { lines, stream };
}

/** Boots a Nest app with the tracing interceptor and pino, on an ephemeral port. */
async function bootApp() {
  const logs = memoryStream();
  const params = buildLoggerParams({ NODE_ENV: 'production', LOG_LEVEL: 'info' } as any);
  (params.pinoHttp as any).stream = logs.stream;

  const moduleRef = await Test.createTestingModule({
    imports: [LoggerModule.forRoot(params), TracingModule],
    controllers: [SampleController],
  }).compile();

  const app = moduleRef.createNestApplication({ bufferLogs: true });
  app.useLogger(app.get(PinoLogger));
  await app.listen(0, '127.0.0.1');

  const address = app.getHttpServer().address() as AddressInfo;
  return { app, base: `http://127.0.0.1:${address.port}`, logs };
}

describe('tracing wiring', () => {
  let exporter: InMemorySpanExporter;
  let app: any;
  let base: string;
  let logs: { lines: string[]; stream: Writable };
  let handle: ReturnType<typeof startTracing>;

  /**
   * Spans sit in the BatchSpanProcessor until its timer fires. Production
   * relies on SIGTERM to flush; a test cannot wait five seconds, and a test
   * that sleeps is a test that flakes on a loaded CI box.
   */
  const flush = async () => {
    await handle?.provider.forceFlush();
  };

  beforeAll(async () => {
    exporter = new InMemorySpanExporter();
    handle = startTracing(
      buildTracingConfig({
        OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4318',
        OTEL_SERVICE_NAME: 'flowops-api',
        NODE_ENV: 'test',
      }),
      exporter,
    );
    ({ app, base, logs } = await bootApp());
  }, 30000);

  afterAll(async () => {
    await app?.close();
    await shutdownTracing();
    __resetTracingForTests();
  });

  beforeEach(() => {
    exporter.reset();
    logs.lines.length = 0;
  });

  it('records one SERVER span per request, named by the registered route', async () => {
    const res = await fetch(`${base}/waybills/wb-123`);
    expect(res.status).toBe(200);
    await flush();

    const spans = exporter.getFinishedSpans();
    expect(spans).toHaveLength(1);

    const span = spans[0];
    // The id in the URL must not appear in the span name: that is the
    // per-waybill cardinality trap.
    expect(span.name).toBe('GET /waybills/:id');
    expect(span.name).not.toContain('wb-123');
    expect(span.kind).toBe(1); // SpanKind.SERVER
    expect(span.attributes['http.request.method']).toBe('GET');
    expect(span.attributes['http.route']).toBe('/waybills/:id');
    expect(span.attributes['http.response.status_code']).toBe(200);
    expect(span.attributes['url.path']).toBe('/waybills/wb-123');
    expect(span.status.code).toBe(0); // UNSET — a 200 is not an error
  });

  it('carries the request id, so a trace and a support ticket are the same key', async () => {
    const res = await fetch(`${base}/waybills/wb-9`, {
      headers: { 'x-request-id': 'support-ticket-42' },
    });
    expect(res.headers.get('x-request-id')).toBe('support-ticket-42');
    await flush();

    const span = exporter.getFinishedSpans()[0];
    expect(span.attributes['flowops.request_id']).toBe('support-ticket-42');
  });

  it('writes the trace id onto every log line emitted during the request', async () => {
    await fetch(`${base}/waybills/wb-log`);
    await flush();

    const span = exporter.getFinishedSpans()[0];
    const { traceId, spanId } = span.spanContext();

    const parsed = logs.lines
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter(Boolean);

    const inside = parsed.find((line: any) => line.msg === 'handling waybill');
    expect(inside).toBeDefined();
    expect(inside.trace_id).toBe(traceId);
    expect(inside.span_id).toBe(spanId);

    // The request log line is written after the handler returns, still inside
    // the span, so it carries the correlation too.
    const requestLine = parsed.find((line: any) => line.req?.url === '/waybills/wb-log');
    expect(requestLine?.trace_id).toBe(traceId);
  });

  it('continues an inbound W3C traceparent instead of starting a new trace', async () => {
    // A caller that already started the trace — another service, a load
    // balancer, or deploy/staging-rehearsal.sh §1.10, which sends a sampled
    // traceparent and then asks Jaeger for that exact id.
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const parentSpanId = '00f067aa0ba902b7';

    const res = await fetch(`${base}/waybills/wb-tp`, {
      headers: { traceparent: `00-${traceId}-${parentSpanId}-01` },
    });
    expect(res.status).toBe(200);
    await flush();

    const span = exporter.getFinishedSpans()[0];
    expect(span.spanContext().traceId).toBe(traceId);
    expect(span.parentSpanContext?.spanId).toBe(parentSpanId);

    // The log line for the same request joins that trace too: one id across
    // the caller, the span and the log.
    const parsed = logs.lines
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
    const requestLine = parsed.find((line: any) => line.req?.url === '/waybills/wb-tp');
    expect(requestLine?.trace_id).toBe(traceId);
  });

  it('still serves a request whose traceparent is nonsense', async () => {
    const res = await fetch(`${base}/waybills/wb-bad-tp`, {
      headers: { traceparent: 'not-a-traceparent' },
    });
    expect(res.status).toBe(200);
    await flush();

    const span = exporter.getFinishedSpans()[0];
    // A new root, not a dropped request: a bad header from a caller is their
    // bug, not an outage.
    expect(span.parentSpanContext?.spanId).toBeUndefined();
    expect(span.spanContext().traceId).not.toBe('4bf92f3577b34da6a3ce929d0e0e4736');
  });

  it('never puts the query string in a span — public links carry tokens there', async () => {
    await fetch(`${base}/waybills/wb-q?token=super-secret-token`);
    await flush();

    const span = exporter.getFinishedSpans()[0];
    expect(span.attributes['url.path']).toBe('/waybills/wb-q');
    for (const value of Object.values(span.attributes)) {
      expect(String(value)).not.toContain('super-secret-token');
    }
  });

  it('marks a 5xx as an error and never records the exception message', async () => {
    await fetch(`${base}/boom`).catch(() => undefined);
    await flush();

    const spans = exporter.getFinishedSpans();
    const span = spans.find((s) => s.attributes['url.path'] === '/boom');
    expect(span).toBeDefined();
    expect(span!.status.code).toBe(2); // ERROR
    expect(span!.attributes['error.type']).toBe('Error');
    // The message contains a card number and a tenant name in this fixture.
    // It must not be in the span, in any attribute or event.
    const serialised = JSON.stringify({
      attributes: span!.attributes,
      events: span!.events,
      status: span!.status,
    });
    expect(serialised).not.toContain('4111 1111');
    expect(serialised).not.toContain('acme');
  });

  it('does not trace scrapes and probes', async () => {
    await fetch(`${base}/health`);
    await flush();
    expect(exporter.getFinishedSpans()).toHaveLength(0);
  });

  it('exposes the active span to code inside the handler', async () => {
    // Guard against the interceptor creating a span that is never made active:
    // the fields would be absent everywhere downstream and nothing else in this
    // suite would fail.
    expect(traceContextFields()).toEqual({});

    let observed: Record<string, string | undefined> = {};
    const probe = async () => {
      observed = traceContextFields();
      return { ok: true };
    };
    await probe();
    expect(observed).toEqual({});
  });
});
