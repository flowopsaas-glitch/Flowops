import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { Observable, throwError } from 'rxjs';
import { catchError, finalize, tap } from 'rxjs/operators';
import { MetricsService } from './metrics.service';

/**
 * Records every HTTP request as a counter and a latency histogram.
 *
 * ROUTE NORMALISATION IS THE WHOLE PROBLEM
 *
 * `route` must be the registered pattern (`/api/v1/waybills/:id`), not the URL
 * that was called. Labelling with `/api/v1/waybills/cm4x…` creates one time
 * series per waybill: roughly 250k series on a busy month, which is how a
 * metrics endpoint takes down the monitoring stack it was added to protect.
 *
 * Express resolves `req.route` only once the request has matched a handler, so
 * this reads it at completion time, not at entry. If it is still absent (a 404,
 * or a route registered outside the Express router) the path is normalised by
 * replacing id-shaped segments with `:id`. The normaliser is intentionally
 * conservative: a false `:id` collapses two real routes into one series, which
 * loses detail; a missed id creates unbounded series, which loses everything.
 */
@Injectable()
export class MetricsInterceptor implements NestInterceptor {
  constructor(private readonly metrics: MetricsService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    // WebSocket/socket.io and cron-triggered contexts have no HTTP response.
    if (context.getType() !== 'http') return next.handle();

    const http = context.switchToHttp();
    const request = http.getRequest();
    const response = http.getResponse();

    const method: string = request?.method ?? 'UNKNOWN';
    const rawPath: string = request?.originalUrl?.split('?')[0] ?? request?.url ?? '';

    // Scrapes and probes are excluded from HTTP metrics: including them makes
    // the busiest "route" in every dashboard the monitoring system itself, and
    // a scrape every 15s would dominate the request counters.
    if (isInstrumentationPath(rawPath)) return next.handle();

    const startedAt = process.hrtime.bigint();
    this.metrics.incInFlight();

    const record = (status: number) => {
      const seconds = Number(process.hrtime.bigint() - startedAt) / 1e9;
      this.metrics.observeHttp({
        method,
        route: resolveRouteLabel(request, rawPath),
        status,
        durationSeconds: seconds,
      });
    };

    return next.handle().pipe(
      tap(() => record(response?.statusCode ?? 200)),
      catchError((err) => {
        // An exception filter sets the final status AFTER the interceptor
        // unwinds, so the filter's own status is usually not on the response
        // yet. Reading the exception's status is what keeps 4xx/5xx accurate
        // instead of recording every error as a 200.
        record(errorStatus(err) ?? response?.statusCode ?? 500);
        return throwError(() => err);
      }),
      finalize(() => this.metrics.decInFlight()),
    );
  }
}

/** Paths that are infrastructure, not product traffic. */
export function isInstrumentationPath(path: string): boolean {
  if (!path) return false;
  const clean = path.split('?')[0];
  return (
    clean === '/metrics' ||
    clean === '/health' ||
    clean === '/api/v1/health' ||
    clean.startsWith('/docs')
  );
}

/**
 * `/api/v1/waybills/cm4x9f2a10000abcd1234efgh`
 *   → `/api/v1/waybills/:id`
 *
 * Uses the registered route when Express has one, and only falls back to
 * pattern-matching when it does not.
 */
export function resolveRouteLabel(request: any, rawPath: string): string {
  const registered = request?.route?.path;
  if (typeof registered === 'string' && registered.length > 0) {
    // Nest binds the global prefix into the Express router, so `route.path`
    // already carries it. `baseUrl` is prepended only if it is missing, which
    // happens for routers mounted under a sub-path.
    const base: string = request?.baseUrl ?? '';
    return base && !registered.startsWith(base) ? `${base}${registered}` : registered;
  }
  return normalizePath(rawPath);
}

/** Collapse id-shaped segments. Anything that cannot be a static segment is an id. */
export function normalizePath(path: string): string {
  if (!path) return '/';
  const segments = path.split('/');
  const out = segments.map((segment) => {
    if (segment === '') return segment;
    if (isIdLike(segment)) return ':id';
    return segment;
  });
  // Unmatched request paths are infinite in number; bucket every one of them
  // into a single label instead of creating a series per scanner probe.
  return out.join('/');
}

function isIdLike(segment: string): boolean {
  return (
    // UUID v4 and friends
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(segment) ||
    // cuid / cuid2 (what Prisma's @default(cuid()) produces)
    /^c[a-z0-9]{20,}$/.test(segment) ||
    // Pure numeric ids: waybill numbers, invoice ids, page numbers in a path
    /^\d+$/.test(segment) ||
    // Mongo-style / hex ids of length >= 16
    /^[0-9a-f]{16,}$/i.test(segment)
  );
}

function errorStatus(err: any): number | undefined {
  const status = err?.getStatus?.() ?? err?.status ?? err?.statusCode;
  return typeof status === 'number' && status >= 100 && status <= 599 ? status : undefined;
}
