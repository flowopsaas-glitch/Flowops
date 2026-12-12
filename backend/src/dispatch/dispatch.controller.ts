import { BadRequestException, Body, Controller, Get, NotFoundException, Param, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AutoDispatchService, DispatchMode } from './auto-dispatch.service';
import { LiveTrackingLinkService } from './live-tracking-link.service';
import { FleetDutyService } from './fleet-duty.service';
import { ReturnLinkDeliveryService } from './return-link-delivery.service';
import { CurrentUser } from '../common/decorators/user.decorator';
import { AuthenticatedUser } from '../common/types/authenticated-user';
import { Public } from '../common/decorators/public.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { UserRole } from '@prisma/client';

@ApiTags('Smart Dispatch & Live Tracking')
@ApiBearerAuth()
@Controller('dispatch')
export class DispatchController {
  constructor(
    private readonly autoDispatch: AutoDispatchService,
    private readonly liveTracking: LiveTrackingLinkService,
    private readonly fleetDuty: FleetDutyService,
    private readonly returnLinkDelivery: ReturnLinkDeliveryService,
  ) {}

  // ══════════════════════════════════════════════════════════════════════════
  // FLEET DUTY BOARD
  // ══════════════════════════════════════════════════════════════════════════

  @Roles(UserRole.ADMIN, UserRole.COMPANY_ADMIN, UserRole.MANAGER, UserRole.DISPATCH)
  @Get('fleet-duty')
  @ApiOperation({ summary: 'Fleet Duty Board: who is on duty, in which craft, on which vehicle, how long, carrying what' })
  getFleetDuty(@CurrentUser() u: AuthenticatedUser) {
    return this.fleetDuty.getBoard(u.companyId);
  }

  @Roles(UserRole.ADMIN, UserRole.COMPANY_ADMIN, UserRole.MANAGER, UserRole.DISPATCH)
  @Post('fleet-duty/:dutyId/force-end')
  @ApiOperation({ summary: 'Force-end a stuck duty (phone died mid-shift) — attributed and audited' })
  forceEndDuty(
    @CurrentUser() u: AuthenticatedUser,
    @Param('dutyId') dutyId: string,
    @Body() body: { note?: string },
  ) {
    return this.fleetDuty.forceEndDuty(u.companyId, FleetDutyService.assertDutyId(dutyId), {
      userId: (u as any).id ?? (u as any).userId,
      name: (u as any).name ?? (u as any).email,
      role: (u as any).role,
    }, body?.note);
  }

  // ══════════════════════════════════════════════════════════════════════════
  // AUTO-DISPATCH
  // ══════════════════════════════════════════════════════════════════════════

  @Roles(UserRole.ADMIN, UserRole.COMPANY_ADMIN, UserRole.MANAGER, UserRole.DISPATCH)
  @Post('auto-assign/:waybillId')
  @ApiOperation({ summary: 'Auto-assign the best driver for a waybill (proximity + load + intelligence)' })
  autoAssign(
    @CurrentUser() u: AuthenticatedUser,
    @Param('waybillId') waybillId: string,
    @Body() body: { mode?: DispatchMode },
  ) {
    return this.autoDispatch.dispatch(u.companyId, waybillId, { mode: body.mode });
  }

  @Roles(UserRole.ADMIN, UserRole.COMPANY_ADMIN, UserRole.MANAGER, UserRole.DISPATCH)
  @Post('batch-assign')
  @ApiOperation({ summary: 'Auto-assign drivers to multiple waybills at once' })
  batchAssign(
    @CurrentUser() u: AuthenticatedUser,
    @Body() body: { waybillIds: string[]; mode?: DispatchMode },
  ) {
    return this.autoDispatch.batchDispatch(u.companyId, body.waybillIds, body.mode);
  }

  @Roles(UserRole.ADMIN, UserRole.COMPANY_ADMIN, UserRole.MANAGER, UserRole.DISPATCH)
  @Get('suggest/:waybillId')
  @ApiOperation({ summary: 'Get ranked driver suggestions without assigning (preview mode)' })
  suggest(
    @CurrentUser() u: AuthenticatedUser,
    @Param('waybillId') waybillId: string,
  ) {
    return this.autoDispatch.suggest(u.companyId, waybillId);
  }

  // ══════════════════════════════════════════════════════════════════════════
  // CUSTOMER LIVE TRACKING (PUBLIC — no auth required)
  // ══════════════════════════════════════════════════════════════════════════

  @Public()
  @Get('live/:token')
  @ApiOperation({ summary: 'Customer live tracking page data — driver position, ETA, stops remaining (public, no auth)' })
  liveTrack(@Param('token') token: string) {
    return this.liveTracking.getTrackingData(token);
  }

  /**
   * Staff-issued RETURN link (and the QR on a return label). Authenticated, tenant from
   * the caller's session. Idempotent: a reprint returns the same link, so nothing already
   * with a customer is rotated. Separate from the tracking link on purpose.
   */
  @Roles(UserRole.ADMIN, UserRole.COMPANY_ADMIN, UserRole.MANAGER, UserRole.DISPATCH)
  @Post('return-link/:waybillId')
  @ApiOperation({ summary: 'Issue the return link for a parcel (staff; idempotent; used for the return label QR)' })
  async generateReturnLink(
    @CurrentUser() u: AuthenticatedUser,
    @Param('waybillId') waybillId: string,
  ) {
    const link = await this.returnLinkDelivery.reissue(u.companyId, waybillId);
    if (!link) throw new NotFoundException('Waybill not found');
    return link;
  }

  /**
   * Revokes a parcel's return link and sends a replacement. Narrower than reissue: dispatch can
   * reissue, but only ADMIN, COMPANY_ADMIN and MANAGER can kill a link that may have leaked.
   */
  @Roles(UserRole.ADMIN, UserRole.COMPANY_ADMIN, UserRole.MANAGER)
  @Post('return-link/:waybillId/revoke')
  @ApiOperation({ summary: "Revoke a parcel's return link and send a replacement (staff; audited; token is never returned in the audit trail)" })
  async revokeReturnLink(
    @CurrentUser() u: AuthenticatedUser,
    @Param('waybillId') waybillId: string,
  ) {
    const link = await this.returnLinkDelivery.revokeAndReissue(
      { id: u.id, email: u.email },
      u.companyId,
      waybillId,
    );
    if (!link) throw new NotFoundException('Waybill not found');
    return link;
  }

  @Roles(UserRole.ADMIN, UserRole.COMPANY_ADMIN, UserRole.MANAGER, UserRole.DISPATCH)
  @Post('live-link/:waybillId')
  @ApiOperation({ summary: 'Generate a live tracking link for a parcel. Returns the link to staff; it does not send a message.' })
  generateLiveLink(
    @CurrentUser() u: AuthenticatedUser,
    @Param('waybillId') waybillId: string,
    @Body() body: { sendSms?: boolean; sendWhatsApp?: boolean },
  ) {
    // This route never sends. It used to accept these flags and ignore them, so a caller asking for
    // a text got back sent: false with no error. Refused now, so the request cannot look fulfilled.
    if (body?.sendSms === true || body?.sendWhatsApp === true) {
      throw new BadRequestException(
        'This route does not send messages. Copy the link and send it to the customer.',
      );
    }
    return this.liveTracking.generateLink(u.companyId, waybillId);
  }
}
