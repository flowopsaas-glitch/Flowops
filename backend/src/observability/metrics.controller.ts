import { Controller, Get, Logger, Res } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import type { Response } from 'express';
import { Public } from '../common/decorators/public.decorator';
import { MetricsService } from './metrics.service';

/**
 * GET /metrics — Prometheus scrape endpoint.
 *
 * INTERNAL ONLY, BY TOPOLOGY
 *
 * This route is excluded from the `api/v1` global prefix, exactly like the
 * internal `/health` probe, so it answers on the container's own root. nginx
 * proxies only `/api/` and `/socket.io/`, so nothing outside the compose
 * network can reach it. `deploy/nginx-flowops-example.conf` additionally
 * refuses it with an explicit `location = /metrics { return 404; }` so a future
 * proxy change cannot publish it by accident.
 *
 * It is `@Public()` because a scraper carries no end-user JWT: the security
 * boundary here is the network, not a token. For the same reason the payload
 * must never contain tenant identifiers — see the label policy in
 * MetricsService. Cardinality and confidentiality are the same design decision.
 *
 * RESPONSE INTEGRITY
 *
 * The app's global TransformInterceptor wraps every payload as
 * `{ data, statusCode, message }`. That would turn this body into JSON and
 * Prometheus would fail the scrape with a parse error — a green health check
 * next to a permanently blind dashboard. Writing through `@Res()` bypasses the
 * wrapper, and the raw exposition text is what gets written.
 */
@Controller()
@SkipThrottle() // a scrape must never be rate-limited into a false "down"
export class MetricsController {
  private readonly logger = new Logger(MetricsController.name);

  constructor(private readonly metrics: MetricsService) {}

  @Public()
  @Get('metrics')
  async scrape(@Res() res: Response): Promise<void> {
    try {
      const body = await this.metrics.render();
      res.setHeader('Content-Type', this.metrics.contentType);
      // A cached scrape is a lie: the scrape interval is the resolution.
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.status(200).send(body);
    } catch (err: any) {
      // A 500 here is correct and deliberately noisy: Prometheus records
      // `up 0` and the api_is_not_being_scraped alert fires, which is exactly
      // the truth — the registry could not be rendered.
      this.logger.error(`Metrics render failed: ${err?.message ?? err}`);
      res.status(500).send('# metrics render failed\n');
    }
  }
}
