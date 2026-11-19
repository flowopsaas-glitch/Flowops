import { randomUUID } from 'crypto';
import type { Params } from 'nestjs-pino';
import { traceContextFields } from './tracing';

/**
 * Structured (JSON) logging with a request id on every line.
 *
 * WHY THIS EXISTS
 *
 * Until now every log line was Nest's default text format:
 *
 *   [Nest] 1234 - 11/19/2026, 2:33:15 PM   ERROR [WebhooksService] ...
 *
 * That has three problems in production, and the third is the one that hurts:
 *
 *   1. It cannot be filtered by level, route or tenant without regex.
 *   2. It is not machine-parseable, so a log shipper has to guess.
 *   3. There is NO request id. When a tenant reports "the invoice didn't save at
 *      10:04", there is no key that ties the HTTP request, the guard decision,
 *      the Prisma error and the outbox enqueue together. You get to grep by
 *      timestamp and hope. This adds one id, echoed in the `x-request-id`
 *      response header, so a support ticket can carry the identifier and the
 *      operator can retrieve every line for that request.
 *
 * REDACTION IS NOT OPTIONAL
 *
 * The default pino-http serializer includes request headers. That means
 * `authorization: Bearer <token>` and `cookie: <session>` would be written to
 * disk on every single request — a credential leak performed by the act of
 * adding observability. Every credential-bearing field is censored here, and
 * the redaction list is exported so a test can assert it stays intact.
 *
 * EXISTING LOG CALLS KEEP WORKING
 *
 * `app.useLogger(app.get(Logger))` re-points Nest's Logger at pino, so all
 * 1,000+ `new Logger(X).log(...)` calls in this codebase become structured
 * lines with the current request id automatically. Nothing had to be rewritten.
 */

/**
 * Header and body paths that must never appear in a log line.
 *
 * Deliberately over-broad: censoring a field that turned out to be harmless
 * costs a little debugging detail, while missing one costs a credential.
 */
export const REDACTED_PATHS: string[] = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-api-key"]',
  'req.headers["x-flowops-signature"]',
  'req.headers["x-paystack-signature"]',
  'req.headers["cf-access-jwt-assertion"]',
  'req.headers["set-cookie"]',
  'res.headers["set-cookie"]',
  // Auth + secret-bearing bodies (login, PIN, integration credentials).
  'req.body.password',
  'req.body.pin',
  'req.body.newPassword',
  'req.body.currentPassword',
  'req.body.refreshToken',
  'req.body.token',
  'req.body.secret',
  'req.body.apiKey',
  'req.body.privateKey',
  'req.body.clientSecret',
  // Wildcards for nested credential shapes.
  '*.password',
  '*.pin',
  '*.secret',
  '*.apiKey',
  '*.accessToken',
  '*.refreshToken',
  '*.clientSecret',
  '*.privateKey',
];

/** Paths whose access logs are pure noise: probes and scrapes fire constantly. */
export const SILENT_PATHS = ['/health', '/api/v1/health', '/metrics'];

export interface LoggingEnv {
  NODE_ENV?: string;
  LOG_LEVEL?: string;
  /** Set to 'true' to force pretty output in production (e.g. a demo). */
  LOG_PRETTY?: string;
}

/**
 * Build the `LoggerModule.forRoot()` options.
 *
 * Exported and pure so the behaviour can be asserted without booting an app:
 * redaction, request-id propagation and the silence list are all decided here.
 */
export function buildLoggerParams(env: LoggingEnv = process.env as LoggingEnv): Params {
  const nodeEnv = env.NODE_ENV ?? 'development';
  const isProduction = nodeEnv === 'production';
  const level = env.LOG_LEVEL?.trim() || 'info';

  // Pretty output is a developer convenience and a production liability (ANSI
  // escapes around every field make logs unparseable). It is on by default only
  // outside production, and opt-in even there.
  const pretty = env.LOG_PRETTY === 'true' || (env.LOG_PRETTY !== 'false' && !isProduction);

  return {
    pinoHttp: {
      level,

      /**
       * Correlation id. An inbound `x-request-id` (set by the load balancer or
       * a previous hop) is honoured so a trace survives the proxy; otherwise we
       * mint one. The response always carries the id that was actually used,
       * so support can quote it back.
       */
      genReqId: (req: any, res: any) => {
        const inbound = req.headers?.['x-request-id'];
        const existing = Array.isArray(inbound) ? inbound[0] : inbound;
        const id =
          typeof existing === 'string' && existing.trim().length > 0 && existing.length <= 200
            ? existing.trim()
            : randomUUID();
        try {
          res.setHeader('x-request-id', id);
        } catch {
          /* headers already sent — the id still makes it into the log line */
        }
        return id;
      },

      /**
       * Trace correlation. When a request is being traced, every log line
       * written during it carries the trace id and span id, so a slow trace in
       * Jaeger and the log lines for the same request are one query apart
       * instead of two systems and a timestamp guess.
       *
       * Nothing is added when tracing is off or the span was sampled out:
       * `traceContextFields()` returns nothing rather than the all-zero ids,
       * which would make every unsampled request look identical in a search. A
       * mixin runs per line, so this stays a cheap property read.
       */
      mixin: () => traceContextFields(),

      redact: {
        paths: REDACTED_PATHS,
        censor: '[redacted]',
        remove: false,
      },

      /**
       * Probes and scrapes are not user activity. Logging them at info would
       * mean three lines every few seconds from infrastructure alone, which is
       * how a log budget gets consumed by health checks.
       */
      autoLogging: {
        ignore: (req: any) => SILENT_PATHS.includes(String(req?.url ?? '').split('?')[0]),
      },

      /**
       * Automatic request/response logs are one line each, but the default
       * message ("request completed") carries no outcome. These serializers
       * keep the line to the fields someone would actually query on, and
       * annotate it with the level that matches the status.
       */
      customSuccessMessage: (req: any, res: any) =>
        `${req.method} ${String(req.url ?? '').split('?')[0]} ${res.statusCode}`,
      customErrorMessage: (req: any, res: any, err: any) =>
        `${req.method} ${String(req.url ?? '').split('?')[0]} ${res.statusCode} — ${err?.message ?? 'error'}`,

      // 5xx is an error, 4xx is a warning (a client's mistake is still worth
      // seeing in aggregate), everything else is noise at info level.
      customLogLevel: (_req: any, res: any, err: any) => {
        if (err || res.statusCode >= 500) return 'error';
        if (res.statusCode >= 400) return 'warn';
        return 'info';
      },

      serializers: {
        req: (req: any) => ({
          id: req.id,
          method: req.method,
          url: String(req.url ?? '').split('?')[0],
          // Query strings routinely carry tokens (`?token=…` on public links),
          // so the query is not logged at all.
          remoteAddress: req.remoteAddress,
        }),
        res: (res: any) => ({ statusCode: res.statusCode }),
      },

      transport: pretty
        ? {
            target: 'pino-pretty',
            options: { singleLine: true, translateTime: 'SYS:HH:MM:ss', ignore: 'pid,hostname' },
          }
        : undefined,
    },
  };
}
