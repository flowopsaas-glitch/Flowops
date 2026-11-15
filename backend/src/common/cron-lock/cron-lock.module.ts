import { Global, Module } from '@nestjs/common';

import { CronLockService } from './cron-lock.service';

/**
 * `@Global` so any service with a `@Cron` can inject `CronLockService`
 * without every feature module having to import this one — 27 call sites
 * across 20 modules is too many imports to keep honest by hand.
 */
@Global()
@Module({
  providers: [CronLockService],
  exports: [CronLockService],
})
export class CronLockModule {}
