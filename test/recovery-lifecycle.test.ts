import { describe, expect, it } from 'vitest';
import {
  applyTransition, evaluateGate, evaluateRefundAfterPayout, historicalPolicyPort, isTotalMachine, machineEdges, multiVersionPolicyPort, planRecovery, policyVersionBlock,
  POLICY_LOOKUP_REASONS, POLICY_MACHINE, POLICY_STATES, readParameter, validatedValue, validatePolicyVersion, versionPolicyPort, type PayPolicyPort, type PayPolicyVersion, type PolicyStatus,
} from '@kiorly/pay-contract/recovery';
import { evaluateHoldAction, holdRemainder } from '@kiorly/pay-contract/holds';
import { daysAgo, daysAhead, egp, hold, NOW, OPT, policy } from './_recovery-helpers';

const v = (o: Partial<PayPolicyVersion> & { id: string }, countries: ('EG' | 'SA' | 'AE')[] = ['EG', 'SA', 'AE']): PayPolicyVersion => ({ ...policy({ countries }), ...o });
const REFUND = {
  paymentId: 'p', refundId: 'r', country: 'EG', refundAmount: egp(4000), paymentGross: egp(10000), commission: egp(1000), pspFee: egp(300), pspFeeRefundable: false, providerSharePaid: egp(9000),
  alreadyRefunded: egp(0), activeRecovery: egp(0), payoutPhase: 'PAID_OUT' as const, payoutAt: daysAgo(10), now: NOW, hasOpenDispute: false,
};

describe('policy lifecycle machine', () => {
  it('is total over the nine states; EXPIRED and SUPERSEDED are terminal', () => {
    expect(POLICY_STATES).toEqual(['DRAFT', 'PENDING_VALIDATION', 'VALIDATED', 'APPROVED', 'SCHEDULED', 'ACTIVE', 'SUSPENDED', 'EXPIRED', 'SUPERSEDED']);
    expect(isTotalMachine(POLICY_STATES, POLICY_MACHINE)).toBe(true);
    expect(POLICY_STATES.filter((s) => POLICY_MACHINE[s].length === 0)).toEqual(['EXPIRED', 'SUPERSEDED']);
  });
  it('100% of the 81 pairs: only table edges apply, the forward path needs every step', () => {
    const legal = new Set(machineEdges(POLICY_MACHINE)); let n = 0;
    for (const from of POLICY_STATES) for (const to of POLICY_STATES) {
      n++;
      const r = applyTransition(POLICY_MACHINE, { state: from, lastSeq: 0, appliedKeys: [] }, { key: `k:${from}:${to}`, to, seq: 1 });
      expect(r.applied).toBe(legal.has(`${from}->${to}`));
      if (!r.applied) expect(r.state).toBe(from);
    }
    expect(n).toBe(81);
    const path: PolicyStatus[] = ['DRAFT', 'PENDING_VALIDATION', 'VALIDATED', 'APPROVED', 'SCHEDULED', 'ACTIVE', 'SUSPENDED', 'ACTIVE', 'SUPERSEDED'];
    expect(path.slice(1).every((t, i) => legal.has(`${path[i]}->${t}`))).toBe(true);
    for (const skip of [['DRAFT', 'ACTIVE'], ['DRAFT', 'VALIDATED'], ['VALIDATED', 'ACTIVE'], ['PENDING_VALIDATION', 'APPROVED'], ['EXPIRED', 'ACTIVE'], ['SUPERSEDED', 'ACTIVE'], ['ACTIVE', 'DRAFT']]) expect(legal.has(skip.join('->'))).toBe(false);
  });
  it('maker-checker: every state from APPROVED on needs a checker who is not the maker; effectiveTo must follow effectiveFrom', () => {
    for (const status of ['APPROVED', 'SCHEDULED', 'ACTIVE', 'SUSPENDED', 'EXPIRED', 'SUPERSEDED'] as const) {
      expect(validatePolicyVersion({ ...policy(), status, checkerId: undefined }).map((i) => i.code)).toEqual(['CHECKER_REQUIRED']);
      expect(validatePolicyVersion({ ...policy(), status, checkerId: 'maker-test' }).map((i) => i.code)).toEqual(['MAKER_IS_CHECKER']);
    }
    for (const status of ['DRAFT', 'PENDING_VALIDATION', 'VALIDATED'] as const) expect(validatePolicyVersion({ ...policy(), status, checkerId: undefined })).toEqual([]);
    expect(validatePolicyVersion({ ...policy(), effectiveTo: daysAhead(1) })).toEqual([]);
    expect(validatePolicyVersion({ ...policy(), effectiveTo: '2026-01-01T00:00:00Z' }).map((i) => i.code)).toEqual(['BAD_EFFECTIVE_RANGE']);
    expect(validatePolicyVersion({ ...policy(), effectiveTo: 'garbage' }).map((i) => i.code)).toEqual(['BAD_EFFECTIVE_RANGE']);
  });
});

describe('a value is usable only when ACTIVE and in effect', () => {
  const block = (o: Partial<PayPolicyVersion>, at = NOW) => policyVersionBlock({ ...policy(), ...o }, at);
  it('ACTIVE inside [effectiveFrom, effectiveTo) is usable; the window is half open', () => {
    expect(block({})).toBeNull();
    expect(block({ effectiveFrom: NOW })).toBeNull();
    expect(block({ effectiveFrom: daysAhead(1) })).toBe('NOT_YET_EFFECTIVE');
    expect(block({ effectiveTo: daysAhead(1) })).toBeNull();
    expect(block({ effectiveTo: NOW })).toBe('EXPIRED');
    expect(block({ effectiveTo: daysAgo(1) })).toBe('EXPIRED');
  });
  it('every other lifecycle state is blocked with its typed reason', () => {
    expect(block({ status: 'DRAFT' })).toBe('NOT_ACTIVE'); expect(block({ status: 'PENDING_VALIDATION' })).toBe('NOT_ACTIVE'); expect(block({ status: 'VALIDATED' })).toBe('NOT_ACTIVE'); expect(block({ status: 'APPROVED' })).toBe('NOT_ACTIVE');
    expect(block({ status: 'SCHEDULED', effectiveFrom: daysAhead(5) })).toBe('NOT_YET_EFFECTIVE'); expect(block({ status: 'SCHEDULED', effectiveFrom: daysAgo(5) })).toBe('NOT_ACTIVE'); // the scheduler must activate it
    expect(block({ status: 'SUSPENDED' })).toBe('SUSPENDED'); expect(block({ status: 'EXPIRED' })).toBe('EXPIRED'); expect(block({ status: 'SUPERSEDED' })).toBe('SUPERSEDED');
  });
  it('no readable instant or unreadable dates fail closed', () => {
    expect(policyVersionBlock(policy(), undefined)).toBe('NO_CLOCK'); expect(policyVersionBlock(policy(), 'garbage')).toBe('NO_CLOCK');
    expect(block({ effectiveFrom: 'garbage' })).toBe('NOT_ACTIVE'); expect(block({ effectiveTo: 'garbage' })).toBe('NOT_ACTIVE');
  });
  it('through the port: each block surfaces as the typed reason, with the version named', () => {
    for (const [o, reason] of [[{ status: 'EXPIRED' }, 'EXPIRED'], [{ effectiveFrom: daysAhead(3) }, 'NOT_YET_EFFECTIVE'], [{ status: 'SUSPENDED' }, 'SUSPENDED'], [{ status: 'DRAFT' }, 'NOT_ACTIVE'], [{ status: 'SUPERSEDED' }, 'SUPERSEDED']] as const) {
      expect(readParameter({ ...policy(), ...o } as PayPolicyVersion, 'EG', 'recovery.liabilityRule', OPT)).toEqual({ ok: false, reason, versionIds: ['TEST-ONLY-policy-v1'] });
    }
    expect(readParameter(policy(), 'EG', 'recovery.liabilityRule', { allowTestOnly: true })).toMatchObject({ ok: false, reason: 'NO_CLOCK' });
    expect(readParameter(policy(), 'EG', 'recovery.liabilityRule', OPT)).toMatchObject({ ok: true, versionId: 'TEST-ONLY-policy-v1' });
    expect(POLICY_LOOKUP_REASONS).toHaveLength(10);
  });
});

describe('fail closed for the dependent operation only (typed reason, no default, no invented value, no other country)', () => {
  it('expired, future dated, suspended, draft and unvalidated policies make the refund funding INACTIVE_UNVALIDATED with the reason per key; the decision blocks only provider recovery', () => {
    const cases: [Partial<PayPolicyVersion>, string][] = [[{ status: 'EXPIRED' }, 'EXPIRED'], [{ effectiveTo: daysAgo(1) }, 'EXPIRED'], [{ effectiveFrom: daysAhead(1) }, 'NOT_YET_EFFECTIVE'], [{ status: 'SUSPENDED' }, 'SUSPENDED'], [{ status: 'DRAFT' }, 'NOT_ACTIVE'], [{ status: 'SUPERSEDED' }, 'SUPERSEDED']];
    for (const [o, reason] of cases) {
      const d = evaluateRefundAfterPayout(REFUND, { ...policy(), ...o }, OPT);
      expect(d).toMatchObject({ outcome: 'INACTIVE_UNVALIDATED', reasons: ['GATE_INACTIVE'], blocks: 'PROVIDER_RECOVERY', policyVersionIds: ['TEST-ONLY-policy-v1'] });
      expect(d.liability).toBeUndefined(); expect(d.fundsSource).toBeUndefined();
      expect(d.gate).toMatchObject({ status: 'INACTIVE_UNVALIDATED', reasons: { 'recovery.eligibilityWindow': reason, 'recovery.liabilityRule': reason, 'recovery.commissionOnRefund': reason, 'recovery.pspFeeBearer': reason } });
    }
    const missing = evaluateRefundAfterPayout(REFUND, policy({ unvalidated: ['recovery.pspFeeBearer'] }), OPT);
    expect(missing.gate).toMatchObject({ missing: ['recovery.pspFeeBearer'], reasons: { 'recovery.pspFeeBearer': 'UNVALIDATED' } });
  });
  it('MISSING and NO_OVERLAY are distinct typed reasons', () => {
    const noKey = policy(); delete (noKey.overlays.EG as Record<string, unknown>)['recovery.pspFeeBearer'];
    expect(readParameter(noKey, 'EG', 'recovery.pspFeeBearer', OPT)).toMatchObject({ ok: false, reason: 'MISSING' });
    const noOverlay = policy(); delete (noOverlay.overlays as Record<string, unknown>)['AE'];
    expect(readParameter(noOverlay, 'AE', 'recovery.pspFeeBearer', OPT)).toMatchObject({ ok: false, reason: 'NO_OVERLAY' });
    expect(readParameter(policy(), 'XX', 'recovery.pspFeeBearer', OPT)).toMatchObject({ ok: false, reason: 'NO_OVERLAY' });
    expect(readParameter(policy(), '__proto__', 'recovery.pspFeeBearer', OPT)).toMatchObject({ ok: false, reason: 'NO_OVERLAY' });
  });
  it('never falls back to another country: EG validated, SA unvalidated stays inactive even through a multi-version port', () => {
    const eg = v({ id: 'eg-only' }, ['EG']);
    for (const port of [versionPolicyPort(eg), multiVersionPolicyPort([eg, v({ id: 'draft', status: 'DRAFT' })])]) {
      expect(readParameter(port, 'EG', 'recovery.liabilityRule', OPT).ok).toBe(true);
      for (const c of ['SA', 'AE']) expect(readParameter(port, c, 'recovery.liabilityRule', OPT)).toMatchObject({ ok: false, reason: 'UNVALIDATED' });
      expect(evaluateGate('FUND_REFUND_AFTER_PAYOUT', port, 'SA', OPT).status).toBe('INACTIVE_UNVALIDATED');
    }
  });
  it('other operations stay available when one parameter is unusable (no global lock)', () => {
    const p = policy({ unvalidated: ['recovery.offsetCapPerRun'] });
    expect(evaluateGate('OFFSET_FUTURE_PAYOUT', p, 'EG', OPT).status).toBe('INACTIVE_UNVALIDATED');
    expect(evaluateGate('FUND_REFUND_AFTER_PAYOUT', p, 'EG', OPT).status).toBe('ACTIVE');
    expect(evaluateGate('APPLY_RESERVE', p, 'EG', OPT).status).toBe('ACTIVE');
    expect(evaluateGate('HONOUR_ORDER', p, 'EG', OPT).status).toBe('ACTIVE');
    const expired = { ...policy(), status: 'EXPIRED' as const };
    for (const op of ['FUND_REFUND_AFTER_PAYOUT', 'OFFSET_FUTURE_PAYOUT', 'APPLY_RESERVE', 'AUTO_PLACE_HOLD']) expect(evaluateGate(op as never, expired, 'EG', OPT).status).toBe('INACTIVE_UNVALIDATED');
  });
  it('an expired or revoked policy blocks NEW dependent operations while release and remediation stay available', () => {
    const expired = { ...policy(), status: 'EXPIRED' as const };
    const h = hold({ placed: egp(5000) });
    const ctx = { makerId: 'm', approvals: [{ approverId: 'c1', function: 'FINANCE' as const, mfaFresh: true }, { approverId: 'c2', function: 'CHECKER' as const, mfaFresh: true }], policy: expired, country: 'EG', now: NOW };
    const full = evaluateHoldAction(h, 'RELEASE_FULL', ctx, OPT);
    expect(full).toMatchObject({ allowed: true, effect: { kind: 'RELEASE', from: 'PAYOUT_HOLD', to: 'PAYABLE', amount: egp(5000) } });
    const partial = evaluateHoldAction(h, 'RELEASE_PARTIAL', { ...ctx, amount: egp(1000) }, OPT); // partial release is only RESTRICTED by a validated rule, never locked by a missing one
    expect(partial).toMatchObject({ allowed: true, effect: { to: 'PAYABLE', amount: egp(1000) }, gate: { status: 'INACTIVE_UNVALIDATED' } });
    expect(holdRemainder(h)).toEqual(egp(5000));
    expect(planRecovery({ country: 'EG', available: egp(1000), claims: [], recoveredInPeriod: egp(0), now: NOW }, expired, OPT)).toMatchObject({ status: 'INACTIVE_UNVALIDATED', availableAfter: egp(1000) });
    const restricted = evaluateHoldAction(h, 'RELEASE_PARTIAL', { ...ctx, policy: policy({ values: { 'hold.partialReleaseRule': { allowed: false } } }), amount: egp(1000) }, OPT);
    expect(restricted).toMatchObject({ allowed: false, reasons: ['PARTIAL_RULE_NOT_ALLOWED'] });
  });
});

describe('conflicting versions', () => {
  const a = v({ id: 'A' }); const b = v({ id: 'B', overlays: { ...policy().overlays, EG: { ...policy().overlays.EG, 'recovery.pspFeeBearer': { ...policy().overlays.EG!['recovery.pspFeeBearer']!, value: 'PROVIDER' } } } });
  it('two in-effect ACTIVE versions both supplying a value are a CONFLICT (never picked), even when the values agree', () => {
    const port = multiVersionPolicyPort([a, b]);
    expect(readParameter(port, 'EG', 'recovery.pspFeeBearer', OPT)).toEqual({ ok: false, reason: 'CONFLICT', versionIds: ['A', 'B'] });
    expect(readParameter(port, 'EG', 'recovery.liabilityRule', OPT)).toMatchObject({ ok: false, reason: 'CONFLICT' });
    expect(evaluateGate('FUND_REFUND_AFTER_PAYOUT', port, 'EG', OPT)).toMatchObject({ status: 'INACTIVE_UNVALIDATED', missing: expect.arrayContaining(['recovery.pspFeeBearer']), reasons: { 'recovery.pspFeeBearer': 'CONFLICT' }, policyVersionIds: ['A', 'B'] });
    expect(evaluateRefundAfterPayout(REFUND, port, OPT)).toMatchObject({ outcome: 'INACTIVE_UNVALIDATED', policyVersionIds: ['A', 'B'] });
  });
  it('one in-effect version wins over expired, future-dated, superseded and suspended neighbours; the value names its version', () => {
    const old = v({ id: 'old', status: 'SUPERSEDED' }); const next = v({ id: 'next', effectiveFrom: daysAhead(10) }); const paused = v({ id: 'paused', status: 'SUSPENDED' }); const gone = v({ id: 'gone', status: 'EXPIRED' });
    const port = multiVersionPolicyPort([old, a, next, paused, gone]);
    expect(readParameter(port, 'EG', 'recovery.pspFeeBearer', OPT)).toMatchObject({ ok: true, versionId: 'A', value: 'PLATFORM' });
    expect(evaluateRefundAfterPayout(REFUND, port, OPT)).toMatchObject({ outcome: 'ELIGIBLE', policyVersionIds: ['A'] });
  });
  it('handover at the boundary: the old version ends exactly when the new one starts (half-open windows never overlap)', () => {
    const t = daysAhead(5);
    const v1 = v({ id: 'v1', effectiveTo: t }); const v2 = v({ id: 'v2', effectiveFrom: t });
    const port = multiVersionPolicyPort([v1, v2]);
    expect(readParameter(port, 'EG', 'recovery.liabilityRule', { ...OPT, now: daysAhead(5) })).toMatchObject({ ok: true, versionId: 'v2' });
    expect(readParameter(port, 'EG', 'recovery.liabilityRule', { ...OPT, now: daysAhead(4) })).toMatchObject({ ok: true, versionId: 'v1' });
    expect(readParameter(port, 'EG', 'recovery.liabilityRule', { ...OPT, now: daysAgo(400) })).toMatchObject({ ok: false, reason: 'NOT_YET_EFFECTIVE' }); // before either began
  });
  it('overlapping windows are a CONFLICT during the overlap only', () => {
    const t = daysAhead(5);
    const port = multiVersionPolicyPort([v({ id: 'v1', effectiveTo: daysAhead(8) }), v({ id: 'v2', effectiveFrom: t })]);
    expect(readParameter(port, 'EG', 'recovery.liabilityRule', { ...OPT, now: daysAhead(6) })).toMatchObject({ ok: false, reason: 'CONFLICT' });
    expect(readParameter(port, 'EG', 'recovery.liabilityRule', { ...OPT, now: daysAhead(9) })).toMatchObject({ ok: true, versionId: 'v2' });
  });
  it('with no usable version the most informative reason wins; an empty store is MISSING', () => {
    expect(readParameter(multiVersionPolicyPort([]), 'EG', 'recovery.liabilityRule', OPT)).toEqual({ ok: false, reason: 'MISSING', versionIds: [] });
    expect(readParameter(multiVersionPolicyPort([v({ id: 'x', status: 'EXPIRED' }), v({ id: 'y', effectiveFrom: daysAhead(2) })]), 'EG', 'recovery.liabilityRule', OPT)).toMatchObject({ reason: 'EXPIRED' });
    expect(readParameter(multiVersionPolicyPort([v({ id: 'y', effectiveFrom: daysAhead(2) }), v({ id: 'z', status: 'SUPERSEDED' })]), 'EG', 'recovery.liabilityRule', OPT)).toMatchObject({ reason: 'NOT_YET_EFFECTIVE' });
    expect(readParameter(multiVersionPolicyPort([v({ id: 'z', status: 'SUPERSEDED' }), v({ id: 'w', status: 'DRAFT' })]), 'EG', 'recovery.liabilityRule', OPT)).toMatchObject({ reason: 'SUPERSEDED' });
    expect(readParameter(multiVersionPolicyPort([v({ id: 'w', status: 'DRAFT' })]), 'EG', 'recovery.liabilityRule', OPT)).toMatchObject({ reason: 'NOT_ACTIVE' });
    expect(readParameter(multiVersionPolicyPort([v({ id: 'w', status: 'SUSPENDED' }), v({ id: 'z', status: 'EXPIRED' })]), 'EG', 'recovery.liabilityRule', OPT)).toMatchObject({ reason: 'SUSPENDED' });
    expect(readParameter(multiVersionPolicyPort([a]), 'EG', 'recovery.liabilityRule', { allowTestOnly: true })).toMatchObject({ reason: 'NO_CLOCK' });
    const partial = policy({ unvalidated: ['recovery.pspFeeBearer'] });
    expect(readParameter(multiVersionPolicyPort([{ ...partial, id: 'P' }]), 'EG', 'recovery.pspFeeBearer', OPT)).toMatchObject({ reason: 'UNVALIDATED' });
    const noOverlay = { ...policy(), id: 'N', overlays: {} };
    expect(readParameter(multiVersionPolicyPort([noOverlay]), 'EG', 'recovery.pspFeeBearer', OPT)).toMatchObject({ reason: 'NO_OVERLAY' });
  });
});

describe('historical reproducibility: decisions carry the policy version used', () => {
  it('re-running a past decision on the versions it names gives the same answer even after those versions expired or were superseded', () => {
    const v1 = v({ id: 'v1', effectiveTo: daysAhead(5) });
    const v2 = v({ id: 'v2', effectiveFrom: daysAhead(5), overlays: { ...policy().overlays, EG: { ...policy().overlays.EG, 'recovery.eligibilityWindow': { ...policy().overlays.EG!['recovery.eligibilityWindow']!, value: { days: 5 } } } } });
    const live = multiVersionPolicyPort([v1, v2]);
    const first = evaluateRefundAfterPayout(REFUND, live, OPT);
    expect(first).toMatchObject({ outcome: 'ELIGIBLE', policyVersionIds: ['v1'] });
    const later = { ...OPT, now: daysAhead(6) };
    expect(evaluateRefundAfterPayout({ ...REFUND, now: daysAhead(6) }, live, later)).toMatchObject({ outcome: 'INELIGIBLE', reasons: ['OUTSIDE_WINDOW'], policyVersionIds: ['v2'] }); // v1 no longer governs
    const archived = [{ ...v1, status: 'SUPERSEDED' as const }, { ...v2, status: 'ACTIVE' as const }];
    const replay = historicalPolicyPort(archived, first.policyVersionIds);
    expect(evaluateRefundAfterPayout(REFUND, replay, { allowTestOnly: true })).toEqual(first);
  });
  it('the historical port reads exactly the named versions, ignores lifecycle and clock, and reports unknown ids and ambiguity', () => {
    const v1 = { ...v({ id: 'v1' }), status: 'EXPIRED' as const };
    expect(readParameter(historicalPolicyPort([v1], ['v1']), 'EG', 'recovery.pspFeeBearer', { allowTestOnly: true })).toMatchObject({ ok: true, versionId: 'v1' });
    expect(readParameter(historicalPolicyPort([v1], ['nope']), 'EG', 'recovery.pspFeeBearer', { allowTestOnly: true })).toEqual({ ok: false, reason: 'MISSING', versionIds: ['nope'] });
    expect(readParameter(historicalPolicyPort([v1, { ...v({ id: 'v2' }), status: 'SUPERSEDED' as const }], ['v1', 'v2']), 'EG', 'recovery.pspFeeBearer', { allowTestOnly: true })).toMatchObject({ reason: 'CONFLICT' });
    expect(readParameter(historicalPolicyPort([v1], ['v1']), 'SA', 'recovery.pspFeeBearer', { allowTestOnly: true })).toMatchObject({ ok: true }); // all three countries validated in this fixture
    expect(readParameter(historicalPolicyPort([{ ...v1, overlays: { EG: policy().overlays.EG } }], ['v1']), 'SA', 'recovery.pspFeeBearer', { allowTestOnly: true })).toMatchObject({ reason: 'NO_OVERLAY' });
    expect(readParameter(historicalPolicyPort([v1], ['v1']), 'EG', 'recovery.pspFeeBearer')).toMatchObject({ ok: false, reason: 'UNVALIDATED' }); // fixtures still refused
    expect(readParameter(historicalPolicyPort([policy({ unvalidated: ['recovery.pspFeeBearer'] })], ['TEST-ONLY-policy-v1']), 'EG', 'recovery.pspFeeBearer', { allowTestOnly: true })).toMatchObject({ reason: 'UNVALIDATED' });
  });
});

describe('the policy port is narrow: any object with lookup satisfies it (W493, U3)', () => {
  it('evaluators accept a hand-written port and use its answers verbatim', () => {
    const calls: string[] = [];
    const port: PayPolicyPort = { lookup: (country, key) => { calls.push(`${country}:${key}`); return { ok: false, reason: 'EXPIRED', versionIds: ['lib-7'] }; } };
    const d = evaluateRefundAfterPayout(REFUND, port, OPT);
    expect(d).toMatchObject({ outcome: 'INACTIVE_UNVALIDATED', policyVersionIds: ['lib-7'], gate: { reasons: { 'recovery.liabilityRule': 'EXPIRED' } } });
    expect(calls).toContain('EG:recovery.eligibilityWindow'); expect(calls.every((c) => c.startsWith('EG:'))).toBe(true);
    const okPort: PayPolicyPort = { lookup: (_c, key) => ({ ok: true, versionId: 'lib-8', value: key === 'recovery.eligibilityWindow' ? { days: 30 } : key === 'recovery.liabilityRule' ? { default: { mode: 'PROVIDER' } } : key === 'recovery.commissionOnRefund' ? 'REVERSE_PROPORTIONAL' : 'PLATFORM' } as never) };
    expect(evaluateRefundAfterPayout(REFUND, okPort, OPT)).toMatchObject({ outcome: 'ELIGIBLE', policyVersionIds: ['lib-8'] });
    expect(validatedValue(okPort, 'EG', 'recovery.pspFeeBearer', OPT)).toBe('PLATFORM');
  });
});
