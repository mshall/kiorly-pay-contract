import { describe, expect, it } from 'vitest';
import {
  emptyOverlay, emptyPolicy, emptyParameter, evaluateGate, getParameter, isGateActive, isParameterValidated, OPERATION_PARAMETERS, PAY_OPERATIONS, PAY_PARAMETER_KEYS, PAY_POLICY_JSON_SCHEMA,
  POLICY_COUNTRIES, POLICY_STATES, UNGATED_PARAMETERS, validatedValue, validateParameterValue, validatePolicyVersion, TEST_ONLY_EVIDENCE_PREFIX,
  type PayParameter, type PayParameterKey, type PayPolicyVersion,
} from '@kiorly/pay-contract/recovery';
import { OPT, policy } from './_recovery-helpers';

describe('empty policy: nothing is validated, nothing is invented', () => {
  const empty = emptyPolicy('p0', 'maker', '2026-01-01T00:00:00Z');
  it('has an overlay for EG, SA and AE with every key empty and UNVALIDATED', () => {
    expect(Object.keys(empty.overlays).sort()).toEqual(['AE', 'EG', 'SA']);
    for (const c of POLICY_COUNTRIES) {
      expect(Object.keys(empty.overlays[c]!).sort()).toEqual([...PAY_PARAMETER_KEYS].sort());
      for (const k of PAY_PARAMETER_KEYS) expect(empty.overlays[c]![k]).toEqual({ key: k, value: null, status: 'UNVALIDATED', countryRef: c });
    }
    expect(empty.status).toBe('DRAFT');
  });
  it('emptyParameter and emptyOverlay agree', () => {
    expect(emptyOverlay('EG')['recovery.liabilityRule']).toEqual(emptyParameter('recovery.liabilityRule', 'EG'));
  });
  it('every gated operation is INACTIVE_UNVALIDATED for every country and lists exactly its missing keys (A-20)', () => {
    for (const op of PAY_OPERATIONS) for (const c of POLICY_COUNTRIES) {
      const g = evaluateGate(op, empty, c, OPT);
      const req = OPERATION_PARAMETERS[op];
      if (req === 'NOT_OFFERED') expect(g.status).toBe('NOT_OFFERED');
      else { expect(g.status).toBe('INACTIVE_UNVALIDATED'); expect((g as { missing: string[] }).missing.sort()).toEqual([...req].sort()); }
    }
  });
});

describe('operation table covers every operation and parameter', () => {
  it('declares parameters for every operation, each a known key (a new operation fails here until declared)', () => {
    expect(Object.keys(OPERATION_PARAMETERS).sort()).toEqual([...PAY_OPERATIONS].sort());
    for (const op of PAY_OPERATIONS) {
      const req = OPERATION_PARAMETERS[op];
      if (req === 'NOT_OFFERED') continue;
      expect(req.length).toBeGreaterThan(0);
      for (const k of req) expect(PAY_PARAMETER_KEYS).toContain(k);
    }
  });
  it('every parameter key either gates an operation or is explicitly listed as ungated', () => {
    const gated = new Set<PayParameterKey>();
    for (const op of PAY_OPERATIONS) { const r = OPERATION_PARAMETERS[op]; if (r !== 'NOT_OFFERED') r.forEach((k) => gated.add(k)); }
    for (const k of PAY_PARAMETER_KEYS) expect(gated.has(k) || UNGATED_PARAMETERS.includes(k)).toBe(true);
    for (const k of UNGATED_PARAMETERS) expect(gated.has(k)).toBe(false);
  });
  it('automatic bank debit is not offered, ever, even with every parameter validated', () => {
    const g = evaluateGate('AUTOMATIC_BANK_DEBIT', policy(), 'EG', OPT);
    expect(g).toEqual({ status: 'NOT_OFFERED', operation: 'AUTOMATIC_BANK_DEBIT', country: 'EG' });
    expect(isGateActive(g)).toBe(false);
  });
  it('the table matches design section 7 for the money operations', () => {
    expect(OPERATION_PARAMETERS.FUND_REFUND_AFTER_PAYOUT).toEqual(['recovery.eligibilityWindow', 'recovery.liabilityRule', 'recovery.commissionOnRefund', 'recovery.pspFeeBearer']);
    expect(OPERATION_PARAMETERS.OFFSET_FUTURE_PAYOUT).toEqual(expect.arrayContaining([...(OPERATION_PARAMETERS.FUND_REFUND_AFTER_PAYOUT as string[]), 'recovery.offsetCapPerRun', 'recovery.offsetCapPerPeriod', 'recovery.instalmentSchedule', 'offsetAuthorisation.contractClause']));
    expect(OPERATION_PARAMETERS.OFFSET_FUTURE_PAYOUT).toHaveLength(8);
    expect(OPERATION_PARAMETERS.APPLY_RESERVE).toEqual(['reserve.rolling.percent', 'reserve.rolling.releaseAfter', 'reserve.risk.classes', 'recovery.liabilityRule']);
    expect(OPERATION_PARAMETERS.NOTIFY_HOLD_REASON).toEqual(['hold.notificationByClass']);
    expect(OPERATION_PARAMETERS.HONOUR_ORDER).toEqual(['hold.orderRequiredFields']);
  });
});

describe('legal gate fail-closed', () => {
  it('a fully validated TEST-ONLY policy is ACTIVE only when the caller opts in to TEST-ONLY evidence', () => {
    const p = policy();
    expect(evaluateGate('FUND_REFUND_AFTER_PAYOUT', p, 'EG', OPT)).toEqual({ status: 'ACTIVE', operation: 'FUND_REFUND_AFTER_PAYOUT', country: 'EG', policyVersionIds: ['TEST-ONLY-policy-v1'] });
    const refused = evaluateGate('FUND_REFUND_AFTER_PAYOUT', p, 'EG');
    expect(refused.status).toBe('INACTIVE_UNVALIDATED');
    expect((refused as { missing: string[] }).missing).toHaveLength(4);
  });
  it('one missing key makes the operation inactive and names exactly that key', () => {
    const p = policy({ unvalidated: ['recovery.pspFeeBearer'] });
    const g = evaluateGate('FUND_REFUND_AFTER_PAYOUT', p, 'SA', OPT);
    expect(g).toMatchObject({ status: 'INACTIVE_UNVALIDATED', missing: ['recovery.pspFeeBearer'] });
    expect(evaluateGate('WRITE_OFF', p, 'SA', OPT).status).toBe('ACTIVE');
  });
  it('validation is per country: EG validated does not activate SA or AE', () => {
    const p = policy({ countries: ['EG'] });
    expect(isGateActive(evaluateGate('OFFSET_FUTURE_PAYOUT', p, 'EG', OPT))).toBe(true);
    for (const c of ['SA', 'AE']) expect(evaluateGate('OFFSET_FUTURE_PAYOUT', p, c, OPT).status).toBe('INACTIVE_UNVALIDATED');
  });
  it('an unknown country is inactive (no overlay) and lists every key', () => {
    const g = evaluateGate('FUND_REFUND_AFTER_PAYOUT', policy(), 'XX', OPT);
    expect(g).toMatchObject({ status: 'INACTIVE_UNVALIDATED', country: 'XX' });
    expect((g as { missing: string[] }).missing).toHaveLength(4);
  });
  it('a copy validated for another country never counts (countryRef must match)', () => {
    const p = policy();
    const eg = getParameter(p, 'EG', 'recovery.pspFeeBearer')!;
    const swapped: PayPolicyVersion = { ...p, overlays: { ...p.overlays, SA: { ...p.overlays.SA, 'recovery.pspFeeBearer': eg } } };
    expect(evaluateGate('FUND_REFUND_AFTER_PAYOUT', swapped, 'SA', OPT).status).toBe('INACTIVE_UNVALIDATED');
  });
  it('an undeclared operation can never be active', () => {
    const g = evaluateGate('NOT_A_REAL_OPERATION' as never, policy(), 'EG', OPT);
    expect(g.status).toBe('INACTIVE_UNVALIDATED');
  });
});

describe('isParameterValidated rejects every incomplete shape', () => {
  const good: PayParameter<'recovery.pspFeeBearer'> = { key: 'recovery.pspFeeBearer', value: 'PROVIDER', status: 'VALIDATED', validatedBy: 'counsel-1', evidenceRef: 'LEGAL-001', validatedAt: '2026-01-01', countryRef: 'EG' };
  it('accepts a complete validated parameter', () => expect(isParameterValidated(good, 'EG')).toBe(true));
  it('rejects absent, unvalidated, wrong country, null value and missing or blank validator, evidence, date', () => {
    expect(isParameterValidated(undefined, 'EG')).toBe(false);
    expect(isParameterValidated(null, 'EG')).toBe(false);
    expect(isParameterValidated({ ...good, status: 'UNVALIDATED' }, 'EG')).toBe(false);
    expect(isParameterValidated(good, 'SA')).toBe(false);
    expect(isParameterValidated({ ...good, value: null }, 'EG')).toBe(false);
    expect(isParameterValidated({ ...good, validatedBy: undefined }, 'EG')).toBe(false);
    expect(isParameterValidated({ ...good, validatedBy: '  ' }, 'EG')).toBe(false);
    expect(isParameterValidated({ ...good, evidenceRef: undefined }, 'EG')).toBe(false);
    expect(isParameterValidated({ ...good, evidenceRef: '' }, 'EG')).toBe(false);
    expect(isParameterValidated({ ...good, validatedAt: undefined }, 'EG')).toBe(false);
    expect(isParameterValidated({ ...good, validatedAt: '' }, 'EG')).toBe(false);
  });
  it('accepts a falsy-but-present value (false, 0) as a value', () => {
    expect(isParameterValidated({ key: 'hold.partialReleaseRule', value: { allowed: false }, status: 'VALIDATED', validatedBy: 'c', evidenceRef: 'e', validatedAt: 'd', countryRef: 'EG' }, 'EG')).toBe(true);
  });
  it('TEST-ONLY evidence is refused unless allowed', () => {
    const t = { ...good, evidenceRef: `${TEST_ONLY_EVIDENCE_PREFIX}:x` };
    expect(isParameterValidated(t, 'EG')).toBe(false);
    expect(isParameterValidated(t, 'EG', { allowTestOnly: true })).toBe(true);
    expect(isParameterValidated({ ...good, evidenceRef: `x${TEST_ONLY_EVIDENCE_PREFIX}` }, 'EG')).toBe(true);
  });
});

describe('policy access and structural validation', () => {
  it('validatedValue returns a value only for validated parameters', () => {
    const p = policy({ unvalidated: ['recovery.pspFeeBearer'] });
    expect(validatedValue(p, 'EG', 'recovery.commissionOnRefund', OPT)).toBe('REVERSE_PROPORTIONAL');
    expect(validatedValue(p, 'EG', 'recovery.pspFeeBearer', OPT)).toBeUndefined();
    expect(validatedValue(p, 'EG', 'recovery.commissionOnRefund')).toBeUndefined();
    expect(validatedValue(p, 'ZZ' as never, 'recovery.commissionOnRefund', OPT)).toBeUndefined();
    expect(getParameter(p, 'ZZ' as never, 'recovery.commissionOnRefund')).toBeUndefined();
  });
  it('a policy from APPROVED on needs a checker and the checker is never the maker', () => {
    const base = emptyPolicy('p', 'alice', '2026-01-01');
    expect(validatePolicyVersion(base)).toEqual([]);
    expect(validatePolicyVersion({ ...base, status: 'ACTIVE' }).map((i) => i.code)).toEqual(['CHECKER_REQUIRED']);
    expect(validatePolicyVersion({ ...base, status: 'ACTIVE', checkerId: 'alice' }).map((i) => i.code)).toEqual(['MAKER_IS_CHECKER']);
    expect(validatePolicyVersion({ ...base, status: 'ACTIVE', checkerId: 'bob' })).toEqual([]);
    expect(validatePolicyVersion({ ...base, status: 'DRAFT', checkerId: 'alice' })).toEqual([]);
  });
  it('the shipped TEST-ONLY policy is structurally valid', () => expect(validatePolicyVersion(policy())).toEqual([]));
  it('detects key and country mismatches, unknown keys and countries, missing date, incomplete VALIDATED and bad values', () => {
    const p = emptyPolicy('p', 'a', '');
    const o = p.overlays.EG as Record<string, unknown>;
    o['recovery.pspFeeBearer'] = { key: 'recovery.liabilityRule', value: null, status: 'UNVALIDATED', countryRef: 'SA' };
    o['unknown.key'] = { key: 'x', value: 1, status: 'UNVALIDATED', countryRef: 'EG' };
    o['reserve.rolling.percent'] = { key: 'reserve.rolling.percent', value: { bps: 10 }, status: 'VALIDATED', countryRef: 'EG' };
    o['hold.appealWindow'] = { key: 'hold.appealWindow', value: { days: -1 }, status: 'VALIDATED', validatedBy: 'c', evidenceRef: 'e', validatedAt: 'd', countryRef: 'EG' };
    (p.overlays as Record<string, unknown>)['XX'] = {};
    const codes = validatePolicyVersion(p).map((i) => `${i.path}:${i.code}`);
    expect(codes).toEqual(expect.arrayContaining([
      'effectiveFrom:MISSING_EFFECTIVE_FROM', 'overlays.EG.recovery.pspFeeBearer:KEY_MISMATCH', 'overlays.EG.recovery.pspFeeBearer:COUNTRY_MISMATCH', 'overlays.EG.unknown.key:UNKNOWN_KEY',
      'overlays.EG.reserve.rolling.percent:VALIDATED_INCOMPLETE', 'overlays.EG.hold.appealWindow:BAD_VALUE', 'overlays.XX:UNKNOWN_COUNTRY',
    ]));
    expect(codes).toHaveLength(7);
  });
  it('exposes a JSON Schema listing every key and country', () => {
    expect(PAY_POLICY_JSON_SCHEMA.properties.status.enum).toEqual([...POLICY_STATES]);
    expect(PAY_POLICY_JSON_SCHEMA.properties.overlays.propertyNames.enum).toEqual(['EG', 'SA', 'AE']);
    expect(PAY_POLICY_JSON_SCHEMA.required).toEqual(['id', 'effectiveFrom', 'status', 'makerId', 'overlays']);
  });
});

describe('validateParameterValue (shape only, never legal content)', () => {
  const ok: [PayParameterKey, unknown][] = [
    ['recovery.eligibilityWindow', { days: 1 }], ['recovery.collectionsStartAfter', { days: 2 }], ['recovery.providerDisputeWindow', { days: 3 }], ['reserve.rolling.releaseAfter', { days: 4 }],
    ['hold.reviewIntervalMax', { days: 5 }], ['hold.appealWindow', { days: 6 }], ['hold.escalationAfter', { days: 7 }],
    ['recovery.liabilityRule', { default: { mode: 'SHARED_BPS', providerBps: 2500 }, byReason: { X: { mode: 'REVIEW' } } }], ['recovery.commissionOnRefund', 'PROVIDER_CARRIES'],
    ['recovery.pspFeeBearer', 'PROVIDER'], ['recovery.offsetCapPerRun', { maxBps: 100 }], ['recovery.offsetCapPerRun', { maxMinorByCurrency: { EGP: 10 } }],
    ['recovery.offsetCapPerPeriod', { maxBps: 100, periodDays: 7 }], ['recovery.instalmentSchedule', { instalments: 3 }], ['recovery.priorityOrder', 'LARGEST_FIRST'],
    ['recovery.writeOffRule', { minAgeDays: 0 }], ['recovery.terminationTreatment', { applyReserveToReceivable: false, applyHeldFundsToReceivable: true }], ['reserve.rolling.percent', { bps: 0 }],
    ['reserve.risk.classes', ['A']], ['hold.orderRequiredFields', ['f']], ['hold.autoPlaceClasses', ['LICENCE_EXPIRY']], ['hold.partialReleaseRule', { allowed: false }],
    ['hold.notificationByClass', { ADMIN_SUSPENSION: { disclose: false, templateRef: 't' } }], ['approval.thresholds', { tiers: [{ currency: 'EGP', atOrAboveMinor: 0, requiredApprovers: 2 }] }],
    ['offsetAuthorisation.contractClause', { clauseRef: 'c' }],
  ];
  it.each(ok)('accepts a well formed value for %s', (k, v) => expect(validateParameterValue(k, v)).toEqual([]));
  const bad: [PayParameterKey, unknown][] = [
    ['recovery.eligibilityWindow', { days: 0 }], ['recovery.eligibilityWindow', { days: 1.5 }], ['recovery.eligibilityWindow', null], ['recovery.eligibilityWindow', []],
    ['recovery.liabilityRule', { default: { mode: 'SHARED_BPS' } }], ['recovery.liabilityRule', { default: { mode: 'SHARED_BPS', providerBps: 10001 } }], ['recovery.liabilityRule', { default: { mode: 'PROVIDER', providerBps: 1 } }],
    ['recovery.liabilityRule', { default: { mode: 'NOPE' } }], ['recovery.liabilityRule', { default: { mode: 'PROVIDER' }, byReason: { X: { mode: 'NOPE' } } }], ['recovery.liabilityRule', { default: { mode: 'PROVIDER' }, byReason: 5 }], ['recovery.liabilityRule', 'x'],
    ['recovery.commissionOnRefund', 'x'], ['recovery.pspFeeBearer', 'SHARED'], ['recovery.offsetCapPerRun', {}], ['recovery.offsetCapPerRun', { maxBps: -1 }], ['recovery.offsetCapPerRun', { maxMinorByCurrency: { EGP: -1 } }],
    ['recovery.offsetCapPerRun', { maxMinorByCurrency: 5 }], ['recovery.offsetCapPerRun', 'x'], ['recovery.offsetCapPerPeriod', { maxBps: 10 }], ['recovery.instalmentSchedule', { instalments: 0 }], ['recovery.priorityOrder', 'RANDOM'],
    ['recovery.writeOffRule', { minAgeDays: -1 }], ['recovery.terminationTreatment', { applyReserveToReceivable: true }], ['reserve.rolling.percent', { bps: 10001 }], ['reserve.risk.classes', ['']], ['reserve.risk.classes', 'a'],
    ['hold.autoPlaceClasses', ['NOPE']], ['hold.autoPlaceClasses', 'x'], ['hold.partialReleaseRule', { allowed: 'yes' }], ['hold.notificationByClass', { NOPE: { disclose: true, templateRef: 't' } }],
    ['hold.notificationByClass', { ADMIN_SUSPENSION: { disclose: true, templateRef: '' } }], ['hold.notificationByClass', 5], ['approval.thresholds', { tiers: [{ currency: 'egp', atOrAboveMinor: 0, requiredApprovers: 2 }] }],
    ['approval.thresholds', { tiers: [{ currency: 'EGP', atOrAboveMinor: 0, requiredApprovers: 0 }] }], ['approval.thresholds', {}], ['offsetAuthorisation.contractClause', { clauseRef: '' }],
    ['nope' as never, 1],
  ];
  it.each(bad)('rejects a malformed value for %s', (k, v) => expect(validateParameterValue(k, v).length).toBeGreaterThan(0));
});
