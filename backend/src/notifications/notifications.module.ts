import { Module } from '@nestjs/common';
import { NotificationsController } from './notifications.controller';
import { NotificationsService } from './notifications.service';
import { WhatsAppModule } from '../whatsapp/whatsapp.module';
import { DispatchModule } from '../dispatch/dispatch.module';

@Module({
  // DispatchModule supplies the return link. It does not import notifications, so there is no cycle.
  imports: [WhatsAppModule, DispatchModule],
  controllers: [NotificationsController],
  providers: [NotificationsService],
  exports: [NotificationsService],
})
export class NotificationsModule {}
