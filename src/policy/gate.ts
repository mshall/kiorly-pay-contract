import type { PayParameterKey, PolicyCountry } from './params';
import { readParameter, type PolicyInput, type PolicyLookupOptions, type PolicyLookupReason } from './lookup';

/**
 * The legal gate (design sections 7 and 10.3). Any operation that moves or commits money, or reveals a hold reason, is INACTIVE until every parameter
 * it lists is VALIDATED for the provider's country. Fail closed: a missing overlay, a missing parameter, an unknown country or incomplete evidence are all "not validated".
 * Read-only evaluation, recording of events, simulation, protective hold placement with a human-set review date and reports are NOT operations here: they are always available.
 */
export const PAY_OPERATIONS = [
  'FUND_REFUND_AFTER_PAYOUT', 'OFFSET_FUTURE_PAYOUT', 'APPLY_RESERVE', 'WRITE_OFF', 'TERMINATION_TREATMENT',
  'AUTO_PLACE_HOLD', 'AUTO_EXPIRE_HOLD', 'PARTIAL_RELEASE_HOLD', 'CONVERT_HOLD_TO_RECOVERY', 'NOTIFY_HOLD_REASON', 'HONOUR_ORDER', 'AUTOMATIC_BANK_DEBIT',
] as const;
export type PayOperation = (typeof PAY_OPERATIONS)[number];

const P = (...k: PayParameterKey[]): readonly PayParameterKey[] => Object.freeze(k);
const FUND = P('recovery.eligibilityWindow', 'recovery.liabilityRule', 'recovery.commissionOnRefund', 'recovery.pspFeeBearer');
const HOLD_AUTOMATION = P('hold.autoPlaceClasses', 'hold.reviewIntervalMax', 'hold.partialReleaseRule');

/** Operation -> the parameters that must all be VALIDATED (design section 7 table). `NOT_OFFERED` operations have no code path. Adding an operation forces an entry here (exhaustive Record). */
export const OPERATION_PARAMETERS: Readonly<Record<PayOperation, readonly PayParameterKey[] | 'NOT_OFFERED'>> = Object.freeze({
  FUND_REFUND_AFTER_PAYOUT: FUND,
  OFFSET_FUTURE_PAYOUT: P(...FUND, 'recovery.offsetCapPerRun', 'recovery.offsetCapPerPeriod', 'recovery.instalmentSchedule', 'offsetAuthorisation.contractClause'),
  APPLY_RESERVE: P('reserve.rolling.percent', 'reserve.rolling.releaseAfter', 'reserve.risk.classes', 'recovery.liabilityRule'),
  WRITE_OFF: P('recovery.writeOffRule', 'recovery.terminationTreatment'),
  TERMINATION_TREATMENT: P('recovery.writeOffRule', 'recovery.terminationTreatment'),
  AUTO_PLACE_HOLD: HOLD_AUTOMATION,
  AUTO_EXPIRE_HOLD: HOLD_AUTOMATION,
  PARTIAL_RELEASE_HOLD: HOLD_AUTOMATION,
  CONVERT_HOLD_TO_RECOVERY: P('recovery.liabilityRule', 'recovery.terminationTreatment'),
  NOTIFY_HOLD_REASON: P('hold.notificationByClass'),
  HONOUR_ORDER: P('hold.orderRequiredFields'),
  AUTOMATIC_BANK_DEBIT: 'NOT_OFFERED',
});

/** Parameters deliberately NOT gating any operation: they tune evaluators that keep a structural default when the value is not validated (documented per evaluator). */
export const UNGATED_PARAMETERS: readonly PayParameterKey[] = ['recovery.priorityOrder', 'recovery.collectionsStartAfter', 'recovery.providerDisputeWindow', 'hold.appealWindow', 'hold.escalationAfter', 'approval.thresholds'];

export type GateResult =
  | { status: 'ACTIVE'; operation: PayOperation; country: PolicyCountry; /** The policy versions whose values this decision used (historical reproducibility). */ policyVersionIds: string[] }
  | {
      status: 'INACTIVE_UNVALIDATED'; operation: PayOperation; country: string; missing: PayParameterKey[];
      /** Typed reason per missing key: MISSING, UNVALIDATED, NO_OVERLAY, NO_CLOCK, NOT_ACTIVE, NOT_YET_EFFECTIVE, EXPIRED, SUSPENDED, SUPERSEDED or CONFLICT. */
      reasons: Partial<Record<PayParameterKey, PolicyLookupReason>>; policyVersionIds: string[];
    }
  | { status: 'NOT_OFFERED'; operation: PayOperation; country: string };

/** Only `allowTestOnly` (tests) and `now` (the decision instant; an unreadable instant fails closed). */
export type GateOptions = PolicyLookupOptions;

/**
 * Evaluate the gate for ONE operation. A parameter that the port cannot answer (missing, unvalidated, expired, future dated, suspended, superseded, conflicting) makes this operation
 * INACTIVE_UNVALIDATED with a typed reason per key; every other operation is unaffected (they have their own gate). Never falls back to another country.
 */
export function evaluateGate(operation: PayOperation, policy: PolicyInput, country: string, opts: GateOptions = {}): GateResult {
  const required = OPERATION_PARAMETERS[operation];
  if (required === 'NOT_OFFERED') return { status: 'NOT_OFFERED', operation, country };
  if (!required) return { status: 'INACTIVE_UNVALIDATED', operation, country, missing: [], reasons: {}, policyVersionIds: [] }; // an operation nobody declared can never be active
  const missing: PayParameterKey[] = []; const reasons: Partial<Record<PayParameterKey, PolicyLookupReason>> = {}; const ids = new Set<string>();
  for (const key of required) {
    const r = readParameter(policy, country, key, opts);
    if (r.ok) ids.add(r.versionId);
    else { missing.push(key); reasons[key] = r.reason; r.versionIds.forEach((id) => ids.add(id)); }
  }
  const policyVersionIds = [...ids].sort();
  return missing.length === 0 ? { status: 'ACTIVE', operation, country: country as PolicyCountry, policyVersionIds } : { status: 'INACTIVE_UNVALIDATED', operation, country, missing, reasons, policyVersionIds };
}

export const isGateActive = (g: GateResult): g is Extract<GateResult, { status: 'ACTIVE' }> => g.status === 'ACTIVE';
