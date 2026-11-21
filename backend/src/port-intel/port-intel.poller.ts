import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PortIntelService } from './port-intel.service';

/**
 * The only thing in this module that spends money, on a timer, once.
 *
 * Everything else reads the cache this fills. Keeping the poller separate from
 * the service is what makes the invariant checkable in a test: `PortIntelService`
 * has no `@Cron`, so a page load cannot reach the provider however it is called.
 *
 * The job body is deliberately one line. A poller that also decides what to do
 * with a failure is a poller whose failure paths never get tested; the service
 * already decides, and it is tested there.
 */
@Injectable()
export class PortIntelPoller {
  private readonly logger = new Logger(PortIntelPoller.name);
  private running = false;

  constructor(private readonly portIntel: PortIntelService) {}

  /**
   * Every 6 hours, on the hour. On-the-hour rather than every 21600 seconds so
   * the refresh lands at the same wall-clock times as the carrier schedules an
   * operator reads next to it. (Written in prose in this comment: the cron
   * expression contains a comment terminator, which closed this block on the
   * first attempt.)
   */
  @Cron('0 */6 * * *', { name: 'port-intel:refresh' })
  async refresh(): Promise<void> {
    // Single-flight. A slow provider call must not stack up a second sweep on
    // top of the first and double the spend.
    if (this.running) {
      this.logger.warn('port intelligence refresh skipped — previous sweep still running');
      return;
    }
    this.running = true;
    try {
      const readings = await this.portIntel.refreshAll({ refresh: true });
      const measured = readings.filter((r) => r.source !== 'static').length;
      this.logger.log(
        `PORT INTELLIGENCE: refreshed ${measured}/${readings.length} ports from the provider; ` +
          `${readings.length - measured} on fallback. Credits used today: ${this.portIntel.creditsSpentToday()}.`,
      );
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
