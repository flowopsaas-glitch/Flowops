import { get, patch, post } from "./client";

export type AfcftaDocumentKind =
  | "CERTIFICATE_OF_ORIGIN"
  | "SUPPLIER_DECLARATION"
  | "BORDER_PERMIT"
  | "SADC_ORIGIN_FORM"
  | "CUSTOMS_CLEARANCE";

export type AfcftaOriginRegime =
  | "AFCFTA_PREFERENTIAL"
  | "SADC_PROTOCOL"
  | "SACU_COMMON"
  | "COMESA_PREFERENTIAL"
  | "EAC_PROTOCOL"
  | "ECOWAS_ETLS"
  | "MFN_STANDARD";

export type AfcftaComplianceStatus = "PENDING" | "VERIFIED" | "REJECTED" | "EXPIRED";

export type PowerOutageSeverity = "LOW" | "MODERATE" | "HIGH" | "CRITICAL";
export type PowerOutageStatus = "ACTIVE" | "MITIGATED" | "RESOLVED";

export interface AfcftaComplianceRecord {
  id: string;
  companyId: string;
  recordNumber: string;
  documentKind: AfcftaDocumentKind;
  originRegime: AfcftaOriginRegime;
  status: AfcftaComplianceStatus;
  originCountry: string;
  destinationCountry: string;
  corridorCode?: string | null;
  hsCode?: string | null;
  certificateRef?: string | null;
  documentUrl: string;
  ruleOfOriginMet: boolean;
  valueAddedPct?: number | null;
  tariffStandardPct?: number | null;
  tariffPreferentialPct?: number | null;
  estimatedDutySaving?: number | null;
  currency: string;
  shipmentFileId?: string | null;
  tripId?: string | null;
  verifiedByUserId?: string | null;
  verifiedAt?: string | null;
  rejectionReason?: string | null;
  expiresAt?: string | null;
  notes?: string | null;
  createdAt: string;
  updatedAt: string;
  eligibility?: {
    crossBorder: boolean;
    eligibleForPreference: boolean;
    warnings: string[];
  };
}

export interface PowerOutageEvent {
  id: string;
  companyId: string;
  eventCode: string;
  siteName: string;
  borderPostCode?: string | null;
  regionCountry: string;
  utilityStage?: string | null;
  severity: PowerOutageSeverity;
  status: PowerOutageStatus;
  backupPowerMode?: string | null;
  offlineQueueFallback: boolean;
  affectedSystemsJson?: string[] | null;
  startTime: string;
  expectedRestoreAt?: string | null;
  endTime?: string | null;
  description?: string | null;
  mitigationNotes?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AfcftaOverview {
  kpis: {
    totalRecords: number;
    verifiedCount: number;
    pendingCount: number;
    rejectedCount: number;
    preferentialCorridorsCount: number;
    estimatedDutySavingsTotal: number;
    quotaUsed: number;
    quotaLimit: number;
    quotaRemaining: number;
    activeOutagesCount: number;
    criticalOutagesCount: number;
  };
  resilience: {
    mode: "NORMAL" | "DEGRADED_BACKUP" | "OFFLINE_CONTINUITY";
    offlineFallbackRecommended: boolean;
    criticalOutages: number;
  };
  records: AfcftaComplianceRecord[];
  outages: PowerOutageEvent[];
}

export interface CreateAfcftaCompliancePayload {
  documentKind?: AfcftaDocumentKind;
  originRegime?: AfcftaOriginRegime;
  originCountry: string;
  destinationCountry: string;
  corridorCode?: string;
  hsCode?: string;
  certificateRef?: string;
  documentUrl: string;
  ruleOfOriginMet?: boolean;
  valueAddedPct?: number;
  tariffStandardPct?: number;
  tariffPreferentialPct?: number;
  estimatedDutySaving?: number;
  currency?: string;
  shipmentFileId?: string;
  tripId?: string;
  expiresAt?: string;
  notes?: string;
}

export interface VerifyAfcftaCompliancePayload {
  decision: "VERIFY" | "REJECT";
  rejectionReason?: string;
  certificateRef?: string;
  notes?: string;
}

export interface LogPowerOutagePayload {
  siteName: string;
  borderPostCode?: string;
  regionCountry?: string;
  utilityStage?: string;
  severity?: PowerOutageSeverity;
  backupPowerMode?: string;
  offlineQueueFallback?: boolean;
  affectedSystems?: string[];
  startTime?: string;
  expectedRestoreAt?: string;
  description?: string;
}

export interface ResolvePowerOutagePayload {
  status?: "MITIGATED" | "RESOLVED";
  backupPowerMode?: string;
  offlineQueueFallback?: boolean;
  mitigationNotes?: string;
  endTime?: string;
}

export const getAfcftaOverview = () => get<AfcftaOverview>("/afcfta/overview");

export const listAfcftaCompliance = (status?: AfcftaComplianceStatus) =>
  get<AfcftaComplianceRecord[]>("/afcfta/compliance", status ? { status } : undefined);

export const createAfcftaCompliance = (payload: CreateAfcftaCompliancePayload) =>
  post<AfcftaComplianceRecord>("/afcfta/compliance", payload);

export const verifyAfcftaCompliance = (id: string, payload: VerifyAfcftaCompliancePayload) =>
  patch<AfcftaComplianceRecord>(`/afcfta/compliance/${id}/verify`, payload);

export const listPowerOutages = (activeOnly = false) =>
  get<PowerOutageEvent[]>("/afcfta/outage", activeOnly ? { activeOnly: "true" } : undefined);

export const logPowerOutage = (payload: LogPowerOutagePayload) =>
  post<PowerOutageEvent>("/afcfta/outage", payload);

export const resolvePowerOutage = (id: string, payload: ResolvePowerOutagePayload) =>
  patch<PowerOutageEvent>(`/afcfta/outage/${id}/resolve`, payload);
