import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { ComplianceModule } from '../common/compliance/compliance.module';
import { DispatchController } from './dispatch.controller';
import { AutoDispatchService } from './auto-dispatch.service';
import { LiveTrackingLinkService } from './live-tracking-link.service';
import { FleetDutyService } from './fleet-duty.service';
import { ReturnLinkDeliveryService } from './return-link-delivery.service';
import { EmailModule } from '../email/email.module';

@Module({
  imports: [PrismaModule, ComplianceModule, EmailModule],
  controllers: [DispatchController],
  providers: [AutoDispatchService, LiveTrackingLinkService, FleetDutyService, ReturnLinkDeliveryService],
  exports: [AutoDispatchService, LiveTrackingLinkService, FleetDutyService],
})
export class DispatchModule {}
