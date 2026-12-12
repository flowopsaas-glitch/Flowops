/**
 * How long after delivery a customer may start a return. Decided 2026-11-08: 30 days, and day 30
 * is inside the window. The window closes at the end of that Johannesburg calendar day.
 * A return link emailed at delivery is valid for this window only. Past it, the public return
 * routes refuse, so an old link stops working without anyone revoking it.
 */
export const RETURN_WINDOW_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Africa/Johannesburg is UTC+2 all year and has no daylight saving, so a fixed offset is exact.
 * The window is counted in local calendar days, not in 24-hour spans: a parcel delivered at 00:10
 * and one delivered at 23:50 on the same day close at the same moment.
 */
const SAST_OFFSET_MS = 2 * 60 * 60 * 1000;

/**
 * Tolerance for a delivery time a little ahead of the server clock. Anything further in the
 * future is refused, because a delivery cannot happen after the moment we check it.
 */
const CLOCK_SKEW_MS = 60 * 1000;

/**
 * How long one automatic delivery email holds the link claim. A send normally settles in seconds;
 * the lease only has to outlive a slow send, so a crashed one cannot hold the waybill for long.
 */
export const RETURN_LINK_CLAIM_LEASE_MS = 5 * 60 * 1000;

function toMillis(value: Date | string | null | undefined): number | null {
  if (value == null) return null;
  const ms = new Date(value).getTime();
  return Number.isNaN(ms) ? null : ms;
}

/**
 * The moment the return window starts: the proof-of-delivery time when one is recorded, otherwise
 * the first DELIVERED scan. It never falls back to `updatedAt`, because any later edit to the
 * waybill would move the window. A scan is recorded at or after the real delivery, so the fallback
 * can only shorten the window for the customer, never extend it. Null means there is no delivery
 * time to measure from, and the caller must say so rather than guess.
 */
export function deliveryAnchor(
  podDeliveredAt: Date | string | null | undefined,
  firstDeliveredScanAt: Date | string | null | undefined,
): Date | null {
  const pod = toMillis(podDeliveredAt);
  if (pod !== null) return new Date(pod);
  const scan = toMillis(firstDeliveredScanAt);
  if (scan !== null) return new Date(scan);
  return null;
}

/**
 * The last instant of the window: the final millisecond of the Johannesburg calendar day that is
 * RETURN_WINDOW_DAYS after the anchor's own day. Null when there is no readable anchor.
 */
export function returnWindowEndsAt(anchor: Date | string | null | undefined): Date | null {
  const start = toMillis(anchor);
  if (start === null) return null;
  const sastDay = Math.floor((start + SAST_OFFSET_MS) / DAY_MS);
  const nextDayStartUtc = (sastDay + RETURN_WINDOW_DAYS + 1) * DAY_MS - SAST_OFFSET_MS;
  return new Date(nextDayStartUtc - 1);
}

/**
 * True when `now` is inside the window that starts at `anchor`. No anchor means refused: the
 * window cannot be measured, so the safe answer is no.
 */
export function isWithinReturnWindow(
  anchor: Date | string | null | undefined,
  now: Date = new Date(),
): boolean {
  const start = toMillis(anchor);
  const end = returnWindowEndsAt(anchor);
  if (start === null || end === null) return false;
  const at = now.getTime();
  return at >= start - CLOCK_SKEW_MS && at <= end.getTime();
}
