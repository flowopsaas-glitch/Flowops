import {
  ArrayMaxSize,
  ArrayNotEmpty,
  IsArray,
  IsBoolean,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';

/**
 * Request body for editing a webhook endpoint.
 *
 * Every field is optional: this is a PATCH, so a request may pause an endpoint,
 * repoint it, re-subscribe it, or any combination. An empty body is accepted and
 * performs no write (see `WebhooksService.update`).
 *
 * WHY `url` IS VALIDATED TWICE
 * ----------------------------
 * The same reason as `CreateWebhookDto`: `@IsString`/`@MaxLength` bound the input,
 * and `assertSafeOutboundUrl` in the service decides whether the destination is
 * safe. Repointing an endpoint is exactly as dangerous as creating one — a tenant
 * could otherwise create a safe URL and then PATCH it to `http://169.254.169.254/`,
 * which would defeat the create-time check entirely.
 *
 * `secret` is deliberately absent. Rotating a signing secret is a security action
 * with its own blast radius (every receiver must be updated in lockstep) and does
 * not belong in a generic PATCH.
 */
export class UpdateWebhookDto {
  /** New destination. Must be an absolute https URL on a public hostname. */
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(2048)
  url?: string;

  /** Replacement event subscription. Must contain at least one known event. */
  @IsOptional()
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @MaxLength(120, { each: true })
  events?: string[];

  /** `false` pauses delivery without deleting anything. */
  @IsOptional()
  @IsBoolean()
  active?: boolean;
}
