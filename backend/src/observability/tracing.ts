import { propagation, trace } from '@opentelemetry/api';
import type { Tracer } from '@opentelemetry/api';
import {
  CompositePropagator,
  W3CBaggagePropagator,
  W3CTraceContextPropagator,
} from '@opentelemetry/core';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  ATTR_DEPLOYMENT_ENVIRONMENT,
  ATTR_SERVICE_NAME,
  ATTR_SERVICE_VERSION,
} from './tracing-attributes';
import {
  BatchSpanProcessor,
  ParentBasedSampler,
  TraceIdRatioBasedSampler,
} from '@opentelemetry/sdk-trace-base';
import type { SpanExporter } from '@opentelemetry/sdk-trace-base';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';

/**
 * Distributed tracing: the API emits OTLP spans that the collector forwards to
 * Jaeger.
 *
 * WHY MANUAL INSTRUMENTATION AND NOT `auto-instrumentations-node`
 *
 * Auto-instrumentation has to be loaded with `--require` *before* `http` is
 * imported, patches every module in the process, and names server spans after
 * the raw URL. `/api/v1/waybills/cm4x9f2a10000abcd1234efgh` is a span name per
 * waybill: the trace list becomes unsearchable and Jaeger's index grows without
 * bound — the same failure this codebase already documents for metric labels.
 *
 * The interceptor in `tracing.interceptor.ts` names the span with the
 * *registered route* instead, resolved by the same function the metrics
 * interceptor uses, so a trace and a metric time series for the same endpoint
 * carry the same label. One source of truth for route naming.
 *
 * OFF BY DEFAULT, AND CHEAP WHEN OFF
 *
 * No OTLP endpoint means no provider is registered, and `@opentelemetry/api`
 * returns no-op spans — the interceptor still runs but records nothing. That
 * keeps dev, CI and self-hosted installs without a collector working with no
 * configuration at all, and means a missing collector can never stop the API
 * from booting.
 *
 * SAMPLING
 *
 * Head-based, parent-respecting, ratio configured by
 * `OTEL_TRACES_SAMPLER_ARG`. Default is 1.0 outside production and 0.1 in
 * production: a self-hosted single-tenant deployment wants every request,
 * while a multi-tenant one cannot afford to store every request for the same
 * retention window. A parent-based sampler means that if a decision was already
 * made upstream (an inbound `traceparent`), this service honours it rather than
 * re-deciding and producing a broken trace.
 */

export interface TracingEnv {
  OTEL_EXPORTER_OTLP_ENDPOINT?: string;
  OTEL_SERVICE_NAME?: string;
  OTEL_TRACES_SAMPLER_ARG?: string;
  OTEL_SDK_DISABLED?: string;
  NODE_ENV?: string;
  APP_VERSION?: string;
}

/**
 * Read the tracing variables explicitly.
 *
 * A single cast of process.env would be shorter, but `compose-env-sweep.mjs`
 * derives the required allowlist from literal, per-key reads. A cast is
 * invisible to it, so these keys would silently stop being checked — and the
 * hole that guard exists to close is exactly "the value is in .env, looks
 * configured, and never reaches the container".
 */
export function readTracingEnv(): TracingEnv {
  return {
    OTEL_EXPORTER_OTLP_ENDPOINT: process.env.OTEL_EXPORTER_OTLP_ENDPOINT,
    OTEL_SERVICE_NAME: process.env.OTEL_SERVICE_NAME,
    OTEL_TRACES_SAMPLER_ARG: process.env.OTEL_TRACES_SAMPLER_ARG,
    OTEL_SDK_DISABLED: process.env.OTEL_SDK_DISABLED,
    NODE_ENV: process.env.NODE_ENV,
    APP_VERSION: process.env.APP_VERSION,
  };
}

export interface TracingConfig {
  enabled: boolean;
  /** Full OTLP/HTTP traces URL, or null when tracing is off. */
  tracesUrl: string | null;
  serviceName: string;
  sampleRatio: number;
  environment: string;
  version: string;
  /** Why tracing is off. Never a silent off. */
  disabledReason?: string;
}

/** Default service name; the collector, Jaeger and this default must agree. */
export const DEFAULT_SERVICE_NAME = 'flowops-api';

/**
 * Turn the environment into a decision.
 *
 * Pure and exported so the whole configuration surface can be asserted without
 * booting anything — including the two ways this silently breaks in practice:
 * an endpoint with a trailing slash (producing `//v1/traces`) and a sampler
 * argument of `0` or `abc` (producing zero spans with no error anywhere).
 */
export function buildTracingConfig(env: TracingEnv = readTracingEnv()): TracingConfig {
  const nodeEnv = env.NODE_ENV?.trim() || 'development';
  const base: Omit<TracingConfig, 'enabled' | 'tracesUrl' | 'disabledReason'> = {
    serviceName: env.OTEL_SERVICE_NAME?.trim() || DEFAULT_SERVICE_NAME,
    environment: nodeEnv,
    version: env.APP_VERSION?.trim() || 'unknown',
    sampleRatio: defaultSampleRatio(nodeEnv),
  };

  if (env.OTEL_SDK_DISABLED?.trim() === 'true') {
    return { ...base, enabled: false, tracesUrl: null, disabledReason: 'OTEL_SDK_DISABLED=true' };
  }

  const endpoint = (env.OTEL_EXPORTER_OTLP_ENDPOINT ?? '').trim();
  if (!endpoint) {
    return {
      ...base,
      enabled: false,
      tracesUrl: null,
      disabledReason: 'OTEL_EXPORTER_OTLP_ENDPOINT is not set',
    };
  }

  return {
    ...base,
    enabled: true,
    tracesUrl: tracesUrlFor(endpoint),
    sampleRatio: parseSampleRatio(env.OTEL_TRACES_SAMPLER_ARG, base.sampleRatio),
  };
}

/**
 * `http://otel-collector:4318` → `http://otel-collector:4318/v1/traces`.
 *
 * Accepting both shapes matters: the OTel spec calls the variable a base
 * endpoint, operators routinely paste the signal URL, and a double slash or a
 * missing path both fail in a way that looks like "the collector is down".
 */
export function tracesUrlFor(endpoint: string): string {
  const trimmed = endpoint.trim().replace(/\/+$/, '');
  return trimmed.endsWith('/v1/traces') ? trimmed : `${trimmed}/v1/traces`;
}

/** Production samples a tenth by default; everything else wants every request. */
function defaultSampleRatio(nodeEnv: string): number {
  return nodeEnv === 'production' ? 0.1 : 1;
}

/**
 * Parse `OTEL_TRACES_SAMPLER_ARG`, clamping to [0,1].
 *
 * A valueless, malformed or out-of-range argument falls back to the default
 * rather than becoming 0 — a typo in a deployment variable must not silently
 * turn tracing off, which is indistinguishable from "no traffic".
 */
export function parseSampleRatio(raw: string | undefined, fallback: number): number {
  const value = (raw ?? '').trim();
  if (!value) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  if (parsed < 0) return 0;
  if (parsed > 1) return 1;
  return parsed;
}

interface TracingState {
  provider: NodeTracerProvider | null;
  /** False when a provider already existed and we only attached a processor. */
  owned: boolean;
  config: TracingConfig | null;
}

const state: TracingState = { provider: null, owned: false, config: null };

/**
 * Start the tracer provider.
 *
 * COMPOSING WITH SENTRY
 *
 * `@sentry/node` v10 is itself OpenTelemetry-based and will attach to an
 * existing global provider — but only if one is registered first. Bootstrap
 * therefore calls this BEFORE `initSentry()`. If something else won the race
 * and a provider is already registered, we do not clobber it: the span
 * processor is pushed onto the existing provider, which is exactly what Sentry
 * does in the same situation. Two providers fighting over the global would lose
 * one exporter's spans entirely, silently.
 *
 * Returns the handle the caller must shut down, or null when tracing is off.
 */
export function startTracing(
  config: TracingConfig = buildTracingConfig(),
  exporterOverride?: SpanExporter,
): { provider: NodeTracerProvider; owned: boolean } | null {
  if (!config.enabled || !config.tracesUrl) {
    state.config = config;
    return null;
  }

  const exporter = exporterOverride ?? new OTLPTraceExporter({ url: config.tracesUrl });
  const processor = new BatchSpanProcessor(exporter);

  const existing = existingProvider();
  if (existing && Array.isArray(existing._activeSpanProcessor?._spanProcessors)) {
    existing._activeSpanProcessor._spanProcessors.push(processor);
    state.config = config;
    state.provider = existing as NodeTracerProvider;
    state.owned = false;
    return { provider: existing as NodeTracerProvider, owned: false };
  }

  const provider = new NodeTracerProvider({
    resource: resourceFromAttributes({
      [ATTR_SERVICE_NAME]: config.serviceName,
      [ATTR_SERVICE_VERSION]: config.version,
      [ATTR_DEPLOYMENT_ENVIRONMENT]: config.environment,
    }),
    sampler: new ParentBasedSampler({
      root: new TraceIdRatioBasedSampler(config.sampleRatio),
    }),
    spanProcessors: [processor],
  });

  provider.register();

  // W3C trace context is what every proxy, collector and Jaeger actually
  // understand. Baggage is included so a future caller can pass non-identity
  // metadata through; credentials must never go in it.
  propagation.setGlobalPropagator(
    new CompositePropagator({
      propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()],
    }),
  );

  state.provider = provider;
  state.owned = true;
  state.config = config;
  return { provider, owned: true };
}

/** Tear down on SIGTERM so buffered spans are not lost on every deploy. */
export async function shutdownTracing(): Promise<void> {
  const provider = state.provider;
  state.provider = null;
  state.owned = false;
  if (!provider) return;
  try {
    await provider.shutdown();
  } catch {
    /* a failed flush must never block process exit */
  }
}

/** True when a provider is registered and recording. Used by health/introspection. */
export function isTracingEnabled(): boolean {
  return state.provider !== null;
}

/** The last applied configuration, or null before `startTracing` ran. */
export function tracingConfig(): TracingConfig | null {
  return state.config;
}

/**
 * The global provider, only when something has actually registered one.
 *
 * `trace.getTracerProvider()` returns a ProxyTracerProvider until a real
 * provider is registered, and that proxy is truthy — checking it naively
 * reports "a provider exists" in a bare process.
 */
function existingProvider(): Record<string, any> | null {
  const current: any = trace.getTracerProvider();
  const delegate = typeof current?.getDelegate === 'function' ? current.getDelegate() : current;
  return delegate && delegate !== current ? delegate : null;
}

/**
 * `trace_id` + `span_id` for the active span, or an empty object.
 *
 * Consumed by the pino `mixin` so every log line written while a request is in
 * flight carries the identifiers Jaeger indexes by. That is the whole point of
 * tracing next to logging: from a log line, jump straight to the trace; from a
 * slow trace, jump straight to its logs. The all-zero trace id is what a
 * non-recording (sampled-out or no-op) span returns, and it must not be written
 * as if it were real — a search for it returns every unsampled request.
 */
export function traceContextFields(): { trace_id?: string; span_id?: string } {
  const spanContext = trace.getActiveSpan()?.spanContext();
  if (!spanContext) return {};
  if (!spanContext.traceId || /^0+$/.test(spanContext.traceId)) return {};
  return { trace_id: spanContext.traceId, span_id: spanContext.spanId };
}

/** The tracer used by the interceptor. No-op when tracing is off. */
export function getTracer(version?: string): Tracer {
  return trace.getTracer('flowops-api', version ?? state.config?.version ?? 'unknown');
}

/** Test-only: forget the previous provider so specs can start fresh. */
export function __resetTracingForTests(): void {
  state.provider = null;
  state.owned = false;
  state.config = null;
}
