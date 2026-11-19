import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import {
  buildTracingConfig,
  classifyProvider,
  getTracer,
  shutdownTracing,
  startTracing,
} from './tracing';

/**
 * Composition with whatever already owns the global tracer provider.
 *
 * `@sentry/node` v10 is OpenTelemetry-based and attaches its span processor to
 * an existing provider. If this module registered a second provider, the global
 * would be taken from Sentry and one of the two exporters would silently
 * receive nothing — the symptom is an empty dashboard, not an error.
 *
 * The classification cases are tested through a pure function because the
 * global provider cannot be unset: once a spec registers one, every later spec
 * in the file sees it. Testing the decision directly is honest; testing it
 * through globals would be theatre.
 */
const config = () =>
  buildTracingConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4318', NODE_ENV: 'test' });

describe('provider classification', () => {
  it('treats the shared no-op delegate as "nothing registered"', () => {
    // This is the trap: `getDelegate()` returns a truthy NoopTracerProvider on a
    // clean process. Reading that as "someone owns tracing" turns tracing off
    // entirely while still reporting "Tracing ON".
    const noop = { constructor: { name: 'NoopTracerProvider' } };
    expect(classifyProvider(noop)).toEqual({ kind: 'none' });
    expect(classifyProvider(undefined)).toEqual({ kind: 'none' });
  });

  it('recognises an SDK provider as composable', () => {
    const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(new InMemorySpanExporter())] });
    expect(classifyProvider(provider).kind).toBe('composable');
  });

  it('refuses to claim a provider it cannot add to', () => {
    expect(classifyProvider({ getTracer: () => undefined }).kind).toBe('foreign');
  });
});

describe('tracer provider composition', () => {
  it('composes onto the host provider and leaves it alive on shutdown', async () => {
    const theirs = new InMemorySpanExporter();
    const host = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(theirs)] });
    host.register();

    const ours = new InMemorySpanExporter();
    const handle = startTracing(config(), ours);

    expect(handle).not.toBeNull();
    expect(handle!.owned).toBe(false);

    getTracer().startSpan('composition-probe').end();
    // Ours batches; the host flushes every processor it holds.
    await handle!.provider.forceFlush();

    // Both exporters see the span: composed with, not seized.
    expect(theirs.getFinishedSpans().map((s) => s.name)).toContain('composition-probe');
    expect(ours.getFinishedSpans().map((s) => s.name)).toContain('composition-probe');

    await shutdownTracing();

    // The host must still record. Shutting its provider down on every deploy
    // would take tracing away from the library that owns it.
    getTracer().startSpan('after-shutdown').end();
    expect(theirs.getFinishedSpans().map((s) => s.name)).toContain('after-shutdown');
  });
});
