import { IsString, IsOptional, IsBoolean, IsNumber, Max, Min } from 'class-validator';

export class CreateDriverDto {
  @IsString() name: string;
  // Phone is strongly recommended (the driver portal logs in with phone + PIN),
  // but not hard-required at create time — a dispatcher may add a driver before
  // their number is confirmed. The UI flags it as needed for portal login.
  @IsOptional() @IsString() phone?: string;
  @IsOptional() @IsString() email?: string;
  @IsOptional() @IsString() vehicleType?: string;
  @IsOptional() @IsString() vehicleReg?: string;
  @IsOptional() @IsString() licenseNumber?: string;
  @IsOptional() @IsString() idNumber?: string;
  @IsOptional() @IsString() pin?: string;
}

export class UpdateDriverDto {
  @IsOptional() @IsString() name?: string;
  @IsOptional() @IsString() phone?: string;
  @IsOptional() @IsString() email?: string;
  @IsOptional() @IsString() vehicleType?: string;
  @IsOptional() @IsString() vehicleReg?: string;
  @IsOptional() @IsString() licenseNumber?: string;
  @IsOptional() @IsString() status?: string;
  @IsOptional() @IsBoolean() isActive?: boolean;
  @IsOptional() @IsString() pin?: string;
}

/**
 * Ranges are checked here. The service stores lat and lng as they arrive, and the maps read
 * them without a server-side check, so a value out of range would be drawn wherever it lands.
 * Speed is km/h, as the live-tracking session stores it.
 */
export class UpdateDriverLocationDto {
  @IsNumber() @Min(-90) @Max(90) lat: number;
  @IsNumber() @Min(-180) @Max(180) lng: number;
  @IsOptional() @IsNumber() @Min(0) @Max(400) speed?: number;
  @IsOptional() @IsNumber() @Min(0) @Max(360) heading?: number;
}
