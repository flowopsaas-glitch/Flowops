import { Module } from '@nestjs/common';
import { CustomerPortalController } from './customer-portal.controller';
import { InvoiceAccessService } from './invoice-access.service';
import { GeocodingModule } from '../geocoding/geocoding.module';
import { EmailModule } from '../email/email.module';

@Module({
  imports: [GeocodingModule, EmailModule],
  controllers: [CustomerPortalController],
  providers: [InvoiceAccessService],
})
export class CustomerPortalModule {}
