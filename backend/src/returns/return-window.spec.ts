import { isWithinReturnWindow, returnWindowEndsAt, RETURN_WINDOW_DAYS } from './return-window';

const DAY = 24 * 60 * 60 * 1000;
const DELIVERED = new Date('2026-11-01T10:00:00Z');

describe('return window', () => {
  it('is 30 days', () => {
    expect(RETURN_WINDOW_DAYS).toBe(30);
  });

  it('is open on the day of delivery and up to the 30th day', () => {
    expect(isWithinReturnWindow(DELIVERED, new Date(DELIVERED.getTime()))).toBe(true);
    expect(isWithinReturnWindow(DELIVERED, new Date(DELIVERED.getTime() + 30 * DAY))).toBe(true);
  });

  it('closes after 30 days, to the millisecond', () => {
    expect(isWithinReturnWindow(DELIVERED, new Date(DELIVERED.getTime() + 30 * DAY + 1))).toBe(false);
  });

  it('refuses a delivery with no recorded time, because the window cannot be measured', () => {
    expect(isWithinReturnWindow(null, DELIVERED)).toBe(false);
    expect(isWithinReturnWindow(undefined, DELIVERED)).toBe(false);
    expect(returnWindowEndsAt(null)).toBeNull();
  });

  it('refuses an unreadable delivery time', () => {
    expect(isWithinReturnWindow('not a date', DELIVERED)).toBe(false);
    expect(returnWindowEndsAt('not a date')).toBeNull();
  });

  it('refuses a delivery time well in the future, and allows a small clock skew', () => {
    expect(isWithinReturnWindow(new Date(DELIVERED.getTime() + 60 * 60 * 1000), DELIVERED)).toBe(false);
    expect(isWithinReturnWindow(new Date(DELIVERED.getTime() + 30 * 1000), DELIVERED)).toBe(true);
  });

  it('reports the closing instant as delivery plus 30 days', () => {
    expect(returnWindowEndsAt(DELIVERED)?.toISOString()).toBe(new Date(DELIVERED.getTime() + 30 * DAY).toISOString());
  });
});
