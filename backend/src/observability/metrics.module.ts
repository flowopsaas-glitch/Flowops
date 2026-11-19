import { Global, Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { PrismaModule } from '../prisma/prisma.module';
import { MetricsService } from './metrics.service';
import { MetricsInterceptor } from './metrics.interceptor';
import { MetricsController } from './metrics.controller';
import { QueueDepthCollector } from './queue-depth.collector';

/**
 * Prometheus metrics: the registry, the HTTP recorder, the `/metrics` scrape
 * endpoint and the background-queue collector.
 *
 * WHY THIS IS A MODULE OF ITS OWN
 *
 * `ObservabilityModule` in this folder is the CLAW Observatory — self-hosted
 * error intelligence (fingerprinting, grouping, owner-console views). Different
 * concern, different data, different audience. Keeping them separate means a
 * change to error grouping cannot break the scrape target, and it keeps the
 * `/metrics` route's security story ("internal only, no tenant data") from
 * being blurred by a module that stores error context.
 *
 * `@Global()` because CronLockService — used by 27 cron jobs across every
 * feature module — takes MetricsService as an optional dependency. Making this
 * global stops that from becoming 27 import statements.
 *
 * The HTTP interceptor is registered here rather than in `main.ts` so it is
 * active in every test that builds AppModule: a metrics path that only exists
 * in the bootstrap function is a path that stops being tested.
 */
@Global()
@Module({
  // Explicit rather than relying on PrismaModule's own @Global(): a provider
  // that only resolves because some other module happens to be global is a
  // dependency that breaks the day that module is refactored.
  imports: [PrismaModule],
  controllers: [MetricsController],
  providers: [
    MetricsService,
    QueueDepthCollector,
    { provide: APP_INTERCEPTOR, useClass: MetricsInterceptor },
  ],
  exports: [MetricsService],
})
export class MetricsModule {}
