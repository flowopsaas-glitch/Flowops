import type { AfcftaOriginRegime } from '@prisma/client';

/**
 * Pure AfCFTA Rules-of-Origin, tariff-quota, and outage-resilience rules.
 * Kept framework-free so edge cases test deterministically without mocks.
 */

export const AFCFTA_COMPLIANCE_QUOTA_BY_PLAN: Record<string, number> = {
  expired: 0,
  starter: 25, // Reachable only when an owner featureOverride enables afcftaCompliance
  professional: 250,
  professional_10: 500,
  professional_25: 1500,
  professional_50: 3000,
  enterprise: -1, // Unlimited
};

export const AFCFTA_REGIONAL_VALUE_CONTENT_MIN_PCT = 40;

export function complianceQuotaForPlan(effectivePlan?: string | null): number {
  const key = String(effectivePlan || 'starter').toLowerCase();
  return Object.prototype.hasOwnProperty.call(AFCFTA_COMPLIANCE_QUOTA_BY_PLAN, key)
    ? AFCFTA_COMPLIANCE_QUOTA_BY_PLAN[key]
    : 250;
}

/**
 * Prevents stored XSS (`javascript:`, `data:text/html`) or arbitrary local paths
 * in user-submitted documentUrl fields while supporting signed S3 URLs, HTTPS
 * document stores, and tenant `/uploads/` paths.
 */
export function isSafeDocumentUrl(rawUrl: string): boolean {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed || trimmed.length > 2048) return false;
  if (/^\/uploads\/[A-Za-z0-9._/-]+$/.test(trimmed)) return true;
  if (/^s3:\/\/[a-z0-9.-]+\/[^\s<>"{}|\\^`]+$/i.test(trimmed)) return true;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export function normalizeCountryCode(code: string): string {
  return String(code || '').trim().toUpperCase();
}

export function evaluateOriginEligibility(input: {
  originCountry: string;
  destinationCountry: string;
  originRegime: AfcftaOriginRegime;
  ruleOfOriginMet?: boolean;
  valueAddedPct?: number | null;
}): {
  crossBorder: boolean;
  eligibleForPreference: boolean;
  warnings: string[];
} {
  const origin = normalizeCountryCode(input.originCountry);
  const destination = normalizeCountryCode(input.destinationCountry);
  const crossBorder = origin !== destination;
  const warnings: string[] = [];

  if (!crossBorder) {
    warnings.push(
      `Origin and destination match (${origin}); preferential AfCFTA certificate is typically only required for cross-border dispatch.`,
    );
  }

  const meetsValueAdded =
    input.valueAddedPct == null || input.valueAddedPct >= AFCFTA_REGIONAL_VALUE_CONTENT_MIN_PCT;

  if (!meetsValueAdded) {
    warnings.push(
      `Regional value content (${input.valueAddedPct}%) is below the ${AFCFTA_REGIONAL_VALUE_CONTENT_MIN_PCT}% AfCFTA Appendix IV general benchmark; product-specific list rules may be required.`,
    );
  }

  const eligibleForPreference =
    crossBorder &&
    input.originRegime !== 'MFN_STANDARD' &&
    input.ruleOfOriginMet !== false &&
    meetsValueAdded;

  return { crossBorder, eligibleForPreference, warnings };
}

export function computeResiliencePosture(activeOutages: Array<{
  severity: string;
  offlineQueueFallback: boolean;
  backupPowerMode?: string | null;
}>): {
  mode: 'NORMAL' | 'DEGRADED_BACKUP' | 'OFFLINE_CONTINUITY';
  offlineFallbackRecommended: boolean;
  criticalOutages: number;
} {
  if (activeOutages.length === 0) {
    return {
      mode: 'NORMAL',
      offlineFallbackRecommended: false,
      criticalOutages: 0,
    };
  }

  const criticalOutages = activeOutages.filter((o) => o.severity === 'CRITICAL').length;
  const offlineFallbackRecommended = activeOutages.some((o) => o.offlineQueueFallback);
  return {
    mode: offlineFallbackRecommended || criticalOutages > 0 ? 'OFFLINE_CONTINUITY' : 'DEGRADED_BACKUP',
    offlineFallbackRecommended,
    criticalOutages,
  };
}
