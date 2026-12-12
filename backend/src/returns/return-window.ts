/**
 * How long after delivery a customer may start a return. Decided 2026-11-08: 30 days.
 * A return link that is emailed at delivery is valid for this window only. Past it, the
 * public return routes refuse, so an old link stops working without anyone revoking it.
 */
export const RETURN_WINDOW_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Tolerance for a delivery time a little ahead of the server clock. Anything further in the
 * future is refused, because a delivery cannot happen after the moment we check it.
 */
const CLOCK_SKEW_MS = 60 * 1000;

/**
 * True when `now` is inside the window that starts at `deliveredAt`. A delivery with no
 * recorded time is refused: the window cannot be measured, so the safe answer is no.
 */
export function isWithinReturnWindow(
  deliveredAt: Date | string | null | undefined,
  now: Date = new Date(),
): boolean {
  if (deliveredAt == null) return false;
  const delivered = new Date(deliveredAt).getTime();
  if (Number.isNaN(delivered)) return false;
  const elapsed = now.getTime() - delivered;
  return elapsed >= -CLOCK_SKEW_MS && elapsed <= RETURN_WINDOW_DAYS * DAY_MS;
}

/** When the window closes, or null when there is no delivery time to measure from. */
export function returnWindowEndsAt(deliveredAt: Date | string | null | undefined): Date | null {
  if (deliveredAt == null) return null;
  const delivered = new Date(deliveredAt).getTime();
  if (Number.isNaN(delivered)) return null;
  return new Date(delivered + RETURN_WINDOW_DAYS * DAY_MS);
}
