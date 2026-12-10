/**
 * Request headers a browser may send to the API cross-origin. Each one must be
 * listed here, or the browser blocks the request at preflight and it never
 * reaches the server. The symptom is a CORS failure, not a 401 or 403, so it
 * only appears in a real browser. Add a header here when a browser-facing route
 * starts reading it.
 */
export const CORS_ALLOWED_HEADERS: readonly string[] = [
  'Content-Type',
  'Authorization',
  // Listed or the browser blocks the request at preflight. See main.ts.
  'X-CSRF-Token',
  // Customer invoice session, issued after the one-time code (customer-portal).
  'X-Invoice-Session',
];
