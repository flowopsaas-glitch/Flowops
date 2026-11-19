import {
  buildTracingConfig,
  parseSampleRatio,
  tracesUrlFor,
  traceContextFields,
  isTracingEnabled,
  DEFAULT_SERVICE_NAME,
} from './tracing';

/**
 * The configuration surface, pinned.
 *
 * Every case here is a failure that would be invisible in production: tracing
 * that never turns on, tracing that turns itself off on a typo, or spans that
 * land on a URL the collector answers with 404 while the API logs "Tracing ON".
 */
describe('tracing configuration', () => {
  it('is off, with a reason, when no collector is configured', () => {
    const config = buildTracingConfig({ NODE_ENV: 'production' });
    expect(config.enabled).toBe(false);
    expect(config.tracesUrl).toBeNull();
    expect(config.disabledReason).toContain('OTEL_EXPORTER_OTLP_ENDPOINT');
  });

  it('honours the standard kill switch, even when an endpoint is set', () => {
    const config = buildTracingConfig({
      OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4318',
      OTEL_SDK_DISABLED: 'true',
    });
    expect(config.enabled).toBe(false);
    expect(config.disabledReason).toBe('OTEL_SDK_DISABLED=true');
  });

  it('builds the signal URL from a base endpoint', () => {
    const config = buildTracingConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4318' });
    expect(config.enabled).toBe(true);
    expect(config.tracesUrl).toBe('http://collector:4318/v1/traces');
  });

  it('does not double the path or the slash when given a full signal URL', () => {
    expect(tracesUrlFor('http://collector:4318/v1/traces')).toBe('http://collector:4318/v1/traces');
    expect(tracesUrlFor('http://collector:4318/')).toBe('http://collector:4318/v1/traces');
    expect(tracesUrlFor('  http://collector:4318//  ')).toBe('http://collector:4318/v1/traces');
  });

  it('names the service, defaulting to the name the collector and Jaeger expect', () => {
    expect(buildTracingConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://c:4318' }).serviceName).toBe(
      DEFAULT_SERVICE_NAME,
    );
    expect(
      buildTracingConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://c:4318', OTEL_SERVICE_NAME: 'api' })
        .serviceName,
    ).toBe('api');
  });

  it('samples everything outside production and a tenth inside it', () => {
    expect(buildTracingConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://c:4318' }).sampleRatio).toBe(1);
    expect(
      buildTracingConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://c:4318', NODE_ENV: 'production' })
        .sampleRatio,
    ).toBe(0.1);
  });

  it('reads an explicit sample ratio, clamped to [0,1]', () => {
    const ratio = (arg: string) =>
      buildTracingConfig({
        OTEL_EXPORTER_OTLP_ENDPOINT: 'http://c:4318',
        OTEL_TRACES_SAMPLER_ARG: arg,
      }).sampleRatio;

    expect(ratio('0.25')).toBe(0.25);
    expect(ratio('1')).toBe(1);
    expect(ratio('0')).toBe(0);
    expect(ratio('5')).toBe(1);
    expect(ratio('-2')).toBe(0);
  });

  it('falls back rather than turning tracing off on a malformed ratio', () => {
    // A typo must not be indistinguishable from "no traffic".
    expect(parseSampleRatio('abc', 0.1)).toBe(0.1);
    expect(parseSampleRatio('', 0.1)).toBe(0.1);
    expect(parseSampleRatio(undefined, 0.1)).toBe(0.1);
  });

  it('is not enabled before anything registers a provider', () => {
    expect(isTracingEnabled()).toBe(false);
  });
});

describe('trace context for log correlation', () => {
  it('returns nothing when no span is active', () => {
    // The all-zero ids would make every unsampled request look identical.
    expect(traceContextFields()).toEqual({});
  });
});
