/**
 * The body of one GPS ping to POST /driver-portal/gps.
 *
 * `recordedAt` is the GNSS fix time (`GeolocationPosition.timestamp`). The server uses it to
 * tell a late, buffered fix from a current one, so a fix queued offline must keep it. Without
 * it the server stamps arrival time, and the old position looks current.
 *
 * The ranges here mirror the server's DTO. A fix the server would refuse is not queued, so it
 * cannot sit in the outbox and replay as a refusal.
 */
export type GpsFix = {
  latitude: number | null;
  longitude: number | null;
  speed: number | null;
  /** Fix time, in ms since the epoch, as the device recorded it. */
  fixedAt: number | null;
  /** Horizontal accuracy radius in metres. */
  accuracy: number | null;
};

export type GpsPingBody = {
  lat: number;
  lng: number;
  speed: number;
  accuracy?: number;
  recordedAt?: string;
};

const MAX_SPEED_MS = 200;
const MAX_ACCURACY_M = 100_000;

export function buildGpsPing(fix: GpsFix): GpsPingBody | null {
  const { latitude: lat, longitude: lng } = fix;
  if (lat == null || lng == null) return null;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;

  const speed =
    fix.speed != null && Number.isFinite(fix.speed) ? Math.min(Math.max(fix.speed, 0), MAX_SPEED_MS) : 0;
  const body: GpsPingBody = { lat, lng, speed };

  if (fix.accuracy != null && Number.isFinite(fix.accuracy) && fix.accuracy >= 0 && fix.accuracy <= MAX_ACCURACY_M) {
    body.accuracy = fix.accuracy;
  }
  if (fix.fixedAt != null && Number.isFinite(fix.fixedAt)) {
    body.recordedAt = new Date(fix.fixedAt).toISOString();
  }
  return body;
}
