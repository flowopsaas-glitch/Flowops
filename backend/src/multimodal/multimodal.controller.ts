import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequireFeature } from '../billing/require-feature.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { CurrentUser } from '../common/decorators/user.decorator';
import { RolesGuard } from '../common/guards/roles.guard';
import { AuthenticatedUser } from '../common/types/authenticated-user';
import {
  RAIL_READ_ROLES,
  RAIL_SIGNATORY_ROLES,
  RAIL_WRITE_ROLES,
} from '../rail/rail-roles';
import {
  CreateStandbySlotDto,
  CreateWaterwayTerminalDto,
  ExecuteModalSwitchDto,
  RecordFuelIndexDto,
  RecordFxRateDto,
  RollbackModalSwitchDto,
  SimulateModalSwitchDto,
  SyncLiveFxRatesDto,
  UpdateStandbySlotStatusDto,
  UpdateWaterwayDepthDto,
} from './dto/multimodal.dto';
import { MultimodalService } from './multimodal.service';

@ApiTags('Multimodal & Inland Waterways')
@ApiBearerAuth()
@UseGuards(RolesGuard)
@Roles(...RAIL_READ_ROLES)
@RequireFeature('rail')
@Controller('multimodal')
export class MultimodalController {
  constructor(private readonly multimodal: MultimodalService) {}

  @Get('overview')
  @ApiOperation({
    summary:
      'Consolidated overview of waterway terminals, fuel-shock indices, standby slots, alerts, and switches',
  })
  getOverview(@CurrentUser() u: AuthenticatedUser) {
    return this.multimodal.getOverview(u.companyId);
  }

  @Get('targets')
  @ApiOperation({ summary: 'List live ShipmentFiles, RailConsignments & Waybills eligible for switching' })
  listTargets(@CurrentUser() u: AuthenticatedUser) {
    return this.multimodal.listEligibleTargets(u.companyId);
  }

  // ── Waterway terminals ────────────────────────────────────────────────────

  @Get('waterway-terminals')
  @ApiOperation({ summary: 'List river and canal barge terminals with depth/draft telemetry' })
  listWaterwayTerminals(@CurrentUser() u: AuthenticatedUser) {
    return this.multimodal.listWaterwayTerminals(u.companyId);
  }

  @Post('waterway-terminals')
  @Roles(...RAIL_SIGNATORY_ROLES)
  @ApiOperation({ summary: 'Register an inland waterway barge terminal' })
  createWaterwayTerminal(
    @CurrentUser() u: AuthenticatedUser,
    @Body() dto: CreateWaterwayTerminalDto,
  ) {
    return this.multimodal.createWaterwayTerminal(u.companyId, dto, u);
  }

  @Patch('waterway-terminals/:id/depth')
  @Roles(...RAIL_WRITE_ROLES)
  @ApiOperation({ summary: 'Record observed river/canal water depth & lock delay' })
  updateWaterwayDepth(
    @CurrentUser() u: AuthenticatedUser,
    @Param('id') id: string,
    @Body() dto: UpdateWaterwayDepthDto,
  ) {
    return this.multimodal.updateWaterwayDepth(u.companyId, id, dto, u);
  }

  // ── Fuel price & shock indices ────────────────────────────────────────────

  @Get('fuel-indices')
  @ApiOperation({ summary: 'List provenance-tagged fuel & grid electricity price indices' })
  listFuelIndices(
    @CurrentUser() u: AuthenticatedUser,
    @Query('limit') limit?: string,
  ) {
    return this.multimodal.listFuelIndices(u.companyId, Number(limit) || 40);
  }

  @Post('fuel-indices')
  @Roles(...RAIL_WRITE_ROLES)
  @ApiOperation({ summary: 'Record a fuel or electricity price observation and check auto-switch thresholds' })
  recordFuelIndex(
    @CurrentUser() u: AuthenticatedUser,
    @Body() dto: RecordFuelIndexDto,
  ) {
    return this.multimodal.recordFuelIndex(u.companyId, dto, u);
  }

  // ── Live & Treasury FX parity rates ───────────────────────────────────────

  @Get('fx-rates')
  @ApiOperation({ summary: 'List tenant FX spot/forward parity snapshots' })
  listFxRates(
    @CurrentUser() u: AuthenticatedUser,
    @Query('limit') limit?: string,
  ) {
    return this.multimodal.listFxRates(u.companyId, Number(limit) || 40);
  }

  @Post('fx-rates')
  @Roles(...RAIL_WRITE_ROLES)
  @ApiOperation({ summary: 'Record a treasury contract or tenant-observed FX rate snapshot' })
  recordFxRate(
    @CurrentUser() u: AuthenticatedUser,
    @Body() dto: RecordFxRateDto,
  ) {
    return this.multimodal.recordFxRate(u.companyId, dto, u);
  }

  @Post('fx-rates/sync')
  @Roles(...RAIL_WRITE_ROLES)
  @ApiOperation({ summary: 'Sync live ECB reference FX rates via Frankfurter (with offline fail-safe degradation)' })
  syncLiveFxRates(
    @CurrentUser() u: AuthenticatedUser,
    @Body() dto: SyncLiveFxRatesDto,
  ) {
    return this.multimodal.syncLiveFxRates(u.companyId, dto, u);
  }

  // ── Standby modal slots ───────────────────────────────────────────────────

  @Get('standby-slots')
  @ApiOperation({ summary: 'List pre-wired standby electric rail & inland barge capacity slots' })
  listStandbySlots(@CurrentUser() u: AuthenticatedUser) {
    return this.multimodal.listStandbySlots(u.companyId);
  }

  @Post('standby-slots')
  @Roles(...RAIL_SIGNATORY_ROLES)
  @ApiOperation({ summary: 'Publish a pre-wired standby modal capacity reservation' })
  createStandbySlot(
    @CurrentUser() u: AuthenticatedUser,
    @Body() dto: CreateStandbySlotDto,
  ) {
    return this.multimodal.createStandbySlot(u.companyId, dto, u);
  }

  @Patch('standby-slots/:id/status')
  @Roles(...RAIL_SIGNATORY_ROLES)
  @ApiOperation({ summary: 'Pause, resume, or retire a standby modal slot' })
  updateStandbySlotStatus(
    @CurrentUser() u: AuthenticatedUser,
    @Param('id') id: string,
    @Body() dto: UpdateStandbySlotStatusDto,
  ) {
    return this.multimodal.updateStandbySlotStatus(u.companyId, id, dto, u);
  }

  // ── Modal switch simulation, execution & rollback ─────────────────────────

  @Get('switches')
  @ApiOperation({ summary: 'List executed & rolled-back modal switch orders' })
  listSwitches(
    @CurrentUser() u: AuthenticatedUser,
    @Query('limit') limit?: string,
  ) {
    return this.multimodal.listSwitches(u.companyId, Number(limit) || 40);
  }

  @Post('switches/simulate')
  @ApiOperation({ summary: 'Simulate a multimodal switch across all 7 operational & physics readiness gates' })
  simulateSwitch(
    @CurrentUser() u: AuthenticatedUser,
    @Body() dto: SimulateModalSwitchDto,
  ) {
    return this.multimodal.simulateSwitch(u.companyId, dto);
  }

  @Post('switches/execute')
  @Roles(...RAIL_WRITE_ROLES)
  @ApiOperation({ summary: 'Execute an atomic 1-click multimodal switch on live cargo' })
  executeSwitch(
    @CurrentUser() u: AuthenticatedUser,
    @Body() dto: ExecuteModalSwitchDto,
  ) {
    return this.multimodal.executeSwitch(u.companyId, dto, u);
  }

  @Post('switches/:id/rollback')
  @Roles(...RAIL_WRITE_ROLES)
  @ApiOperation({ summary: 'Atomically roll back a modal switch and release standby TEU capacity' })
  rollbackSwitch(
    @CurrentUser() u: AuthenticatedUser,
    @Param('id') id: string,
    @Body() dto: RollbackModalSwitchDto,
  ) {
    return this.multimodal.rollbackSwitch(u.companyId, id, dto, u);
  }
}
