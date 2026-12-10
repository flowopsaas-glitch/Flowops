/**
 * Public (unauthenticated) portal lookup helpers.
 *
 * The customer portal is reachable without a login, so its filters are the
 * only thing standing between the internet and a tenant's shipment data.
 * The previous inline filter had a hole: `?phone=%20%20` normalised to an
 * empty string, and `contains: ''` matches every row in the tenant.
 */

export interface WaybillTrackQuery {
  phone?: string;
  email?: string;
  tracking?: string;
}

/**
 * Build a tenant-scoped `where` clause for public waybill lookup.
 *
 * Returns `null` when the caller supplied no usable filter — the route MUST
 * treat that as "no results", never as "no filter" (which would dump the
 * whole tenant).
 */
export function buildWaybillTrackWhere(
  companyId: string,
  query: WaybillTrackQuery,
): Record<string, unknown> | null {
  if (!companyId) return null;

  const where: Record<string, unknown> = { companyId };

  const tracking =
    typeof query.tracking === "string" ? query.tracking.trim() : "";
  if (tracking) {
    where.trackingNumber = tracking;
    return where;
  }

  const OR: Record<string, unknown>[] = [];

  const phone =
    typeof query.phone === "string" ? query.phone.replace(/\s+/g, "") : "";
  // An empty or punctuation-only phone must never become `contains: ''`.
  // Digits only: a leading "+" is not a digit, so "+27825551" (8 digits) must not pass a 9-digit minimum.
  if (phone.replace(/\D/g, "").length >= MIN_PHONE_DIGITS) {
    OR.push({ senderPhone: { contains: phone } });
    OR.push({ recipientPhone: { contains: phone } });
  }

  const email = typeof query.email === "string" ? query.email.trim() : "";
  // Exact match only: a partial email would let anyone enumerate a tenant.
  if (email.includes("@")) {
    OR.push({ recipientEmail: { equals: email, mode: "insensitive" } });
  }

  if (OR.length === 0) return null;

  where.OR = OR;
  return where;
}

/**
 * Minimum digits before a phone search runs. A full South African mobile number is 10
 * digits, or 11 with the country code. A 4-digit fragment matched a substring of many
 * customers' numbers, so an attacker could enumerate a tenant. 9 is the shortest that
 * still means one person, and the lookup returns progress only (see the controller).
 */
export const MIN_PHONE_DIGITS = 9;
