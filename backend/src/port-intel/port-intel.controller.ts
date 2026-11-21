import { Controller, Get, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { UserRole } from '@prisma/client';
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
 * No `@UseGuards` here: `JwtAuthGuard` and `RolesGuard` are registered as global
 * APP_GUARD providers in `app.module.ts`, and RBAC_STRICT requires an explicit
 * decision on every route — `@Roles(...)` is that decision.
 */
@ApiTags('port-intelligence')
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
}
