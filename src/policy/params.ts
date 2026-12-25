/**
 * Kiorly Pay policy parameters (D-FIN-PAYOUT-REVERSAL-1, D-FIN-SUSPENDED-PAYOUT-1; design section 6).
 *
 * Rule: this file declares STRUCTURE only. No legal, regulatory or commercial value is ever supplied here: every parameter starts with
 * `value: null` and `status: 'UNVALIDATED'`. A value becomes usable only when counsel-designated validation (D-FIN-LEGAL-VALIDATION-1) marks it
 * VALIDATED for a country; until then the legal gate (gate.ts) keeps the dependent operation INACTIVE_UNVALIDATED.
 */

/** Countries with an overlay today (Egypt first, then Saudi Arabia, then UAE). A country outside this list has no overlay and every gated operation is inactive for it. */
export const POLICY_COUNTRIES = ['EG', 'SA', 'AE'] as const;
export type PolicyCountry = (typeof POLICY_COUNTRIES)[number];

export type ParameterStatus = 'UNVALIDATED' | 'VALIDATED';

/** Every parameter key of the programme. Adding a key means adding its value type below and (if gated) listing it in an operation (gate.ts). */
export const PAY_PARAMETER_KEYS = [
  'recovery.eligibilityWindow', 'recovery.liabilityRule', 'recovery.commissionOnRefund', 'recovery.pspFeeBearer',
  'recovery.offsetCapPerRun', 'recovery.offsetCapPerPeriod', 'recovery.instalmentSchedule', 'recovery.priorityOrder',
  'recovery.collectionsStartAfter', 'recovery.writeOffRule', 'recovery.terminationTreatment', 'recovery.providerDisputeWindow',
  'reserve.rolling.percent', 'reserve.rolling.releaseAfter', 'reserve.risk.classes',
  'hold.reviewIntervalMax', 'hold.autoPlaceClasses', 'hold.partialReleaseRule', 'hold.notificationByClass', 'hold.appealWindow', 'hold.escalationAfter', 'hold.orderRequiredFields',
  'approval.thresholds', 'offsetAuthorisation.contractClause',
] as const;
export type PayParameterKey = (typeof PAY_PARAMETER_KEYS)[number];

// ---------------------------------------------------------------------------------------------------------------------
// Shared vocabulary (used by the recovery and holds entries)
// ---------------------------------------------------------------------------------------------------------------------

/** Who carries a refunded amount after the provider was already paid. */
export const LIABILITY_ATTRIBUTIONS = ['PLATFORM', 'PROVIDER'] as const;
export type LiabilityAttribution = (typeof LIABILITY_ATTRIBUTIONS)[number];

/** Where the money for a refund came from (R076-6: platform-funded versus provider-funded). */
export const FUNDS_SOURCES = ['PROVIDER_HELD', 'PROVIDER_PAYABLE', 'PLATFORM_ADVANCE'] as const;
export type FundsSource = (typeof FUNDS_SOURCES)[number];

/** Hold classes (R082-1). */
export const HOLD_CLASSES = ['LICENCE_EXPIRY', 'ADMIN_SUSPENSION', 'SUSPECTED_FRAUD', 'CONFIRMED_FRAUD', 'FINANCIAL_DISPUTE', 'COMPLIANCE_INVESTIGATION', 'REGULATORY_OR_JUDICIAL_ORDER', 'PERMANENT_TERMINATION'] as const;
export type HoldClass = (typeof HOLD_CLASSES)[number];

// ---------------------------------------------------------------------------------------------------------------------
// Value shapes. They describe the SHAPE a validated value must have; none carries a default.
// ---------------------------------------------------------------------------------------------------------------------
export type LiabilityMode = 'PROVIDER' | 'PLATFORM' | 'SHARED_BPS' | 'REVIEW';
export interface LiabilityRule { mode: LiabilityMode; /** Provider share of the refundable base, in basis points (0..10000). Required for SHARED_BPS. */ providerBps?: number }
export interface CapSpec {
  /** Cap as basis points (0..10000) of the provider's available amount. */
  maxBps?: number;
  /** Absolute cap per currency, integer minor units. A currency with no entry has no absolute cap from this spec. */
  maxMinorByCurrency?: Readonly<Record<string, number>>;
}
export type PeriodCapSpec = CapSpec & { periodDays: number };
export type PriorityOrder = 'OLDEST_FIRST' | 'NEWEST_FIRST' | 'LARGEST_FIRST';
export interface ApprovalTier { currency: string; atOrAboveMinor: number; requiredApprovers: number }

export interface PayParameterValues {
  'recovery.eligibilityWindow': { days: number };
  'recovery.liabilityRule': { default: LiabilityRule; byReason?: Readonly<Record<string, LiabilityRule>> };
  'recovery.commissionOnRefund': 'REVERSE_PROPORTIONAL' | 'PROVIDER_CARRIES';
  'recovery.pspFeeBearer': LiabilityAttribution;
  'recovery.offsetCapPerRun': CapSpec;
  'recovery.offsetCapPerPeriod': PeriodCapSpec;
  'recovery.instalmentSchedule': { instalments: number };
  'recovery.priorityOrder': PriorityOrder;
  'recovery.collectionsStartAfter': { days: number };
  'recovery.writeOffRule': { minAgeDays: number };
  'recovery.terminationTreatment': { applyReserveToReceivable: boolean; applyHeldFundsToReceivable: boolean };
  'recovery.providerDisputeWindow': { days: number };
  'reserve.rolling.percent': { bps: number };
  'reserve.rolling.releaseAfter': { days: number };
  'reserve.risk.classes': readonly string[];
  'hold.reviewIntervalMax': { days: number };
  'hold.autoPlaceClasses': readonly HoldClass[];
  'hold.partialReleaseRule': { allowed: boolean };
  'hold.notificationByClass': Readonly<Partial<Record<HoldClass, { disclose: boolean; templateRef: string }>>>;
  'hold.appealWindow': { days: number };
  'hold.escalationAfter': { days: number };
  'hold.orderRequiredFields': readonly string[];
  /** Tightening-only: extra approvers for large amounts. An empty or absent value means the default (always two persons). */
  'approval.thresholds': { tiers: readonly ApprovalTier[] };
  /** A reference to the contract clause that authorises deductions; the clause text never lives here. */
  'offsetAuthorisation.contractClause': { clauseRef: string };
}

export interface PayParameter<K extends PayParameterKey = PayParameterKey> {
  key: K;
  value: PayParameterValues[K] | null;
  status: ParameterStatus;
  /** Counsel-designated validator. Never an agent. */
  validatedBy?: string;
  /** Reference to the validation evidence held by counsel's process (never the evidence itself). */
  evidenceRef?: string;
  validatedAt?: string;
  /** The country this copy belongs to: a value validated for one country never counts for another. */
  countryRef: PolicyCountry;
}

/** The evidence reference prefix of fixtures: such a value is refused by the gate unless `allowTestOnly` is passed (tests only). */
export const TEST_ONLY_EVIDENCE_PREFIX = 'TEST-ONLY';

/** An empty, unvalidated parameter. */
export const emptyParameter = <K extends PayParameterKey>(key: K, countryRef: PolicyCountry): PayParameter<K> => ({ key, value: null, status: 'UNVALIDATED', countryRef });

/**
 * Is this parameter usable for `country`? All must hold (fail closed): status VALIDATED, the country copy matches, a non-null value,
 * and validatedBy, evidenceRef and validatedAt are non-empty. TEST-ONLY evidence counts only with `allowTestOnly`.
 */
export function isParameterValidated(p: PayParameter | undefined | null, country: PolicyCountry, opts: { allowTestOnly?: boolean } = {}): boolean {
  if (!p || p.status !== 'VALIDATED' || p.countryRef !== country) return false;
  if (p.value === null || p.value === undefined) return false;
  const nonEmpty = (s: unknown) => typeof s === 'string' && s.trim().length > 0;
  if (!nonEmpty(p.validatedBy) || !nonEmpty(p.evidenceRef) || !nonEmpty(p.validatedAt)) return false;
  if (p.evidenceRef!.startsWith(TEST_ONLY_EVIDENCE_PREFIX) && !opts.allowTestOnly) return false;
  return true;
}
