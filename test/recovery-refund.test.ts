import { describe, expect, it } from 'vitest';
import { attributeLiability, evaluateRefundAfterPayout, type RefundAfterPayoutInput, emptyPolicy } from '@kiorly/pay-contract/recovery';
import { aed, daysAgo, egp, NOW, OPT, policy, sar } from './_recovery-helpers';

const base = (o: Partial<RefundAfterPayoutInput> = {}): RefundAfterPayoutInput => ({
  paymentId: 'pay1', refundId: 'rf1', country: 'EG', refundAmount: egp(4000), paymentGross: egp(10000), commission: egp(1000), pspFee: egp(300), pspFeeRefundable: false,
  providerSharePaid: egp(9000), alreadyRefunded: egp(0), activeRecovery: egp(0), payoutPhase: 'PAID_OUT', payoutAt: daysAgo(10), now: NOW, hasOpenDispute: false, ...o,
});

describe('attributeLiability (R076-2, R076-6)', () => {
  it('provider carries the base; commission reversal and the unrecoverable fee go to the platform (fee bearer PLATFORM)', () => {
    const l = attributeLiability(base(), policy(), 'EG', OPT);
    expect(l).toEqual({
      kind: 'ATTRIBUTED', customerRefund: egp(4000), commissionReversal: egp(400), pspFeeLoss: egp(120), providerBase: egp(3600), platformBase: egp(0),
      providerAttributed: egp(3600), platformAttributed: egp(520),
    });
  });
  it('fee bearer PROVIDER moves the fee loss onto the receivable', () => {
    const l = attributeLiability(base(), policy({ values: { 'recovery.pspFeeBearer': 'PROVIDER' } }), 'EG', OPT);
    expect(l).toMatchObject({ kind: 'ATTRIBUTED', providerAttributed: egp(3720), platformAttributed: egp(400) });
  });
  it('a fee the PSP gives back creates no loss', () => {
    expect(attributeLiability(base({ pspFeeRefundable: true }), policy(), 'EG', OPT)).toMatchObject({ pspFeeLoss: egp(0), platformAttributed: egp(400) });
  });
  it('PROVIDER_CARRIES keeps the whole refund on the liability rule: no commission reversal', () => {
    expect(attributeLiability(base(), policy({ values: { 'recovery.commissionOnRefund': 'PROVIDER_CARRIES' } }), 'EG', OPT)).toMatchObject({ commissionReversal: egp(0), providerBase: egp(4000), providerAttributed: egp(4000), platformAttributed: egp(120) });
  });
  it('PLATFORM liability: the provider is attributed nothing', () => {
    const l = attributeLiability(base(), policy({ values: { 'recovery.liabilityRule': { default: { mode: 'PLATFORM' } } } }), 'EG', OPT);
    expect(l).toMatchObject({ providerBase: egp(0), providerAttributed: egp(0), platformBase: egp(3600), platformAttributed: egp(4120) });
  });
  it('SHARED_BPS splits the base exactly (provider share by basis points, remainder to the platform)', () => {
    const l = attributeLiability(base(), policy({ values: { 'recovery.liabilityRule': { default: { mode: 'SHARED_BPS', providerBps: 2500 } } } }), 'EG', OPT);
    expect(l).toMatchObject({ providerBase: egp(900), platformBase: egp(2700), providerAttributed: egp(900), platformAttributed: egp(3220) });
  });
  it('a byReason rule wins over the default; an unmatched reason falls back to the default', () => {
    const p = policy({ values: { 'recovery.liabilityRule': { default: { mode: 'PROVIDER' }, byReason: { PLATFORM_ERROR: { mode: 'PLATFORM' } } } } });
    expect(attributeLiability(base({ reason: 'PLATFORM_ERROR' }), p, 'EG', OPT)).toMatchObject({ providerAttributed: egp(0) });
    expect(attributeLiability(base({ reason: 'OTHER' }), p, 'EG', OPT)).toMatchObject({ providerAttributed: egp(3600) });
    expect(attributeLiability(base(), p, 'EG', OPT)).toMatchObject({ providerAttributed: egp(3600) });
  });
  it('REVIEW mode is UNDECIDED, never a guess', () => {
    const p = policy({ values: { 'recovery.liabilityRule': { default: { mode: 'REVIEW' } } } });
    expect(attributeLiability(base(), p, 'EG', OPT)).toEqual({ kind: 'UNDECIDED', reason: 'REVIEW_RULE' });
  });
  it('lists exactly the unvalidated parameters, and an unknown country lists all three', () => {
    expect(attributeLiability(base(), policy({ unvalidated: ['recovery.pspFeeBearer', 'recovery.liabilityRule'] }), 'EG', OPT)).toEqual({ kind: 'UNVALIDATED', missing: ['recovery.liabilityRule', 'recovery.pspFeeBearer'] });
    expect(attributeLiability(base(), policy({ unvalidated: ['recovery.commissionOnRefund'] }), 'EG', OPT)).toEqual({ kind: 'UNVALIDATED', missing: ['recovery.commissionOnRefund'] });
    expect(attributeLiability(base(), policy(), 'XX', OPT)).toEqual({ kind: 'UNVALIDATED', missing: ['recovery.commissionOnRefund', 'recovery.liabilityRule', 'recovery.pspFeeBearer'] });
    expect(attributeLiability(base(), policy(), 'EG')).toMatchObject({ kind: 'UNVALIDATED' }); // TEST-ONLY evidence is refused without the opt-in
  });
  it('full refund reverses the whole commission; the parts always sum to the refund plus the fee loss (property over amounts, rules and fee bearers)', () => {
    const rules = [{ mode: 'PROVIDER' }, { mode: 'PLATFORM' }, { mode: 'SHARED_BPS', providerBps: 3333 }, { mode: 'SHARED_BPS', providerBps: 1 }, { mode: 'SHARED_BPS', providerBps: 10000 }] as const;
    for (const rule of rules) for (const bearer of ['PROVIDER', 'PLATFORM'] as const) for (const commissionRule of ['REVERSE_PROPORTIONAL', 'PROVIDER_CARRIES'] as const) {
      const p = policy({ values: { 'recovery.liabilityRule': { default: rule }, 'recovery.pspFeeBearer': bearer, 'recovery.commissionOnRefund': commissionRule } });
      for (const r of [1, 2, 3, 7, 333, 3333, 4000, 9999, 10000]) {
        const l = attributeLiability(base({ refundAmount: egp(r), commission: egp(1001), pspFee: egp(299) }), p, 'EG', OPT);
        expect(l.kind).toBe('ATTRIBUTED');
        if (l.kind !== 'ATTRIBUTED') continue;
        expect(l.providerAttributed.amountMinor + l.platformAttributed.amountMinor).toBe(r + l.pspFeeLoss.amountMinor);
        expect(l.providerBase.amountMinor + l.platformBase.amountMinor + l.commissionReversal.amountMinor).toBe(r);
        for (const m of [l.commissionReversal, l.pspFeeLoss, l.providerBase, l.platformBase, l.providerAttributed, l.platformAttributed]) expect(m.amountMinor).toBeGreaterThanOrEqual(0);
        expect(l.commissionReversal.amountMinor).toBeLessThanOrEqual(1001); expect(l.pspFeeLoss.amountMinor).toBeLessThanOrEqual(299);
        if (r === 10000 && commissionRule === 'REVERSE_PROPORTIONAL') expect(l.commissionReversal.amountMinor).toBe(1001);
        if (r === 10000) expect(l.pspFeeLoss.amountMinor).toBe(299);
        expect(l.customerRefund).toEqual(egp(r));
      }
    }
  });
  it('HALF_EVEN rounding of proportional parts is exact BigInt math (no floats): 1/3 of 1000 -> 333, 1/2 of 5 -> 2 and 3/2 -> 2', () => {
    const l = attributeLiability(base({ refundAmount: egp(3333), commission: egp(1000), paymentGross: egp(10000) }), policy(), 'EG', OPT);
    expect(l).toMatchObject({ commissionReversal: egp(333) });
    const tie = attributeLiability(base({ refundAmount: egp(1), commission: egp(5), paymentGross: egp(2) }), policy(), 'EG', OPT);
    expect(tie).toMatchObject({ commissionReversal: egp(2) }); // 5*1/2 = 2.5 -> HALF_EVEN 2
    const tie2 = attributeLiability(base({ refundAmount: egp(1), commission: egp(3), paymentGross: egp(2) }), policy(), 'EG', OPT);
    expect(tie2).toMatchObject({ commissionReversal: egp(2) }); // 1.5 -> 2
  });
  it('a zero gross is refused (division by zero never silently becomes zero)', () => {
    expect(() => attributeLiability(base({ paymentGross: egp(0) }), policy(), 'EG', OPT)).toThrow();
  });
  it('works per currency without mixing: SAR and AED amounts keep their currency', () => {
    const l = attributeLiability(base({ refundAmount: sar(4000), paymentGross: sar(10000), commission: sar(1000), pspFee: sar(300) }), policy(), 'SA', OPT);
    expect(l).toMatchObject({ providerAttributed: sar(3600), platformAttributed: sar(520) });
    const a = attributeLiability(base({ refundAmount: aed(4000), paymentGross: aed(10000), commission: aed(1000), pspFee: aed(300) }), policy(), 'AE', OPT);
    expect(a).toMatchObject({ providerAttributed: aed(3600) });
  });
});

describe('evaluateRefundAfterPayout (R076-1)', () => {
  it('A-1 full refund after payout: ELIGIBLE under a TEST-ONLY validated policy, advanced from platform funds, receivable equals the provider-attributed amount', () => {
    const d = evaluateRefundAfterPayout(base({ refundAmount: egp(10000), providerSharePaid: egp(9000) }), policy(), OPT);
    expect(d.outcome).toBe('ELIGIBLE');
    expect(d.fundsSource).toBe('PLATFORM_ADVANCE');
    expect(d.liability).toMatchObject({ customerRefund: egp(10000), commissionReversal: egp(1000), providerAttributed: egp(9000) });
    expect(d.recoverableRemaining).toEqual(egp(9000));
    expect(d.reasons).toEqual([]); expect(d.policyVersionIds).toEqual(['TEST-ONLY-policy-v1']);
    expect(d.gate).toMatchObject({ status: 'ACTIVE' });
  });
  it('partial refund: ELIGIBLE', () => { const d = evaluateRefundAfterPayout(base(), policy(), OPT); expect(d.outcome).toBe('ELIGIBLE'); expect(d.liability?.providerAttributed).toEqual(egp(3600)); });
  it('A-20: with an empty policy the decision is INACTIVE_UNVALIDATED with the missing keys, and nothing is attributed', () => {
    const d = evaluateRefundAfterPayout(base(), emptyPolicy('p0', 'm', '2026-01-01'), OPT);
    expect(d.outcome).toBe('INACTIVE_UNVALIDATED'); expect(d.reasons).toEqual(['GATE_INACTIVE']); expect(d.liability).toBeUndefined(); expect(d.fundsSource).toBeUndefined();
    expect(d.gate).toMatchObject({ status: 'INACTIVE_UNVALIDATED', missing: ['recovery.eligibilityWindow', 'recovery.liabilityRule', 'recovery.commissionOnRefund', 'recovery.pspFeeBearer'] });
    expect(d.recoverableRemaining).toEqual(egp(9000));
  });
  it('without the TEST-ONLY opt-in even a fully populated test policy is INACTIVE (production never accepts fixtures)', () => {
    expect(evaluateRefundAfterPayout(base(), policy()).outcome).toBe('INACTIVE_UNVALIDATED');
  });
  it('a country with no validated overlay stays inactive while another is active', () => {
    const p = policy({ countries: ['EG'] });
    expect(evaluateRefundAfterPayout(base({ country: 'EG' }), p, OPT).outcome).toBe('ELIGIBLE');
    expect(evaluateRefundAfterPayout(base({ country: 'SA' }), p, OPT).outcome).toBe('INACTIVE_UNVALIDATED');
  });
  it('before the payout this engine is not involved (the existing refund path applies)', () => {
    const d = evaluateRefundAfterPayout(base({ payoutPhase: 'NOT_PAID_OUT' }), policy(), OPT);
    expect(d).toMatchObject({ outcome: 'NOT_AFTER_PAYOUT', reasons: ['NOT_PAID_OUT'] }); expect(d.gate).toBeUndefined();
  });
  it('a payout in flight is treated as paid out and flagged', () => {
    expect(evaluateRefundAfterPayout(base({ payoutPhase: 'PAYOUT_IN_FLIGHT' }), policy(), OPT)).toMatchObject({ outcome: 'ELIGIBLE', reasons: ['PAYOUT_IN_FLIGHT'] });
  });
  it('input sanity comes first: currency mismatch, non-positive and non-integer amounts, more than refundable', () => {
    expect(evaluateRefundAfterPayout(base({ commission: sar(1000) }), policy(), OPT)).toMatchObject({ outcome: 'INELIGIBLE', reasons: ['CURRENCY_MISMATCH'] });
    expect(evaluateRefundAfterPayout(base({ activeRecovery: aed(0) }), policy(), OPT)).toMatchObject({ outcome: 'INELIGIBLE', reasons: ['CURRENCY_MISMATCH'] });
    expect(evaluateRefundAfterPayout(base({ refundAmount: egp(0) }), policy(), OPT)).toMatchObject({ outcome: 'INELIGIBLE', reasons: ['AMOUNT_NOT_POSITIVE'] });
    expect(evaluateRefundAfterPayout(base({ refundAmount: egp(-5) }), policy(), OPT)).toMatchObject({ outcome: 'INELIGIBLE', reasons: ['AMOUNT_NOT_POSITIVE'] });
    expect(evaluateRefundAfterPayout(base({ refundAmount: egp(1.5) }), policy(), OPT)).toMatchObject({ outcome: 'INELIGIBLE', reasons: ['AMOUNT_NOT_POSITIVE'] });
    expect(evaluateRefundAfterPayout(base({ refundAmount: egp(10001) }), policy(), OPT)).toMatchObject({ outcome: 'INELIGIBLE', reasons: ['EXCEEDS_REFUNDABLE'] });
    expect(evaluateRefundAfterPayout(base({ refundAmount: egp(5001), alreadyRefunded: egp(5000) }), policy(), OPT)).toMatchObject({ outcome: 'INELIGIBLE', reasons: ['EXCEEDS_REFUNDABLE'] });
    expect(evaluateRefundAfterPayout(base({ refundAmount: egp(5000), alreadyRefunded: egp(5000) }), policy(), OPT).outcome).toBe('ELIGIBLE');
    expect(evaluateRefundAfterPayout(base({ refundAmount: egp(1), alreadyRefunded: egp(12000) }), policy(), OPT)).toMatchObject({ reasons: ['EXCEEDS_REFUNDABLE'] });
  });
  it('input sanity wins over a closed gate and the payout phase (the cheapest checks first)', () => {
    expect(evaluateRefundAfterPayout(base({ refundAmount: egp(0), payoutPhase: 'NOT_PAID_OUT' }), emptyPolicy('p', 'm', 'd'), OPT).reasons).toEqual(['AMOUNT_NOT_POSITIVE']);
  });
  it('the eligibility window is measured from the payout and is inclusive', () => {
    expect(evaluateRefundAfterPayout(base({ payoutAt: daysAgo(30) }), policy(), OPT).outcome).toBe('ELIGIBLE');
    expect(evaluateRefundAfterPayout(base({ payoutAt: new Date(Date.parse(NOW) - 30 * 86_400_000 - 1).toISOString() }), policy(), OPT)).toMatchObject({ outcome: 'INELIGIBLE', reasons: ['OUTSIDE_WINDOW'] });
    expect(evaluateRefundAfterPayout(base({ payoutAt: daysAgo(31) }), policy(), OPT).outcome).toBe('INELIGIBLE');
    const wide = policy({ values: { 'recovery.eligibilityWindow': { days: 90 } } });
    expect(evaluateRefundAfterPayout(base({ payoutAt: daysAgo(89) }), wide, OPT).outcome).toBe('ELIGIBLE');
  });
  it('an unreadable payout or clock date goes to review rather than guessing', () => {
    expect(evaluateRefundAfterPayout(base({ payoutAt: undefined }), policy(), OPT)).toMatchObject({ outcome: 'NEEDS_REVIEW', reasons: ['PAYOUT_DATE_INVALID'] });
    expect(evaluateRefundAfterPayout(base({ payoutAt: 'garbage' }), policy(), OPT).outcome).toBe('NEEDS_REVIEW');
    expect(evaluateRefundAfterPayout(base({ now: 'garbage' }), policy(), OPT)).toMatchObject({ outcome: 'INACTIVE_UNVALIDATED', gate: { reasons: { 'recovery.eligibilityWindow': 'NO_CLOCK' } } }); // no readable instant: nothing can be shown to be in effect
  });
  it('a refund while a dispute is open is DUPLICATE_RISK by default and allowed only when the caller says so', () => {
    expect(evaluateRefundAfterPayout(base({ hasOpenDispute: true }), policy(), OPT)).toMatchObject({ outcome: 'DUPLICATE_RISK', reasons: ['OPEN_DISPUTE'] });
    expect(evaluateRefundAfterPayout(base({ hasOpenDispute: true }), policy(), { ...OPT, refundWhileDisputed: 'REFUSE' }).outcome).toBe('DUPLICATE_RISK');
    expect(evaluateRefundAfterPayout(base({ hasOpenDispute: true }), policy(), { ...OPT, refundWhileDisputed: 'ALLOW' }).outcome).toBe('ELIGIBLE');
  });
  it('UNDECIDED liability goes to review with no attribution', () => {
    const p = policy({ values: { 'recovery.liabilityRule': { default: { mode: 'REVIEW' } } } });
    const d = evaluateRefundAfterPayout(base(), p, OPT);
    expect(d).toMatchObject({ outcome: 'NEEDS_REVIEW', reasons: ['LIABILITY_UNDECIDED'] }); expect(d.liability).toBeUndefined();
  });
  it('A-2 several partial refunds never exceed the provider share paid (I6): the cap sends the excess to review, never to the platform silently', () => {
    const d = evaluateRefundAfterPayout(base({ refundAmount: egp(4000), activeRecovery: egp(6000) }), policy(), OPT);
    expect(d).toMatchObject({ outcome: 'NEEDS_REVIEW', reasons: ['RECOVERY_CAP_EXCEEDED'], recoverableRemaining: egp(3000) });
    expect(d.liability?.providerAttributed).toEqual(egp(3600)); expect(d.fundsSource).toBe('PLATFORM_ADVANCE');
    expect(evaluateRefundAfterPayout(base({ refundAmount: egp(4000), activeRecovery: egp(5400) }), policy(), OPT).outcome).toBe('ELIGIBLE'); // 9000-5400 = 3600 exactly fits
    expect(evaluateRefundAfterPayout(base({ refundAmount: egp(4000), activeRecovery: egp(5401) }), policy(), OPT).outcome).toBe('NEEDS_REVIEW');
    let active = 0; let provider = 0;
    for (const r of [3000, 3000, 3000, 3000]) { const dd = evaluateRefundAfterPayout(base({ refundAmount: egp(r), activeRecovery: egp(active), alreadyRefunded: egp(active) }), policy(), OPT); if (dd.outcome === 'ELIGIBLE') { active += dd.liability!.providerAttributed.amountMinor; provider += dd.liability!.providerAttributed.amountMinor; } }
    expect(provider).toBeLessThanOrEqual(9000);
  });
  it('a PLATFORM-liability refund attributes nothing to the provider even when the provider has no recoverable share left', () => {
    const p = policy({ values: { 'recovery.liabilityRule': { default: { mode: 'PLATFORM' } } } });
    expect(evaluateRefundAfterPayout(base({ activeRecovery: egp(9000) }), p, OPT).outcome).toBe('ELIGIBLE');
  });
  it('evaluation is deterministic and reads nothing but its input (same input, same answer)', () => {
    const a = evaluateRefundAfterPayout(base(), policy(), OPT); const b = evaluateRefundAfterPayout(base(), policy(), OPT);
    expect(a).toEqual(b);
  });
  it('multi-currency isolation: SAR and AED decisions are independent of EGP data', () => {
    const p = policy();
    const sa = evaluateRefundAfterPayout(base({ country: 'SA', refundAmount: sar(4000), paymentGross: sar(10000), commission: sar(1000), pspFee: sar(300), providerSharePaid: sar(9000), alreadyRefunded: sar(0), activeRecovery: sar(0) }), p, OPT);
    expect(sa.outcome).toBe('ELIGIBLE'); expect(sa.liability?.providerAttributed).toEqual(sar(3600));
    expect(evaluateRefundAfterPayout(base({ country: 'AE', refundAmount: aed(1), paymentGross: sar(10000) }), p, OPT).reasons).toEqual(['CURRENCY_MISMATCH']);
  });
});
