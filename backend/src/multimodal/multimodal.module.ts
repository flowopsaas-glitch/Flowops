import { Module } from '@nestjs/common';
import { NotificationsModule } from '../notifications/notifications.module';
import { MultimodalController } from './multimodal.controller';
import { MultimodalService } from './multimodal.service';

@Module({
  imports: [NotificationsModule],
  controllers: [MultimodalController],
  providers: [MultimodalService],
  exports: [MultimodalService],
})
export class MultimodalModule {}
