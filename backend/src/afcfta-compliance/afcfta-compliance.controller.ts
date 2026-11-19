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
import { AfcftaComplianceStatus, UserRole } from '@prisma/client';
import { RequireFeature } from '../billing/require-feature.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { CurrentUser } from '../common/decorators/user.decorator';
import { RolesGuard } from '../common/guards/roles.guard';
import type { AuthenticatedUser } from '../common/types/authenticated-user';
import { AfcftaComplianceService } from './afcfta-compliance.service';
import {
  CreateAfcftaComplianceDto,
  LogPowerOutageDto,
  ResolvePowerOutageDto,
  VerifyAfcftaComplianceDto,
} from './dto/afcfta-compliance.dto';

const AFCFTA_READ_ROLES = [
  UserRole.ADMIN,
  UserRole.COMPANY_ADMIN,
  UserRole.MANAGER,
  UserRole.DISPATCH,
  UserRole.VIEWER,
] as const;

const AFCFTA_WRITE_ROLES = [
  UserRole.ADMIN,
  UserRole.COMPANY_ADMIN,
  UserRole.MANAGER,
  UserRole.DISPATCH,
] as const;

const AFCFTA_SIGNATORY_ROLES = [
  UserRole.ADMIN,
  UserRole.COMPANY_ADMIN,
  UserRole.MANAGER,
] as const;

@ApiTags('AfCFTA Compliance & Resilience')
@ApiBearerAuth()
@UseGuards(RolesGuard)
@Roles(...AFCFTA_READ_ROLES)
@RequireFeature('afcftaCompliance')
@Controller('afcfta')
export class AfcftaComplianceController {
  constructor(private readonly service: AfcftaComplianceService) {}

  @Get('overview')
  @ApiOperation({ summary: 'Consolidated AfCFTA compliance KPIs, records, and outage resilience posture' })
  getOverview(@CurrentUser() u: AuthenticatedUser) {
    return this.service.getOverview(u.companyId);
  }

  @Get('compliance')
  @ApiOperation({ summary: 'List tenant AfCFTA compliance & origin records' })
  listCompliance(
    @CurrentUser() u: AuthenticatedUser,
    @Query('status') status?: AfcftaComplianceStatus,
  ) {
    return this.service.listComplianceRecords(u.companyId, status);
  }

  @Get('compliance/:id')
  @ApiOperation({ summary: 'Get a single AfCFTA compliance record by id' })
  getCompliance(@CurrentUser() u: AuthenticatedUser, @Param('id') id: string) {
    return this.service.getComplianceRecord(u.companyId, id);
  }

  @Post('compliance')
  @Roles(...AFCFTA_WRITE_ROLES)
  @ApiOperation({ summary: 'Create an AfCFTA compliance & rule-of-origin record (quota-checked)' })
  createCompliance(
    @CurrentUser() u: AuthenticatedUser,
    @Body() dto: CreateAfcftaComplianceDto,
  ) {
    return this.service.createComplianceRecord(u.companyId, dto, u);
  }

  @Patch('compliance/:id/verify')
  @Roles(...AFCFTA_SIGNATORY_ROLES)
  @ApiOperation({ summary: 'Verify or reject an AfCFTA compliance document' })
  verifyCompliance(
    @CurrentUser() u: AuthenticatedUser,
    @Param('id') id: string,
    @Body() dto: VerifyAfcftaComplianceDto,
  ) {
    return this.service.verifyComplianceRecord(u.companyId, id, dto, u);
  }

  @Get('outage')
  @ApiOperation({ summary: 'List recent power-outage & grid resilience events' })
  listOutages(
    @CurrentUser() u: AuthenticatedUser,
    @Query('activeOnly') activeOnly?: string,
  ) {
    return this.service.listOutageEvents(u.companyId, activeOnly === 'true');
  }

  @Post('outage')
  @Roles(...AFCFTA_WRITE_ROLES)
  @ApiOperation({ summary: 'Log a power-outage event and broadcast real-time alerts to the company room' })
  logOutage(
    @CurrentUser() u: AuthenticatedUser,
    @Body() dto: LogPowerOutageDto,
  ) {
    return this.service.logOutageEvent(u.companyId, dto, u);
  }

  @Patch('outage/:id/resolve')
  @Roles(...AFCFTA_WRITE_ROLES)
  @ApiOperation({ summary: 'Mark a power-outage event mitigated or resolved and broadcast status' })
  resolveOutage(
    @CurrentUser() u: AuthenticatedUser,
    @Param('id') id: string,
    @Body() dto: ResolvePowerOutageDto,
  ) {
    return this.service.resolveOutageEvent(u.companyId, id, dto, u);
  }
}
