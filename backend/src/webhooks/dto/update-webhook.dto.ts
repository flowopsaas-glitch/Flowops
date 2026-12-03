import {
  ArrayMaxSize,
  ArrayNotEmpty,
  IsArray,
  IsBoolean,
  IsString,
  MaxLength,
  MinLength,
  ValidateIf,
} from 'class-validator';

/**
 * Request body for editing a webhook endpoint.
 *
 * Every field is optional: this is a PATCH, so a request may pause an endpoint,
 * repoint it, re-subscribe it, or any combination.
 *
 * WHY `@ValidateIf` INSTEAD OF `@IsOptional()`
 * --------------------------------------------
 * `@IsOptional()` skips every validator when the value is `null` *or* `undefined`.
 * That is not what an absent field means here — for these three fields `null` is
 * not a legal value at all, and letting it through produced three distinct bugs:
 *
 *   { "active": null }  → passed straight to Prisma. The column is non-nullable
 *                         in intent but a mixed `{active: null}` write succeeded
 *                         against the request, and the empty-body path then
 *                         returned `active: null` to the client.
 *   { "events": null }  → `dto.events.filter` threw a TypeError → HTTP 500. A
 *                         caller error surfaced as a server fault.
 *   { "url": null }     → 400, but by accident: `assertSafeOutboundUrl` rejects
 *                         a non-string. The DTO should have caught it first.
 *
 * `@ValidateIf((_o, v) => v !== undefined)` runs the validators whenever the key
 * is present, `null` included, so a null is rejected as a 400 by the type check
 * rather than crashing somewhere downstream. An absent key still passes.
 *
 * The alternative — normalising `null` to `undefined` somewhere — was rejected:
 * it turns "you sent something illegal" into "we silently did nothing", which is
 * the failure mode this endpoint was added to remove.
 *
 * WHY `url` IS VALIDATED TWICE
 * ----------------------------
 * `@IsString`/`@MaxLength` bound the input; `assertSafeOutboundUrl` in the
 * service decides whether the destination is safe. Repointing an endpoint is
 * exactly as dangerous as creating one — a tenant could otherwise create a safe
 * URL and then PATCH it to `http://169.254.169.254/`, defeating the create-time
 * check entirely.
 *
 * `secret` is deliberately absent. Rotating a signing secret is a security action
 * with its own blast radius (every receiver must be updated in lockstep) and does
 * not belong in a generic PATCH.
 */
export class UpdateWebhookDto {
  /** New destination. Must be an absolute https URL on a public hostname. */
  @ValidateIf((_o, value) => value !== undefined)
  @IsString()
  @MinLength(1)
  @MaxLength(2048)
  url?: string;

  /**
   * Replacement event subscription. Must contain at least one known event.
   *
   * Caps match `CreateWebhookDto` exactly: 50 entries and 100 characters each.
   * Diverging — this DTO briefly allowed 120 — would mean a value the create path
   * rejects could be stored by an edit, so the same endpoint would be legal to
   * PATCH onto and illegal to create. The longest real catalog event is 36
   * characters (`rail.telemetry.device_status_changed`).
   */
  @ValidateIf((_o, value) => value !== undefined)
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @MaxLength(100, { each: true })
  events?: string[];

  /** `false` pauses delivery without deleting anything. */
  @ValidateIf((_o, value) => value !== undefined)
  @IsBoolean()
  active?: boolean;
}
