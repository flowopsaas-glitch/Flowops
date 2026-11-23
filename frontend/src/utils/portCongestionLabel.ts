/**
 * How a port congestion reading is described to a customer.
 *
 * WHY THIS EXISTS
 * ---------------
 * Two defects sat in ShipmentFile.tsx, both of them leaking implementation
 * detail into a sentence a forwarder reads:
 *
 *   1. `congestionLevel.toLowerCase()` turned the SCREAMING_CASE wire enum into
 *      text: "critical congestion". The enum is shouting because it is a token,
 *      not because the word is emphasised — so the case of a VALUE was deciding
 *      the case of a SENTENCE.
 *
 *   2. The badge printed `track.portCongestion.source` directly, so a live
 *      reading rendered the provider id: `datadocked`. That is an
 *      implementation detail and means nothing in a shipment file. The badge's
 *      actual job is to answer "is this measured, or is it a reference figure?"
 *
 * Pure functions, no React, so they can be tested directly and cannot drift
 * between the two pages that render a reading.
 */

/** Wire enum -> the word a person reads. Unknown values are not invented. */
const CONGESTION_LABEL: Record<string, string> = {
  LOW: "Low",
  MEDIUM: "Moderate",
  HIGH: "High",
  CRITICAL: "Critical",
  UNKNOWN: "Unknown",
};

/**
 * Sentence-case label for a congestion level.
 *
 * "MEDIUM" reads as "Moderate" rather than "Medium": the scale describes
 * congestion, and "moderate congestion" is what a forwarder would say. Any
 * value not in the map is returned title-cased rather than dropped — a new
 * enum member must still render something, and silently showing nothing is
 * how the original blank-where-a-number-belongs problem starts.
 */
export function labelCase(level: string | null | undefined): string {
  if (!level) return "Unknown";
  const known = CONGESTION_LABEL[level];
  if (known) return known;
  // Title-case an unknown token without inventing a word for it.
  const lower = level.toLowerCase().replace(/_/g, " ");
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}

/**
 * Badge text for a reading's `source`.
 *
 * `static` is the labelled fallback table (a reference figure, not a
 * measurement). Anything else is a live reading from a provider, and the
 * provider's NAME is not the customer's business — that it is live is.
 */
export function sourceLabel(source: string | null | undefined): string {
  if (!source) return "unknown";
  if (source === "static") return "reference only";
  return "live";
}
