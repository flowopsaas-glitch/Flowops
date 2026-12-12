import { deliveryAnchor, isWithinReturnWindow, returnWindowEndsAt, RETURN_WINDOW_DAYS } from './return-window';

// Johannesburg is UTC+2 with no daylight saving. All the instants below are written in UTC.
// Delivered 2026-11-01 10:00 SAST. Day 30 is 2026-12-01, which closes at 23:59:59.999 SAST.
const DELIVERED = new Date('2026-11-01T08:00:00Z');
const WINDOW_LAST_MS = new Date('2026-12-01T21:59:59.999Z');
const FIRST_MS_AFTER = new Date('2026-12-01T22:00:00Z');

describe('return window', () => {
  it('is 30 days', () => {
    expect(RETURN_WINDOW_DAYS).toBe(30);
  });

  it('is open on the day of delivery and through all of day 30', () => {
    expect(isWithinReturnWindow(DELIVERED, DELIVERED)).toBe(true);
    expect(isWithinReturnWindow(DELIVERED, new Date('2026-12-01T10:00:00Z'))).toBe(true);
    expect(isWithinReturnWindow(DELIVERED, WINDOW_LAST_MS)).toBe(true);
  });

  it('closes at the end of Johannesburg day 30, to the millisecond', () => {
    expect(isWithinReturnWindow(DELIVERED, FIRST_MS_AFTER)).toBe(false);
  });

  it('counts calendar days in Johannesburg, so the time of day does not move the close', () => {
    // Delivered at 00:10 SAST and at 23:50 SAST on the same day: both close at the same instant.
    const early = new Date('2026-10-31T22:10:00Z');
    const late = new Date('2026-11-01T21:50:00Z');
    expect(returnWindowEndsAt(early)?.toISOString()).toBe(WINDOW_LAST_MS.toISOString());
    expect(returnWindowEndsAt(late)?.toISOString()).toBe(WINDOW_LAST_MS.toISOString());
  });

  it('refuses a missing or unreadable anchor, because the window cannot be measured', () => {
    expect(isWithinReturnWindow(null, DELIVERED)).toBe(false);
    expect(isWithinReturnWindow(undefined, DELIVERED)).toBe(false);
    expect(isWithinReturnWindow('not a date', DELIVERED)).toBe(false);
    expect(returnWindowEndsAt(null)).toBeNull();
    expect(returnWindowEndsAt('not a date')).toBeNull();
  });

  it('refuses an anchor well in the future, and allows a small clock skew', () => {
    expect(isWithinReturnWindow(new Date(DELIVERED.getTime() + 60 * 60 * 1000), DELIVERED)).toBe(false);
    expect(isWithinReturnWindow(new Date(DELIVERED.getTime() + 30 * 1000), DELIVERED)).toBe(true);
  });
});

describe('deliveryAnchor', () => {
  const SCAN = new Date('2026-11-02T09:15:00Z');

  it('prefers the proof-of-delivery time', () => {
    expect(deliveryAnchor(DELIVERED, SCAN)?.toISOString()).toBe(DELIVERED.toISOString());
  });

  it('falls back to the first DELIVERED scan when there is no proof-of-delivery time', () => {
    expect(deliveryAnchor(null, SCAN)?.toISOString()).toBe(SCAN.toISOString());
    expect(deliveryAnchor(undefined, SCAN)?.toISOString()).toBe(SCAN.toISOString());
  });

  it('returns null when neither time is recorded, so the caller can name the refusal', () => {
    expect(deliveryAnchor(null, null)).toBeNull();
    expect(deliveryAnchor(undefined, undefined)).toBeNull();
  });

  it('treats an unreadable time as missing', () => {
    expect(deliveryAnchor('not a date', SCAN)?.toISOString()).toBe(SCAN.toISOString());
    expect(deliveryAnchor('not a date', 'not a date')).toBeNull();
  });
});
