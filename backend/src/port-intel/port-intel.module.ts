import { Module } from '@nestjs/common';
import { PortIntelController } from './port-intel.controller';
import { PortIntelService } from './port-intel.service';
import { DataDockedProvider } from './datadocked.provider';
import { PortIntelPoller } from './port-intel.poller';

/**
 * Port intelligence.
 *
 * The poller lives here rather than beside the forwarding crons because it is
 * the only consumer of the provider key, and a module that owns its own spend
 * can be reasoned about — and disabled — on its own. It is still a single
 * `@Cron`, so the platform's timer surface has not grown a second location for
 * the same job.
 */
@Module({
  controllers: [PortIntelController],
  providers: [DataDockedProvider, PortIntelService, PortIntelPoller],
  exports: [PortIntelService, DataDockedProvider],
})
export class PortIntelModule {}
