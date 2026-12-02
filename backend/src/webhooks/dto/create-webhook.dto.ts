import {
  ArrayMaxSize,
  ArrayNotEmpty,
  IsArray,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';

/**
 * Request body for registering a webhook endpoint.
 *
 * WHY THIS IS A CLASS AND NOT AN INTERFACE
 * ----------------------------------------
 * It was `{ url: string; events?: string[] }` — a TypeScript type, which is
 * erased at runtime. The global `ValidationPipe` is configured with
 * `whitelist: true` and `transform: true`, but with no runtime metadata it had
 * nothing to validate, so a tenant could post any string at all as `url`. That
 * is how `http://169.254.169.254/latest/meta-data/` reached a delivery worker.
 *
 * `@IsUrl` is deliberately NOT used here. It checks shape, not danger: it
 * accepts `http://169.254.169.254/` and `http://redis:6379/` quite happily.
 * Scheme, port and host safety are enforced in `assertSafeOutboundUrl`, which
 * can also see the resolved addresses. This class bounds the *input*; that
 * function decides whether the destination is acceptable.
 */
export class CreateWebhookDto {
  /**
   * Destination for delivery events. Must be an absolute https URL on a public
   * hostname — enforced in WebhooksService.create.
   *
   * MaxLength 2048 matches the limit in assertSafeOutboundUrl so the DTO rejects
   * before the service has to.
   */
  @IsString()
  @MinLength(1)
  @MaxLength(2048)
  url!: string;

  /**
   * Event names to subscribe to.
   *
   * Required, and required on purpose. This used to be `@IsOptional()` and the
   * service quietly substituted `['waybill.status_changed']` when the array came
   * through empty — so a client that sent `events: []`, or mistyped the field
   * name (which `whitelist: true` strips), silently got a working endpoint
   * subscribed to one event it never asked for. The endpoint returns 201, the
   * Integrations page shows it as configured, and it never receives the events
   * the integrator is waiting for. That is worse than an error, because there is
   * nothing to notice.
   *
   * Unknown names are still filtered against the catalog in the service rather
   * than rejected here, so adding an event does not require a DTO change. The cap
   * is a denial-of-service bound: unsubscribed-tenants-multiplying-deliveries.
   */
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @MaxLength(100, { each: true })
  events!: string[];
}
