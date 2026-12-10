/**
 * A `Driver` row carries the driver's PORTAL LOGIN CREDENTIAL and its session state.
 *
 *  - `driverPin`: bcrypt hash of the 4-6 digit portal PIN. A 4-6 digit PIN has at most
 *    10^6 combinations, so cracking the hash offline takes seconds. Serving it is much
 *    closer to serving the PIN than to serving a password hash.
 *  - `ratingToken`: a bearer capability for the driver's customer rating.
 *  - `activeSessionId`: the `sid` a driver token must match (single active session).
 *    `lastLoginIp` and `lastLoginUserAgent` are the login audit of that session.
 *    The PIN lockout counters (`failedPinAttempts`, `pinLockedUntil`) are NOT here: dispatch
 *    must see a locked driver, and they carry no secret.
 *
 * Nothing that serves a response needs these. AuthService reads the driver from Prisma
 * when it verifies a PIN, and the driver guard checks the session itself. The drivers
 * screen used `!!driverPin` for its PIN badge, so the redacted row carries the derived
 * `hasPinSet` boolean instead, the same shape this repo uses for other credentials.
 *
 * Every response that carries a driver - a driver list, a shipment, a manifest, a
 * collection, the collections sync feed - goes through here. A nested `include: { driver: true }`
 * is the same whole row, so it needs the same treatment as a top-level one.
 */
export const DRIVER_SECRET_FIELDS = [
  'driverPin',
  'ratingToken',
  'activeSessionId',
  'lastLoginIp',
  'lastLoginUserAgent',
] as const;

export function withoutDriverSecrets<T>(driver: T): T {
  if (!driver || typeof driver !== 'object') return driver;
  const { driverPin, ...rest } = driver as Record<string, unknown>;
  const safe: Record<string, unknown> = { ...rest };
  for (const field of DRIVER_SECRET_FIELDS) delete safe[field];
  return { ...safe, hasPinSet: Boolean(driverPin) } as T;
}

/** Redacts the `driver` relation of a row (a shipment, manifest or collection). */
export function withRedactedDriver<T extends { driver?: unknown }>(row: T): T {
  if (!row || typeof row !== 'object' || !row.driver) return row;
  return { ...row, driver: withoutDriverSecrets(row.driver) };
}
