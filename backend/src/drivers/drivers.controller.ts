import { CreateDriverDto, UpdateDriverDto, UpdateDriverLocationDto } from './dto/create-driver.dto';
import { Controller, Get, Post, Patch, Delete, Body, Param, Query } from '@nestjs/common';
import { ApiTags, ApiBearerAuth } from '@nestjs/swagger';
import { UserRole } from '@prisma/client';
import { DriversService } from './drivers.service';
import { LeaderboardService } from './leaderboard.service';
import { CurrentUser } from '../common/decorators/user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { LogServiceDto } from '../fleet-maintenance/dto/log-service.dto';
const DRIVER_READ_ROLES = [
  UserRole.ADMIN, UserRole.COMPANY_ADMIN, UserRole.MANAGER,
  UserRole.DISPATCH,
];


@ApiTags('Drivers')
@ApiBearerAuth()
@Roles(...DRIVER_READ_ROLES)
@Controller('drivers')
export class DriversController {
  constructor(
    private readonly svc: DriversService,
    private readonly leaderboard: LeaderboardService,
  ) {}

  @Get()
  findAll(@CurrentUser() u: any, @Query() q: any) {
    return this.svc.findAll(u.companyId, q);
  }

  @Roles(UserRole.ADMIN, UserRole.COMPANY_ADMIN, UserRole.MANAGER)
  @Post()
  create(@CurrentUser() u: any, @Body() body: CreateDriverDto) {
    return this.svc.create(u.companyId, body);
  }

  // ── Static named routes must come BEFORE /:id to avoid being shadowed ──────

  /**
   * The active drivers an exception action can name (a reattempt's driver). The roles
   * match exception-action, so anyone who may act on an exception can also pick the driver.
   * Only id and name are returned: no contact details, PIN, status or branch.
   */
  @Roles(UserRole.ADMIN, UserRole.COMPANY_ADMIN, UserRole.MANAGER, UserRole.DISPATCH, UserRole.WAREHOUSE)
  @Get('assignable')
  listAssignable(@CurrentUser() u: any) {
    return this.svc.listAssignable(u.companyId);
  }

  @Get('field-ops')
  getFieldOps(@CurrentUser() u: any) {
    return this.svc.getFieldOps(u.companyId);
  }

  @Get('fleet/dashboard')
  fleetDashboard(@CurrentUser() u: any) {
    return this.svc.fleetDashboard(u.companyId);
  }

  @Get('leaderboard')
  getLeaderboard(@CurrentUser() u: any, @Query('period') period?: string) {
    return this.leaderboard.getLeaderboard(u.companyId, period);
  }

  // ── Param routes ─────────────────────────────────────────────────────────────

  @Get(':id')
  findOne(@Param('id') id: string, @CurrentUser() u: any) {
    return this.svc.findOne(id, u.companyId);
  }

  @Roles(UserRole.ADMIN, UserRole.COMPANY_ADMIN, UserRole.MANAGER)
  @Patch(':id')
  update(@Param('id') id: string, @CurrentUser() u: any, @Body() body: UpdateDriverDto) {
    return this.svc.update(id, u.companyId, body);
  }

  @Patch(':id/location')
  updateLocation(@Param('id') id: string, @CurrentUser() u: any, @Body() body: UpdateDriverLocationDto) {
    return this.svc.updateLocation(id, u.companyId, body.lat, body.lng);
  }

  @Roles(UserRole.ADMIN, UserRole.COMPANY_ADMIN, UserRole.MANAGER)
  @Delete(':id')
  remove(@Param('id') id: string, @CurrentUser() u: any) {
    return this.svc.remove(id, u.companyId);
  }

  // ── Fleet maintenance ─────────────────────────────────────────────────────

  @Get(':id/service-history')
  getServiceHistory(@Param('id') id: string, @CurrentUser() u: any) {
    return this.svc.getServiceHistory(id, u.companyId);
  }

  @Post(':id/service-log')
  @Roles(UserRole.ADMIN, UserRole.COMPANY_ADMIN, UserRole.MANAGER)
  logService(
    @Param('id') id: string,
    @CurrentUser() u: any,
    @Body() body: LogServiceDto,
  ) {
    return this.svc.logService(id, u.companyId, body);
  }

  @Roles(UserRole.ADMIN, UserRole.COMPANY_ADMIN, UserRole.MANAGER)
  @Patch(':id/odometer')
  updateOdometer(
    @Param('id') id: string,
    @CurrentUser() u: any,
    @Body() body: { currentKm: number; nextServiceKm?: number; nextServiceDate?: string },
  ) {
    return this.svc.updateOdometer(id, u.companyId, body);
  }

  // ── Driver PIN management ─────────────────────────────────────────────────

  @Roles(UserRole.ADMIN, UserRole.COMPANY_ADMIN, UserRole.MANAGER)
  @Patch(':id/pin')
  setPin(@Param('id') id: string, @CurrentUser() u: any, @Body() body: { pin: string }) {
    return this.svc.setPin(id, u.companyId, body.pin);
  }

  @Roles(UserRole.ADMIN, UserRole.COMPANY_ADMIN, UserRole.MANAGER)
  @Patch(':id/reset-pin')
  resetPin(@Param('id') id: string, @CurrentUser() u: any) {
    return this.svc.resetPin(id, u.companyId);
  }
}
