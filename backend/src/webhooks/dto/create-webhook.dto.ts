import { ArrayMaxSize, IsArray, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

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
   * Event names to subscribe to. Unknown names are filtered against the event
   * catalog in the service rather than rejected here, so adding an event to the
   * catalog does not require a DTO change. The cap is a denial-of-service bound:
   * with no limit, a tenant could subscribe to thousands of names and multiply
   * every delivery.
   */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @MaxLength(100, { each: true })
  events?: string[];
}
