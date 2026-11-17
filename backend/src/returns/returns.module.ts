import { Module } from '@nestjs/common';
import { ReturnsController } from './returns.controller';
import { ReturnsPortalController } from './returns-portal.controller';
import { ReturnsService } from './returns.service';
import { NotificationsModule } from '../notifications/notifications.module';
import { DispatchModule } from '../dispatch/dispatch.module';

@Module({
  // DispatchModule for LiveTrackingLinkService. The portal mints the
  // waybill's tracking token and uses it as the only key that can open a
  // return, so the thing that owns the token is the thing that hands it out.
  // No cycle: nothing under dispatch or compliance imports returns.
  imports: [NotificationsModule, DispatchModule],
  controllers: [ReturnsController, ReturnsPortalController],
  providers: [ReturnsService],
  exports: [ReturnsService],
})
export class ReturnsModule {}
