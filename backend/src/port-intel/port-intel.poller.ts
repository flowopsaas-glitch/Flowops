import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { CronLockService } from '../common/cron-lock/cron-lock.service';
import { PortIntelService } from './port-intel.service';

/**
 * The only thing in this module that spends money, on a timer, once.
 *
 * Everything else reads the cache this fills. Keeping the poller separate from
 * the service is what makes the invariant checkable in a test: `PortIntelService`
 * has no `@Cron`, so a page load cannot reach the provider however it is called.
 *
 * WHY `CronLockService` AND NOT A LOCAL BOOLEAN
 * ---------------------------------------------
 * A single replica makes an in-process flag sufficient. Two replicas — a
 * `--scale api=2`, or the overlap during any rolling deploy — make it useless:
 * both processes fire, both spend 50 credits a port, both write the same cache
 * entries, and the daily ceiling is doubled without anybody changing a setting.
 * This is not hypothetical here: the ceiling is per process, so N replicas means
 * N × budget. `CronLockService` is the repo's answer to exactly this (Redis
 * `SET NX PX` with a token, so a replica that dies mid-sweep releases via TTL).
 *
 * It also keeps the local flag: the lock is distributed but not reentrant within
 * a process, and a slow sweep still must not stack on itself.
 */
@Injectable()
export class PortIntelPoller {
  private readonly logger = new Logger(PortIntelPoller.name);
  private running = false;

  /** 6 hours; the lock must outlive the longest plausible sweep. */
  private static readonly LOCK_TTL_MS = 6 * 60 * 60 * 1000;

  constructor(
    private readonly portIntel: PortIntelService,
    private readonly cronLock: CronLockService,
  ) {}

  /**
   * Every 6 hours, on the hour. On-the-hour rather than every 21600 seconds so
   * the refresh lands at the same wall-clock times as the carrier schedules an
   * operator reads next to it. (Written in prose in this comment: the cron
   * expression contains a comment terminator, which closed this block on the
   * first attempt.)
   */
  @Cron('0 */6 * * *', { name: 'port-intel:refresh' })
  async refresh(): Promise<void> {
    if (this.running) {
      this.logger.warn('port intelligence refresh skipped — previous sweep still running in this process');
      return;
    }
    this.running = true;
    try {
      const result = await this.cronLock.run('port-intel:refresh', PortIntelPoller.LOCK_TTL_MS, async () => {
        const readings = await this.portIntel.refreshAll({ refresh: true });
        const measured = readings.filter((r) => r.source !== 'static').length;
        const budget = await this.portIntel.describeBudget();
        this.logger.log(
          `PORT INTELLIGENCE: refreshed ${measured}/${readings.length} ports from the provider; ` +
            `${readings.length - measured} on fallback. Credits today: ${budget.creditsSpentToday} ` +
            // "null calls left" was what an unlimited budget printed once the
            // readout stopped returning Infinity. Say the actual thing.
            `(${budget.budgetUnlimited ? 'no daily ceiling' : `${budget.callsRemainingToday} calls left`}, ` +
            `${budget.budgetShared ? 'shared across replicas' : 'per-process only'}).`,
        );
        return readings.length;
      });

      if (result === undefined) {
        // The lock said another replica owns this sweep, or Redis refused the
        // lock under CRON_LOCK_STRICT=1. Either way: not an error, and not a
        // refresh. Say so rather than logging a success we did not have.
        this.logger.log('PORT INTELLIGENCE: refresh skipped — another replica holds the lock');
      }
    } catch (err) {
      // refreshAll degrades per port and does not throw; this catch exists so a
      // programming error in the sweep is logged, not silently swallowed by the
      // scheduler.
      this.logger.error(`PORT INTELLIGENCE: refresh failed — ${String((err as Error)?.message ?? err)}`);
    } finally {
      this.running = false;
    }
  }
}
