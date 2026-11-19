import { Module } from '@nestjs/common';
import { GatewayModule } from '../gateway/gateway.module';
import { AfcftaComplianceController } from './afcfta-compliance.controller';
import { AfcftaComplianceService } from './afcfta-compliance.service';

@Module({
  imports: [GatewayModule],
  controllers: [AfcftaComplianceController],
  providers: [AfcftaComplianceService],
  exports: [AfcftaComplianceService],
})
export class AfcftaComplianceModule {}
