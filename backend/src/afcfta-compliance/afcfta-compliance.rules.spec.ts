import { AfcftaOriginRegime } from '@prisma/client';
import {
  complianceQuotaForPlan,
  computeResiliencePosture,
  evaluateOriginEligibility,
  isSafeDocumentUrl,
  normalizeCountryCode,
} from './afcfta-compliance.rules';

describe('afcfta-compliance.rules', () => {
  describe('complianceQuotaForPlan', () => {
    it('maps every plan tier cleanly with enterprise unlimited (-1) and expired closed (0)', () => {
      expect(complianceQuotaForPlan('expired')).toBe(0);
      expect(complianceQuotaForPlan('starter')).toBe(25);
      expect(complianceQuotaForPlan('professional')).toBe(250);
      expect(complianceQuotaForPlan('professional_10')).toBe(500);
      expect(complianceQuotaForPlan('professional_25')).toBe(1500);
      expect(complianceQuotaForPlan('professional_50')).toBe(3000);
      expect(complianceQuotaForPlan('enterprise')).toBe(-1);
    });
  });

  describe('isSafeDocumentUrl', () => {
    it('accepts https, http, s3, and tenant /uploads/ paths while rejecting XSS schemes', () => {
      expect(isSafeDocumentUrl('https://cdn.flowops.africa/certs/afc-01.pdf')).toBe(true);
      expect(isSafeDocumentUrl('s3://flowops-vault/co/2026/cert.pdf')).toBe(true);
      expect(isSafeDocumentUrl('/uploads/certs/za-ke-001.pdf')).toBe(true);
      expect(isSafeDocumentUrl('javascript:alert(1)')).toBe(false);
      expect(isSafeDocumentUrl('data:text/html,<script>alert(1)</script>')).toBe(false);
      expect(isSafeDocumentUrl('')).toBe(false);
    });
  });

  describe('evaluateOriginEligibility', () => {
    it('marks cross-border AfCFTA shipment with >= 40% regional content as eligible', () => {
      const result = evaluateOriginEligibility({
        originCountry: 'za',
        destinationCountry: 'ke',
        originRegime: AfcftaOriginRegime.AFCFTA_PREFERENTIAL,
        valueAddedPct: 55,
      });
      expect(result.crossBorder).toBe(true);
      expect(result.eligibleForPreference).toBe(true);
      expect(result.warnings).toHaveLength(0);
    });

    it('warns on same-country dispatch or < 40% regional value content', () => {
      const result = evaluateOriginEligibility({
        originCountry: 'ZA',
        destinationCountry: 'za',
        originRegime: AfcftaOriginRegime.SADC_PROTOCOL,
        valueAddedPct: 28,
      });
      expect(result.crossBorder).toBe(false);
      expect(result.eligibleForPreference).toBe(false);
      expect(result.warnings).toHaveLength(2);
    });
  });

  describe('computeResiliencePosture', () => {
    it('returns NORMAL when no outages are active', () => {
      expect(computeResiliencePosture([])).toEqual({
        mode: 'NORMAL',
        offlineFallbackRecommended: false,
        criticalOutages: 0,
      });
    });

    it('switches to OFFLINE_CONTINUITY when critical or fallback-enabled outages exist', () => {
      expect(
        computeResiliencePosture([
          { severity: 'CRITICAL', offlineQueueFallback: true, backupPowerMode: 'GENERATOR' },
        ]),
      ).toEqual({
        mode: 'OFFLINE_CONTINUITY',
        offlineFallbackRecommended: true,
        criticalOutages: 1,
      });
    });

    it('uses DEGRADED_BACKUP for non-critical generator/solar backup without offline queue switch', () => {
      expect(
        computeResiliencePosture([
          { severity: 'LOW', offlineQueueFallback: false, backupPowerMode: 'SOLAR_BATTERY' },
        ]),
      ).toEqual({
        mode: 'DEGRADED_BACKUP',
        offlineFallbackRecommended: false,
        criticalOutages: 0,
      });
    });
  });

  describe('normalizeCountryCode', () => {
    it('upper-cases and trims country codes', () => {
      expect(normalizeCountryCode(' za ')).toBe('ZA');
    });
  });
});
