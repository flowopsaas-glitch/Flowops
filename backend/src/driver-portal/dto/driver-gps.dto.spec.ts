import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { DriverGpsPingDto } from './driver-gps.dto';

/**
 * The GPS ping DTO on its own, so these checks run without loading the service and its Prisma enums.
 */
const errorsFor = async (body: Record<string, unknown>) =>
  (await validate(plainToInstance(DriverGpsPingDto, { lat: 0, lng: 0, ...body }))).length;

describe('DriverGpsPingDto.recordedAt', () => {
  it('accepts a real time', async () => {
    expect(await errorsFor({ recordedAt: '2026-11-08T09:00:00.000Z' })).toBe(0);
  });

  it('accepts the last real day of February, which is a leap day only in leap years', async () => {
    expect(await errorsFor({ recordedAt: '2026-02-28T12:00:00.000Z' })).toBe(0);
    expect(await errorsFor({ recordedAt: '2028-02-29T12:00:00.000Z' })).toBe(0);
  });

  it('refuses a calendar date that does not exist', async () => {
    // The validator's default accepts 30 February and the service reads it as 2 March.
    expect(await errorsFor({ recordedAt: '2026-02-30T12:00:00.000Z' })).toBeGreaterThan(0);
    expect(await errorsFor({ recordedAt: '2027-02-29T12:00:00.000Z' })).toBeGreaterThan(0);
    expect(await errorsFor({ recordedAt: '2026-13-01T12:00:00.000Z' })).toBeGreaterThan(0);
  });
});
