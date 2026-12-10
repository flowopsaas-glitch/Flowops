/**
 * A `Waybill` row carries three bearer capabilities, each with one job:
 *
 *  - `ratingToken`: the public rating link (`GET /rate/:token`). Whoever holds it
 *    can file that delivery's customer rating, and a fabricated five-star rating
 *    is indistinguishable from a real one in every scorecard.
 *  - `liveTrackingToken`: the live tracking page (`GET /dispatch/live/:token`).
 *    It shows where the parcel is, and it is shared with the customer.
 *  - `returnToken`: the return view and, for a delivered parcel, a return request
 *    (`GET /returns-portal/return/:token`). Staff mint it once and send it out.
 *
 * Each is meant to reach a named audience through a named route: the customer (by
 * SMS, email or the link the dispatcher hands over), and the staff member who
 * deliberately asks for it. Prisma's `include:` narrows relations but still
 * returns every scalar column, so all three rode along on every row-shaped
 * response - the waybill list and detail, the driver's active-waybill feed, and
 * the create / update / delivery / risk / proof-of-collection writes. The detail
 * route is open to DRIVER, USER, WAREHOUSE and AGENT, so the staff role that mints
 * a credential is not the only role that could read it afterwards.
 *
 * Strip at the response boundary only. Internal consumers - the notification
 * fan-out, the Shopify push, the websocket emit, a route's own write - must keep
 * receiving the row they were handed, or the outbound link silently stops going out.
 */
export const CAPABILITY_TOKEN_FIELDS = ['ratingToken', 'liveTrackingToken', 'returnToken'] as const;

export function withoutCapabilityTokens<T>(row: T): T {
  if (!row || typeof row !== 'object') return row;
  const safe: Record<string, unknown> = { ...(row as Record<string, unknown>) };
  for (const field of CAPABILITY_TOKEN_FIELDS) delete safe[field];
  return safe as T;
}
