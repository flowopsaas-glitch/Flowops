import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { context, propagation, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import { Observable } from 'rxjs';
import { getTracer } from './tracing';
import { isInstrumentationPath, normalizePath, resolveRouteLabel } from './metrics.interceptor';

/**
 * One SERVER span per HTTP request.
 *
 * ROUTE NAMING IS SHARED WITH METRICS
 *
 * The span starts under a best-effort name and is renamed at completion with the
 * registered route, using `resolveRouteLabel` — the same function behind the
 * `route` label on `flowops_http_requests_total`. A trace for a slow endpoint
 * and the metric series for that endpoint therefore carry the same name, which
 * is what makes "this p99 is bad → show me a slow one" a two-click path instead
 * of a grep. Naming with the raw URL would turn Jaeger into a per-waybill index,
 * the same cardinality trap the metrics layer documents.
 *
 * WHY THE OBSERVABLE IS WRAPPED BY HAND
 *
 * The span has to be the ACTIVE span while the handler runs, or every log line
 * inside the request is missing its trace id and the correlation this exists to
 * provide is absent. Nest subscribes to the returned observable after
 * `intercept()` returns, so wrapping only the construction of the chain loses
 * the async context. Creating a fresh Observable and subscribing to the
 * downstream handler *inside* `context.with(...)` is what keeps the span active
 * for the whole handler, including its `await` continuations.
 *
 * WHAT IS DELIBERATELY NOT RECORDED
 *
 * No exception message, no stack, no query string, no request body, no headers.
 * A span is stored in the tracing backend with the same retention as any other
 * trace and is readable by anyone with Jaeger access; exception messages on this
 * API embed ids, amounts and sometimes user input, and a public tracking URL
 * carries `?token=…`. The span carries `error.type` (the exception class) and a
 * status, and the trace id is enough to pull the redacted log line for the
 * detail. Recording the message would leak into a store with weaker controls
 * than the log pipeline's for one field of convenience.
 */
@Injectable()
export class TracingInterceptor implements NestInterceptor {
  intercept(exec: ExecutionContext, next: CallHandler): Observable<unknown> {
    // WebSocket/socket.io and cron-triggered contexts have no HTTP exchange.
    if (exec.getType() !== 'http') return next.handle();

    const http = exec.switchToHttp();
    const request = http.getRequest();
    const response = http.getResponse();

    const method: string = request?.method ?? 'UNKNOWN';
    // The query string is dropped before it reaches a span attribute: public
    // tracking links carry `?token=…` and this value is stored, indexed and
    // shown in a UI.
    const rawPath: string = request?.originalUrl?.split('?')[0] ?? request?.url ?? '';

    // Scrapes and probes are not user traffic. A span every 15 seconds from
    // Prometheus would bury real requests in the trace list.
    if (isInstrumentationPath(rawPath)) return next.handle();

    const attributes: Record<string, string | number> = {
      'http.request.method': method,
      'url.path': rawPath,
    };
    if (request?.id) attributes['flowops.request_id'] = String(request.id);
    if (request?.ip) attributes['client.address'] = String(request.ip);
    if (typeof request?.headers?.host === 'string') {
      attributes['server.address'] = request.headers.host;
    }

    /**
     * Continue an inbound W3C trace, or start a new one.
     *
     * `propagation.extract` reads the `traceparent` header with the global
     * W3CTraceContextPropagator (tracing.ts installs it) and returns a context
     * carrying that span. Without it every hop started a fresh root trace: the
     * frontend's span and the API's span for one click were two unrelated
     * traces, and a caller that passed a traceparent — a load balancer, another
     * service, the rehearsal's trace check — was silently ignored.
     *
     * This is what `tracing.ts` already promised in its comment about the
     * parent-based sampler honouring a decision made upstream. The sampler was
     * parent-based; nothing ever handed it a parent.
     */
    const parent = propagation.extract(context.active(), request?.headers ?? {});
    const span = getTracer().startSpan(
      `${method} ${normalizePath(rawPath)}`,
      { kind: SpanKind.SERVER, attributes },
      parent,
    );

    let finished = false;
    const finish = (error?: unknown) => {
      if (finished) return;
      finished = true;

      const route = resolveRouteLabel(request, rawPath);
      span.setAttribute('http.route', route);
      span.updateName(`${method} ${route}`);

      const status = error
        ? httpStatusOf(error) ?? response?.statusCode ?? 500
        : response?.statusCode ?? 200;
      span.setAttribute('http.response.status_code', status);

      if (error || status >= 500) {
        span.setStatus({ code: SpanStatusCode.ERROR });
        const type = errorTypeOf(error);
        if (type) span.setAttribute('error.type', type);
      }
      span.end();
    };

    return new Observable<unknown>((subscriber) => {
      let inner: { unsubscribe(): void } | undefined;

      // Subscribe inside the context so the handler — and everything it awaits
      // — sees this span as active.
      // setSpan under the EXTRACTED parent, not context.active(): the handler
      // must inherit the caller's baggage as well as the span.
      const unsubscribeInner = context.with(trace.setSpan(parent, span), () => {
        inner = next.handle().subscribe({
          next: (value) => subscriber.next(value),
          error: (err) => {
            finish(err);
            subscriber.error(err);
          },
          complete: () => {
            finish();
            subscriber.complete();
          },
        });
        return () => inner?.unsubscribe();
      });

      return () => {
        unsubscribeInner?.();
        // Covers early unsubscribe (client disconnect) so a span is never left
        // open — an unfinished span never reaches the exporter at all.
        finish();
      };
    });
  }
}

/** Nest's HttpException exposes getStatus(); bare errors carry status/statusCode. */
function httpStatusOf(error: unknown): number | undefined {
  const err = error as any;
  const status = err?.getStatus?.() ?? err?.status ?? err?.statusCode;
  return typeof status === 'number' && status >= 100 && status <= 599 ? status : undefined;
}

/**
 * The exception CLASS, never its message.
 *
 * Sanitised to a bare identifier so nothing that looks like a message or a
 * value can slip into the attribute.
 */
function errorTypeOf(error: unknown): string | undefined {
  if (!error) return undefined;
  const err = error as any;
  const raw = err?.constructor?.name ?? err?.name;
  if (typeof raw !== 'string') return 'Error';
  return /^[A-Za-z_$][\w.$]{0,119}$/.test(raw) ? raw : 'Error';
}
