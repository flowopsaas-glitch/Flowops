import { IsISO8601, IsNumber, IsOptional, Max, Min } from 'class-validator';

/**
 * A GPS ping from the driver's phone.
 *
 * `recordedAt` is the GNSS fix time as the phone reports it (`GeolocationPosition.timestamp`).
 * It is optional for old app versions, which send no fix time. The server then treats the
 * ping as recorded on arrival, as it did before.
 *
 * Ranges are checked here, not left to the client. The browser's own coordinates are
 * checked too, but the server is what stores them and what the maps show.
 */
export class DriverGpsPingDto {
  @IsNumber() @Min(-90) @Max(90) lat: number;
  @IsNumber() @Min(-180) @Max(180) lng: number;
  @IsOptional() @IsNumber() @Min(0) @Max(200) speed?: number;
  /** Horizontal accuracy radius in metres, from the phone. */
  @IsOptional() @IsNumber() @Min(0) @Max(100_000) accuracy?: number;
  /** Strict: the validator's default accepts 2026-02-30 and reads it as 2 March. */
  @IsOptional() @IsISO8601({ strict: true }) recordedAt?: string;
}
