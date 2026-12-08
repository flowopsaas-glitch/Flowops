/**
 * Options shared by the production bootstrap (`main.ts`) and the tests that
 * must match it.
 *
 * `rawBody: true` keeps the exact request bytes on `req.rawBody`. Webhook
 * signature checks (Paystack HMAC-SHA512, WhatsApp HMAC-SHA256, Shopify and
 * WooCommerce HMAC) are computed over the bytes the provider signed. Without
 * this option `req.rawBody` is undefined, and the callers fall back to
 * re-serialising the parsed JSON. That fallback signs a different byte string
 * whenever the provider's encoding differs (escaped unicode, slashes,
 * whitespace), and the Shopify and WooCommerce callers fall back to an empty
 * buffer, which rejects every webhook.
 */
export const HTTP_BOOTSTRAP_OPTIONS = Object.freeze({
  bufferLogs: true,
  rawBody: true,
} as const);
