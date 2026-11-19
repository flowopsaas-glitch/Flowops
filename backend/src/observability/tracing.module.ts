import { Global, Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { TracingInterceptor } from './tracing.interceptor';

/**
 * HTTP tracing: one SERVER span per request, exported over OTLP when an
 * endpoint is configured.
 *
 * Kept separate from `MetricsModule` for the same reason the metrics module is
 * kept separate from the CLAW `ObservabilityModule`: the provider lifecycle is
 * different. Metrics are collected in-process and scraped; traces are pushed to
 * a collector and depend on a global tracer provider that may or may not exist.
 * Fusing them would make starting the API depend on an exporter being healthy.
 *
 * The interceptor is registered here — not in `main.ts` — so it is active in
 * every test that builds `AppModule`, and so a spec can import this module
 * alone and get real spans.
 *
 * With no OTLP endpoint configured the interceptor still runs, but
 * `@opentelemetry/api` hands back no-op spans: no allocation of consequence, no
 * network, and nothing to configure for a developer running the app locally.
 */
@Global()
@Module({
  providers: [{ provide: APP_INTERCEPTOR, useClass: TracingInterceptor }],
})
export class TracingModule {}
