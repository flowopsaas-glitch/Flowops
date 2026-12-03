import { Body, Controller, Delete, Get, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { WebhooksService } from './webhooks.service';
import { CurrentUser } from '../common/decorators/user.decorator';
import { FeatureGuard } from '../billing/feature.guard';
import { RequireFeature } from '../billing/require-feature.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { UserRole } from '@prisma/client';
import { CreateWebhookDto } from './dto/create-webhook.dto';
import { UpdateWebhookDto } from './dto/update-webhook.dto';

@ApiTags('Webhooks')
@ApiBearerAuth()
@UseGuards(FeatureGuard)
@RequireFeature('api')
@Roles(UserRole.ADMIN, UserRole.COMPANY_ADMIN)
@Controller('integrations/webhooks')
export class WebhooksController {
  constructor(private readonly svc: WebhooksService) {}

  @Get()
  list(@CurrentUser() u: any) {
    return this.svc.list(u.companyId);
  }

  @Post()
  create(@CurrentUser() u: any, @Body() body: CreateWebhookDto) {
    // The DTO is a class with runtime metadata, so the global ValidationPipe
    // now actually validates it. As a bare `{ url: string }` interface it was
    // erased at compile time and nothing was checked.
    return this.svc.create(u.companyId, body);
  }

  /**
   * Edit an endpoint — pause/resume, repoint, or re-subscribe.
   *
   * Added because there was no way to do any of these: the only route was DELETE,
   * which (before the soft-delete change) also destroyed the delivery history and
   * minted a new signing secret.
   */
  @Patch(':id')
  update(
    @Param('id') id: string,
    @CurrentUser() u: any,
    @Body() body: UpdateWebhookDto,
  ) {
    return this.svc.update(id, u.companyId, body);
  }

  @Delete(':id')
  remove(@Param('id') id: string, @CurrentUser() u: any) {
    return this.svc.remove(id, u.companyId);
  }

  /** GET /integrations/webhooks/deliveries — recent delivery attempts */
  @Get('deliveries')
  deliveries(@CurrentUser() u: any) {
    return this.svc.listDeliveries(u.companyId, 200);
  }
}
