import { IsString, IsOptional, IsNumber, Max, Min } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class StartTrackingDto {
  @ApiProperty() @IsString() driverId: string;
  @ApiPropertyOptional() @IsOptional() @IsString() vehicleId?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() manifestId?: string;
  @ApiPropertyOptional() @IsOptional() @IsNumber() @Min(0) @Max(10_000) totalStops?: number;
}

export class UpdateLocationDto {
  @ApiProperty() @IsNumber() @Min(-90) @Max(90) lat: number;
  @ApiProperty() @IsNumber() @Min(-180) @Max(180) lng: number;
  /** km/h, as the session stores it. */
  @ApiPropertyOptional() @IsOptional() @IsNumber() @Min(0) @Max(400) speed?: number;
  @ApiPropertyOptional() @IsOptional() @IsNumber() @Min(0) @Max(360) heading?: number;
}

export class StopCompletedDto {
  @ApiPropertyOptional() @IsOptional() @IsNumber() distanceCovered?: number;
}
