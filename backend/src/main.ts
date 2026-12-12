import { NestFactory } from '@nestjs/core';
import { ValidationPipe, Logger } from '@nestjs/common';
import { NestExpressApplication } from '@nestjs/platform-express';
import { ConfigService } from '@nestjs/config';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import * as compression from 'compression';
import * as cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { AppModule } from './app.module';
import { GLOBAL_PREFIX_EXCLUDE } from './common/health/health-routes';
import { HttpExceptionFilter } from './common/filters/http-exception.filter';
import { TransformInterceptor } from './common/interceptors/transform.interceptor';
import { initSentry } from './common/sentry';
import { startTracing, shutdownTracing, tracingConfig } from './observability/tracing';
import { Logger as PinoLogger } from 'nestjs-pino';
import { multipartAggregateLimitMiddleware } from './common/middleware/multipart-aggregate-limit.middleware';
import { HTTP_BOOTSTRAP_OPTIONS } from './common/http-bootstrap-options';
import {
  MIN_CREDENTIAL_LENGTH,
  productionSecretRejection,
  weakCredentialReason,
} from './common/security/placeholder-secret.util';
import { CORS_ALLOWED_HEADERS } from './common/cors-allowed-headers';

async function bootstrap() {
  // Tracing FIRST, error tracking second. @sentry/node v10 is OpenTelemetry
  // based: when a tracer provider is already registered it attaches to it
  // instead of creating its own. Registering ours first is what keeps one
  // provider in the process — two would each export their own spans and both
  // backends would show half a system, silently.
  //
  // With no OTLP endpoint this is a no-op: no provider, no exporter, no
  // network, and the API still boots.
  const tracing = startTracing();

  // Initialise error tracking before anything else so early failures are caught.
  initSentry();

  // bufferLogs holds every line emitted during module init until the pino
  // logger is installed below, so startup errors are structured like all the
  // rest instead of vanishing or arriving in two different formats.
  // rawBody: keeps the exact request bytes for webhook signature checks. See
  // common/http-bootstrap-options.ts.
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    ...HTTP_BOOTSTRAP_OPTIONS,
  });

  // Re-point Nest's Logger at pino. Every existing `new Logger(X).log(...)` in
  // the codebase becomes a JSON line carrying the current request id — no call
  // site had to change. See observability/logging.ts for redaction.
  app.useLogger(app.get(PinoLogger));

  // Trust the FULL internal proxy chain (Cloudflare tunnel -> nginx -> Docker
  // bridge) so req.ip reflects the real forwarded client address — needed for
  // accurate rate-limit tracking, login-IP audit and tenant presence geo.
  //
  // `trust proxy: 1` only strips ONE hop, which in this stack lands on the
  // Docker gateway (172.18.0.x) instead of the client. Trusting loopback +
  // private ranges makes Express walk back through every internal hop to the
  // first PUBLIC address in X-Forwarded-For — which can't be spoofed by the
  // client because everything in front of the app is our own trusted infra.
  app.set('trust proxy', ['loopback', 'linklocal', 'uniquelocal']);

  const config = app.get(ConfigService);

  // ── Security: validate secrets at startup ────────────────────────────
  const jwtSecret = config.get<string>('JWT_SECRET', '');
  const jwtRefreshSecret = config.get<string>('JWT_REFRESH_SECRET', '');

  if (!jwtSecret) {
    Logger.error('JWT_SECRET is not set — refusing to start', 'Bootstrap');
    process.exit(1);
  }
  if (!jwtRefreshSecret) {
    Logger.error('JWT_REFRESH_SECRET is not set — refusing to start', 'Bootstrap');
    process.exit(1);
  }
  if (jwtSecret === jwtRefreshSecret) {
    Logger.error(
      'JWT_SECRET and JWT_REFRESH_SECRET must be different values. ' +
      'A shared secret means a stolen access token can also forge refresh tokens. ' +
      'Generate a new secret with: openssl rand -hex 32',
      'Bootstrap',
    );
    process.exit(1);
  }

  // ── Security: the secrets above must be REAL, not merely present ──────
  //
  // The checks above ask whether a secret exists and whether the two differ.
  // They pass happily on `JWT_SECRET=CHANGE_ME_RUN_COMMAND_ABOVE`, which is the
  // literal value published in this repo's .env.production.example,
  // .env.example, .env.selfhosted.example and deploy/.env.production. Booted on
  // those, the API signs real access tokens with a string anyone can read in a
  // public repository — and then verify tokens it never should have trusted.
  //
  // This runs BEFORE app.listen(). Nest runs onModuleInit inside init(), and
  // listen() is the only caller of init(), so at this point nothing has touched
  // the database — in particular AuthModule's owner seeding has not run.
  // Refusing here means the account is never created, rather than being created
  // and then argued about.
  const nodeEnvForSecrets = config.get<string>('NODE_ENV', 'development');

  const isProductionForSecrets = nodeEnvForSecrets.toLowerCase() === 'production';

  // A placeholder is fatal in production and merely LOUD everywhere else.
  //
  // Exiting in development would break `cp .env.example .env && npm run
  // start:dev`, which is the documented local path and does not ship anything.
  // Staying silent there is worse: a developer running with JWT_SECRET=
  // CHANGE_ME_... has an API whose tokens anyone can forge, and would find out
  // from a customer rather than from boot. So: refuse in production, warn
  // loudly everywhere else, and never quietly do either.
  const jwtRejection = productionSecretRejection(jwtSecret, nodeEnvForSecrets);
  if (jwtRejection) {
    const detail =
      `JWT_SECRET ${jwtRejection}. Access tokens signed with this value can be ` +
      'forged by anyone who has it, and it is not a secret.';
    if (isProductionForSecrets) {
      Logger.error(
        `${detail} Refusing to start. Generate a real secret with: openssl rand -hex 32`,
        'Bootstrap',
      );
      process.exit(1);
    }
    Logger.warn(
      `${detail} Continuing because NODE_ENV is not production — this must never ` +
        'be exposed.',
      'Bootstrap',
    );
  }

  const refreshRejection = productionSecretRejection(jwtRefreshSecret, nodeEnvForSecrets);
  if (refreshRejection) {
    const detail =
      `JWT_REFRESH_SECRET ${refreshRejection}. Refresh tokens signed with this ` +
      'value can be forged.';
    if (isProductionForSecrets) {
      Logger.error(
        `${detail} Refusing to start. Generate a DIFFERENT real secret with: ` +
          'openssl rand -hex 32',
        'Bootstrap',
      );
      process.exit(1);
    }
    Logger.warn(`${detail} Continuing because NODE_ENV is not production.`);
  }

  // ── Security: never seed the owner account with a known password ──────
  //
  // The deploy template (now deploy/.env.production.example) ships
  // OWNER_SEED_PASSWORD=CHANGE_ME_..., and AuthModule.onModuleInit() seeds the
  // platform-owner account from .env on first boot. If the installer's sed never
  // ran, that account is created with a password documented in this repository —
  // an authentication bypass into the highest-privilege role.
  //
  // This one does NOT exit. Taking a running system down because of a seed
  // variable is worse than not creating the account: the operator is locked out
  // of the platform they were trying to set up, and the fix is the same either
  // way. So the seed is disabled, loudly, and boot continues.
  const ownerSeedEmail = config.get<string>('OWNER_SEED_EMAIL', '');
  const ownerSeedPassword = config.get<string>('OWNER_SEED_PASSWORD', '');
  if (ownerSeedEmail && ownerSeedPassword) {
    const seedRejection = productionSecretRejection(ownerSeedPassword, nodeEnvForSecrets);
    if (seedRejection) {
      config.set('OWNER_SEED_PASSWORD', '');
      Logger.error(
        `OWNER_SEED_PASSWORD ${seedRejection}, and that value is PUBLIC in this ` +
          'repository. The owner account will NOT be seeded — otherwise anyone who ' +
          'reads the repo could sign in as platform owner. Set OWNER_SEED_PASSWORD to ' +
          'a real secret and restart to create the account.',
        'Bootstrap',
      );
    } else {
      // Published/placeholder is a backdoor and is refused outright above.
      // This is the remaining case: a value that is secret but trivially
      // guessable. `OWNER_SEED_PASSWORD=a` seeded the platform owner with a
      // 1-character password, and nothing objected.
      //
      // Refused rather than warned, and refused in EVERY environment, because
      // the action here is irreversible in the way that matters: once that row
      // exists, a later `OWNER_SEED_PASSWORD` correction does not change it —
      // `seedOwnerIfNeeded()` returns early on the existing row. An operator
      // who fixes the variable and restarts gets no new account and no error,
      // which is the silent failure this whole seed path keeps producing.
      //
      // CI is safe: the smoke image boots with `SmokeTest123!` (13 chars).
      const weak = weakCredentialReason(ownerSeedPassword);
      if (weak) {
        config.set('OWNER_SEED_PASSWORD', '');
        Logger.error(
          `OWNER_SEED_PASSWORD ${weak}. The platform-owner account will NOT be ` +
            'seeded, because a guessable owner password is an authentication bypass ' +
            'into the highest-privilege role. Set a password of at least ' +
            `${MIN_CREDENTIAL_LENGTH} characters (generate one with ` +
            '`openssl rand -base64 24`) and restart to create the account.',
          'Bootstrap',
        );
      }
    }
  }

  // ── Security: warn about secrets that are weak but real ───────────────
  //
  // These are warnings, not refusals: neither shape is a published value, and
  // failing closed on strength would break CI, which boots production with a
  // legitimate throwaway. Silence would be the wrong call too, so say it once.
  if (nodeEnvForSecrets.toLowerCase() === 'production') {
    if (jwtSecret.trim().length < 32) {
      Logger.warn(
        `JWT_SECRET is ${jwtSecret.trim().length} characters. Starting, because it is ` +
          'not a placeholder — but openssl rand -hex 32 is the strength a token-signing ' +
          'key is expected to have.',
        'Bootstrap',
      );
    }
  }

  const port = config.get<number>('PORT', 3000);
  const nodeEnv = config.get<string>('NODE_ENV', 'development');
  const corsOrigins = config
    .get<string>('CORS_ORIGINS', 'http://localhost:5173')
    .split(',')
    .map((o) => o.trim());

  // ── Security headers ──────────────────────────────────────────────────
  app.use(
    helmet({
      crossOriginEmbedderPolicy: false,
      contentSecurityPolicy: nodeEnv === 'production',
    }),
  );

  // ── CORS ──────────────────────────────────────────────────────────────
  app.enableCors({
    origin: corsOrigins,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    // `X-CSRF-Token` must be listed or the browser blocks the request at
    // preflight — the request never reaches the CSRF guard, so the symptom is a
    // CORS failure rather than a 403, and it only appears in a real browser.
    allowedHeaders: [...CORS_ALLOWED_HEADERS],
  });

  // ── Middleware ────────────────────────────────────────────────────────
  // Cap raw multipart bytes before Multer can buffer file parts. This remains
  // effective for chunked requests that omit Content-Length.
  app.use(multipartAggregateLimitMiddleware);
  app.use(compression());
  app.use(cookieParser());

  // ── Global pipes, filters, interceptors ──────────────────────────────
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,       // strip unknown properties
      transform: true,       // auto-transform payloads to DTO class instances
      forbidNonWhitelisted: false,
      transformOptions: { enableImplicitConversion: true },
    }),
  );
  app.useGlobalFilters(new HttpExceptionFilter());
  app.useGlobalInterceptors(new TransformInterceptor());

  // ── API versioning prefix ─────────────────────────────────────────────
  app.setGlobalPrefix('api/v1', {
    // `/health` is the INTERNAL probe: Docker HEALTHCHECK, compose healthcheck,
    // the deploy script and CI all call it on the container's own root, so it
    // must stay un-prefixed. `/api/v1/health` is the PUBLIC one — nginx proxies
    // only `/api/`, so it is the only health URL that survives the tunnel. Both
    // delegate to HealthSentinelService.probe(), so they cannot disagree.
    //
    // The list lives in common/health/health-routes.ts so a test can boot a real
    // app with these exact values and prove the paths resolve.
    exclude: [...GLOBAL_PREFIX_EXCLUDE],
  });

  // ── Swagger (dev only) ────────────────────────────────────────────────
  if (nodeEnv !== 'production') {
    const swaggerConfig = new DocumentBuilder()
      .setTitle('FlowOps API')
      .setDescription('FlowOps logistics SaaS — API reference')
      .setVersion('1.0')
      .addBearerAuth()
      .build();
    const document = SwaggerModule.createDocument(app, swaggerConfig);
    SwaggerModule.setup('docs', app, document);
    Logger.log(`Swagger UI: http://localhost:${port}/docs`, 'Bootstrap');
  }

  // Let in-flight requests and cron bookkeeping finish on SIGTERM instead of
  // being cut off mid-transaction by the orchestrator's kill.
  app.enableShutdownHooks();

  // Spans sit in a batch processor for up to a few seconds. Without this, every
  // deploy and every restart drops the traces for the requests that were in
  // flight — which are exactly the ones worth looking at.
  const flushTraces = () => {
    void shutdownTracing();
  };
  process.once('SIGTERM', flushTraces);
  process.once('SIGINT', flushTraces);

  const tracingState = tracingConfig();
  Logger.log(
    tracing
      ? `Tracing ON → ${tracingState?.tracesUrl} (service=${tracingState?.serviceName}, sample=${tracingState?.sampleRatio}${tracing.owned ? '' : ', attached to existing provider'})`
      : `Tracing off (${tracingState?.disabledReason ?? 'not configured'})`,
    'Bootstrap',
  );

  await app.listen(port);
  Logger.log(
    `FlowOps backend running on http://localhost:${port} [${nodeEnv}]`,
    'Bootstrap',
  );
}

bootstrap();
