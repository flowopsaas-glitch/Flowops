import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { UpdateDriverLocationDto } from '../drivers/dto/create-driver.dto';
import { UpdateLocationDto } from '../live-tracking/dto/live-tracking.dto';

/**
 * A position outside the globe is stored and drawn. These DTOs are the only check the server
 * makes before a lat/lng reaches the database, so the bounds are tested here.
 */
const check = async (cls: any, body: Record<string, unknown>) =>
  (await validate(plainToInstance(cls, body))).length;

describe.each([
  ['drivers :id/location', UpdateDriverLocationDto],
  ['live-tracking sessions/:id/location', UpdateLocationDto],
])('%s bounds', (_name, cls) => {
  it('accepts a position on the globe, including the edges', async () => {
    expect(await check(cls, { lat: -26.2, lng: 28.0 })).toBe(0);
    expect(await check(cls, { lat: 90, lng: 180 })).toBe(0);
    expect(await check(cls, { lat: -90, lng: -180 })).toBe(0);
  });

  it('refuses a latitude or longitude outside the globe', async () => {
    expect(await check(cls, { lat: 90.0001, lng: 0 })).toBeGreaterThan(0);
    expect(await check(cls, { lat: -91, lng: 0 })).toBeGreaterThan(0);
    expect(await check(cls, { lat: 0, lng: 180.5 })).toBeGreaterThan(0);
    expect(await check(cls, { lat: 0, lng: -999 })).toBeGreaterThan(0);
  });

  it('refuses a non-finite coordinate', async () => {
    expect(await check(cls, { lat: Number.NaN, lng: 0 })).toBeGreaterThan(0);
    expect(await check(cls, { lat: 0, lng: Number.POSITIVE_INFINITY })).toBeGreaterThan(0);
  });

  it('refuses a speed or heading outside its range, and accepts it at the edge', async () => {
    expect(await check(cls, { lat: 0, lng: 0, speed: -1 })).toBeGreaterThan(0);
    expect(await check(cls, { lat: 0, lng: 0, speed: 401 })).toBeGreaterThan(0);
    expect(await check(cls, { lat: 0, lng: 0, speed: 400 })).toBe(0);
    expect(await check(cls, { lat: 0, lng: 0, heading: 361 })).toBeGreaterThan(0);
    expect(await check(cls, { lat: 0, lng: 0, heading: 360 })).toBe(0);
  });
});
