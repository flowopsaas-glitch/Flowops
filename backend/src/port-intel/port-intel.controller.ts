import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { UserRole } from '@prisma/client';
import { RequireFeature } from '../billing/require-feature.decorator';
import { FeatureGuard } from '../billing/feature.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { PortIntelService } from './port-intel.service';
import { TRACKED_PORTS } from './port-intel.port';

/**
 * Port congestion as an operational signal, read-only.
 *
 * Deliberately narrow: this exposes what the platform knows about a port, not a
 * booking surface. There is no berth reservation endpoint because there is no
 * berth API behind it — inventing an endpoint we cannot honour is how an
 * integration becomes a support queue.
 *
 * Authentication and RBAC are global (`JwtAuthGuard`, `RolesGuard` in
 * `app.module.ts`) plus an explicit `@Roles(...)` on every route, because
 * RBAC_STRICT rejects a route with no access decision. Entitlement is NOT
 * global — it is opt-in per controller — so `FeatureGuard` is applied here
 * explicitly, with the same feature the forwarding surface uses.
 */
@ApiTags('port-intelligence')
// Same entitlement as the forwarding surface this belongs to: a downgraded or
// non-Enterprise tenant must not read port intelligence through a second door.
// `entitlement-audit.mjs` fails CI on an unclassified controller, and it was
// right to — this file was public to every plan that could authenticate.
@UseGuards(FeatureGuard)
@RequireFeature('freightForwarding')
@Controller('port-intel')
export class PortIntelController {
  constructor(private readonly svc: PortIntelService) {}

  @Get('congestion')
  @Roles(UserRole.ADMIN, UserRole.COMPANY_ADMIN, UserRole.MANAGER)
  @ApiOperation({
    summary: 'Port congestion for tracked ports, with provenance and sample size on every reading',
  })
  async congestion(@Query('refresh') refresh?: string) {
    // A GET does not spend money by default. `?refresh=true` is an explicit
    // operator action (a button, not a page load) and still respects the daily
    // ceiling — which is exactly why it is gated on an explicit query param
    // rather than being the behaviour of the plain route.
    //
    // No envelope here: `TransformInterceptor` wraps every response already, and
    // hand-rolling `{statusCode, message, data}` produced `data.data` on the
    // wire — a shape the frontend client unwraps straight into `undefined`.
    const readings =
      refresh === 'true' ? await this.svc.refreshAll({ refresh: true }) : this.svc.congestionForAll();
    return {
      ports: readings,
      // Stated once, at the top, so a UI cannot render the list without a way to
      // say where it came from.
      provenance: {
        providers: [...new Set(readings.map((r) => r.source))],
        anyEstimated: readings.some((r) => r.source === 'static'),
        measuredCount: readings.filter((r) => r.source !== 'static').length,
      },
    };
  }

  @Get('ports')
  @Roles(UserRole.ADMIN, UserRole.COMPANY_ADMIN, UserRole.MANAGER)
  @ApiOperation({ summary: 'The ports this deployment tracks (UN/LOCODE)' })
  ports() {
    return TRACKED_PORTS;
  }

  /**
   * What this deployment believes about its own spend.
   *
   * Every field here answers a question an operator actually asks during an
   * incident: are we configured, are we rate limited, how much is left, and —
   * the one that used to be unanswerable — IS THE CEILING REAL? `budgetShared`
   * is false when Redis is unreachable and the count has silently fallen back to
   * per-process, which means the daily cap is actually N x budget for N
   * replicas. That is the difference between a limit and a hope, so it is on the
   * wire rather than only in a log line.
   *
   * No credits are spent serving this: it reads counters.
   */
  @Get('budget')
  @Roles(UserRole.ADMIN, UserRole.COMPANY_ADMIN)
  @ApiOperation({ summary: 'Provider configuration, daily spend and remaining budget' })
  async budget() {
    return this.svc.describeBudget();
  }
}
