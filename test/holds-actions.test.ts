import { describe, expect, it } from 'vitest';
import {
  evaluateHoldAction, HOLD_ACTIONS, HOLD_CLASSES, HOLD_EFFECT_DESTINATIONS, HOLD_STATES, emptyPolicy, type Approval, type HoldActionContext, type HoldAction, type HoldView, type DispositionBeneficiary,
} from '@kiorly/pay-contract/holds';
import { aed, egp, hold, NOW, OPT, policy, sar } from './_recovery-helpers';

const ap = (id: string, fn: Approval['function'], mfa = true): Approval => ({ approverId: id, function: fn, mfaFresh: mfa });
const FIN_CHK = [ap('c1', 'FINANCE'), ap('c2', 'CHECKER')];
const ctx = (o: Partial<HoldActionContext> = {}): HoldActionContext => ({ makerId: 'maker', approvals: FIN_CHK, policy: policy(), country: 'EG', now: NOW, ...o });
const legal = { reference: 'CASE-1', fields: { issuer: 'court', caseNumber: '17' } };
const order = (o: Partial<HoldView> = {}) => hold({ holdClass: 'REGULATORY_OR_JUDICIAL_ORDER', state: 'ORDER_PENDING', scope: { kind: 'PROVIDER_FULL' }, ...o });
const LEGAL2 = [ap('l1', 'LEGAL'), ap('l2', 'LEGAL')];

describe('release (R082-3): controlled, partial, undisputed funds', () => {
  it('full release: the effect is PAYOUT_HOLD -> PAYABLE for exactly the remainder, with class authority', () => {
    const d = evaluateHoldAction(hold(), 'RELEASE_FULL', ctx(), OPT);
    expect(d).toMatchObject({ allowed: true, reasons: [], targetState: 'RELEASED', effect: { kind: 'RELEASE', from: 'PAYOUT_HOLD', to: 'PAYABLE', amount: egp(5000) } });
    expect(d.approval?.ok).toBe(true); expect(d.autoApproved).toBeUndefined();
    expect(evaluateHoldAction(hold({ released: egp(2000) }), 'RELEASE_FULL', ctx(), OPT).effect?.amount).toEqual(egp(3000));
  });
  it('approvals: maker never approves, the class functions must be covered, fresh MFA, enough people', () => {
    const r = (approvals: Approval[]) => evaluateHoldAction(hold(), 'RELEASE_FULL', ctx({ approvals }), OPT);
    expect(r([])).toMatchObject({ allowed: false, reasons: ['RELEASE_AUTHORITY_INSUFFICIENT'], effect: null });
    expect(r([ap('c2', 'CHECKER')]).reasons).toEqual(['RELEASE_AUTHORITY_INSUFFICIENT']);
    expect(r([ap('maker', 'FINANCE'), ap('c2', 'CHECKER')]).allowed).toBe(false);
    expect(r([ap('c1', 'FINANCE', false), ap('c2', 'CHECKER')]).allowed).toBe(false);
    expect(r([ap('c1', 'FINANCE'), ap('c1', 'CHECKER')]).allowed).toBe(false);
    expect(evaluateHoldAction(hold(), 'RELEASE_FULL', ctx({ approvals: [ap('c1', 'FINANCE', false), ap('c2', 'CHECKER')], requireFreshMfa: false }), OPT).allowed).toBe(true);
    const same = evaluateHoldAction(hold(), 'RELEASE_FULL', ctx({ approvals: [ap('c1', 'FINANCE'), ap('c1', 'CHECKER')] }), OPT);
    expect(same.reasons).toEqual(['APPROVAL_INSUFFICIENT']);
  });
  it('confirmed fraud needs compliance AND legal, two approvers; suspected fraud needs risk and a checker', () => {
    const cf = hold({ holdClass: 'CONFIRMED_FRAUD' });
    expect(evaluateHoldAction(cf, 'RELEASE_FULL', ctx({ approvals: FIN_CHK }), OPT).allowed).toBe(false);
    expect(evaluateHoldAction(cf, 'RELEASE_FULL', ctx({ approvals: [ap('a', 'COMPLIANCE'), ap('b', 'LEGAL')] }), OPT).allowed).toBe(true);
    expect(evaluateHoldAction(cf, 'RELEASE_FULL', ctx({ approvals: [ap('a', 'COMPLIANCE'), ap('a', 'LEGAL')] }), OPT).allowed).toBe(false);
    const sf = hold({ holdClass: 'SUSPECTED_FRAUD' });
    expect(evaluateHoldAction(sf, 'RELEASE_FULL', ctx({ approvals: [ap('a', 'RISK'), ap('b', 'CHECKER')] }), OPT).allowed).toBe(true);
    expect(evaluateHoldAction(sf, 'RELEASE_FULL', ctx({ approvals: FIN_CHK }), OPT).allowed).toBe(false);
  });
  it('amount tiers can only raise the approver count', () => {
    const p = policy({ values: { 'approval.thresholds': { tiers: [{ currency: 'EGP', atOrAboveMinor: 5000, requiredApprovers: 3 }] } } });
    expect(evaluateHoldAction(hold(), 'RELEASE_FULL', ctx({ policy: p }), OPT).allowed).toBe(false);
    expect(evaluateHoldAction(hold(), 'RELEASE_FULL', ctx({ policy: p, approvals: [...FIN_CHK, ap('c3', 'OPS')] }), OPT).allowed).toBe(true);
    expect(evaluateHoldAction(hold({ placed: egp(4999), scope: { kind: 'PROVIDER_PARTIAL', amount: egp(4999) } }), 'RELEASE_FULL', ctx({ policy: p }), OPT).allowed).toBe(true);
  });
  it('amount rules: positive, same currency, never above the remainder; a full release must equal the remainder', () => {
    const r = (amount?: ReturnType<typeof egp>, a: HoldAction = 'RELEASE_PARTIAL') => evaluateHoldAction(hold(), a, ctx({ amount }), OPT);
    expect(r(undefined)).toMatchObject({ allowed: false, reasons: ['AMOUNT_INVALID'] });
    expect(r(egp(0)).reasons).toEqual(['AMOUNT_INVALID']); expect(r(egp(-1)).reasons).toEqual(['AMOUNT_INVALID']); expect(r(egp(1.5)).reasons).toEqual(['AMOUNT_INVALID']);
    expect(r(sar(10)).reasons).toEqual(['CURRENCY_MISMATCH']); expect(r(egp(5001)).reasons).toEqual(['EXCEEDS_REMAINDER']);
    expect(r(egp(4999), 'RELEASE_FULL').reasons).toEqual(['FULL_RELEASE_MUST_EQUAL_REMAINDER']);
    expect(r(egp(5000), 'RELEASE_FULL').allowed).toBe(true);
    expect(evaluateHoldAction(hold({ released: egp(5000) }), 'RELEASE_FULL', ctx(), OPT)).toMatchObject({ allowed: false, reasons: ['AMOUNT_INVALID'] }); // nothing left to release
  });
  it('A-13 partial release of the undisputed rest: the disputed amount stays; a partial equal to the remainder ends RELEASED', () => {
    const h = hold({ placed: egp(10000), scope: { kind: 'PROVIDER_FULL' } });
    const d = evaluateHoldAction(h, 'RELEASE_PARTIAL', ctx({ amount: egp(7000), disputedAmount: egp(3000) }), OPT);
    expect(d).toMatchObject({ allowed: true, targetState: 'PARTIALLY_RELEASED', effect: { amount: egp(7000), to: 'PAYABLE' } });
    expect(evaluateHoldAction(h, 'RELEASE_PARTIAL', ctx({ amount: egp(7001), disputedAmount: egp(3000) }), OPT).reasons).toEqual(['EXCEEDS_RELEASABLE']);
    expect(evaluateHoldAction(h, 'RELEASE_FULL', ctx({ disputedAmount: egp(3000) }), OPT).reasons).toEqual(['DISPUTED_AMOUNT_RETAINED']);
    expect(evaluateHoldAction(h, 'RELEASE_PARTIAL', ctx({ amount: egp(10000) }), OPT)).toMatchObject({ allowed: true, targetState: 'RELEASED' });
  });
  it('a class without partial release refuses it (permanent termination settles in full)', () => {
    const t = hold({ holdClass: 'PERMANENT_TERMINATION', scope: { kind: 'PROVIDER_FULL' } });
    expect(evaluateHoldAction(t, 'RELEASE_PARTIAL', ctx({ amount: egp(10) }), OPT).reasons).toEqual(['PARTIAL_NOT_ALLOWED_FOR_CLASS']);
    expect(evaluateHoldAction(t, 'RELEASE_FULL', ctx(), OPT).allowed).toBe(true);
  });
  it('a won dispute releases the disputed amount of a FINANCIAL_DISPUTE hold with no approver (the provider own money); no other class and no other amount gets this', () => {
    const d = hold({ holdClass: 'FINANCIAL_DISPUTE', scope: { kind: 'DISPUTED_AMOUNT', disputeId: 'd1', amount: egp(2000) }, placed: egp(2000) });
    expect(evaluateHoldAction(d, 'RELEASE_FULL', ctx({ approvals: [], disputeWon: true }), OPT)).toMatchObject({ allowed: true, autoApproved: true, targetState: 'RELEASED', effect: { to: 'PAYABLE', amount: egp(2000) } });
    expect(evaluateHoldAction(d, 'RELEASE_FULL', ctx({ approvals: [] }), OPT).allowed).toBe(false); // dispute not won: retained
    expect(evaluateHoldAction(d, 'RELEASE_FULL', ctx({ approvals: [], disputeWon: false }), OPT).allowed).toBe(false);
    expect(evaluateHoldAction(hold({ ...d, holdClass: 'ADMIN_SUSPENSION' }), 'RELEASE_FULL', ctx({ approvals: [], disputeWon: true }), OPT).allowed).toBe(false);
    const wide = hold({ holdClass: 'FINANCIAL_DISPUTE', scope: { kind: 'DISPUTED_AMOUNT', disputeId: 'd1', amount: egp(2000) }, placed: egp(3000) });
    expect(evaluateHoldAction(wide, 'RELEASE_FULL', ctx({ approvals: [], disputeWon: true }), OPT).allowed).toBe(false); // remainder above the disputed amount needs approvers
    expect(evaluateHoldAction(wide, 'RELEASE_PARTIAL', ctx({ approvals: [], disputeWon: true, amount: egp(2000), disputedAmount: egp(0) }), OPT)).toMatchObject({ allowed: true, autoApproved: true, targetState: 'PARTIALLY_RELEASED' });
    expect(evaluateHoldAction(wide, 'RELEASE_PARTIAL', ctx({ approvals: [], disputeWon: true, amount: egp(2001), disputedAmount: egp(0) }), OPT).allowed).toBe(false);
    expect(evaluateHoldAction(d, 'RELEASE_FULL', ctx({ approvals: [], disputeWon: true }), { ...OPT, allowTestOnly: false }).allowed).toBe(true); // release needs no legal parameter
  });
  it('only states that can reach the target may act; a closed or unplaced hold releases nothing', () => {
    for (const state of ['PROPOSED', 'RELEASED', 'CONVERTED', 'CLOSED'] as const) expect(evaluateHoldAction(hold({ state }), 'RELEASE_FULL', ctx(), OPT)).toMatchObject({ allowed: false, reasons: ['STATE_NOT_ALLOWED'], effect: null });
    for (const state of ['ACTIVE', 'REVIEW_DUE', 'APPEALED', 'PARTIALLY_RELEASED', 'ORDER_PENDING'] as const) expect(evaluateHoldAction(hold({ state }), 'RELEASE_FULL', ctx(), OPT).allowed).toBe(true);
  });
});

describe('conversion to recovery (needs the validated policy, an approved claim, class authority)', () => {
  const conv = (o: Partial<HoldActionContext> = {}, h = hold()) => evaluateHoldAction(h, 'CONVERT_TO_RECOVERY', ctx({ amount: egp(3000), claimRef: 'claim1', claimOutstanding: egp(3500), ...o }), OPT);
  it('moves PAYOUT_HOLD to PROVIDER_RECEIVABLE only when the gate is active', () => {
    expect(conv()).toMatchObject({ allowed: true, targetState: 'CONVERTED', effect: { kind: 'CONVERT_TO_RECOVERY', from: 'PAYOUT_HOLD', to: 'PROVIDER_RECEIVABLE', amount: egp(3000) }, gate: { status: 'ACTIVE', operation: 'CONVERT_HOLD_TO_RECOVERY' } });
    expect(conv({ policy: emptyPolicy('p', 'm', 'd') })).toMatchObject({ allowed: false, reasons: ['GATE_INACTIVE'], effect: null });
    expect(conv({ policy: { ...policy(), status: 'EXPIRED' } }).reasons).toEqual(['GATE_INACTIVE']);
  });
  it('needs a claim, its outstanding amount in the same currency, and never more than it owes', () => {
    expect(conv({ claimRef: undefined }).reasons).toEqual(['CLAIM_REQUIRED']);
    expect(conv({ claimOutstanding: undefined }).reasons).toEqual(['CURRENCY_MISMATCH']);
    expect(conv({ claimOutstanding: sar(9999) }).reasons).toEqual(['CURRENCY_MISMATCH']);
    expect(conv({ claimOutstanding: egp(2999) }).reasons).toEqual(['EXCEEDS_CLAIM_OUTSTANDING']);
    expect(conv({ claimOutstanding: egp(3000) }).allowed).toBe(true);
    expect(conv({ approvals: [] }).allowed).toBe(false);
  });
});

describe('legal disposition: never a forfeiture to Kiorly (R082, rule 5)', () => {
  const dispose = (o: Partial<HoldActionContext> = {}, h = order()) => evaluateHoldAction(h, 'LEGAL_DISPOSITION', ctx({ amount: egp(5000), approvals: LEGAL2, legalBasis: legal, beneficiary: { kind: 'AUTHORITY', reference: 'court-17' }, ...o }), OPT);
  it('allowed only with ORDER_PENDING, the validated order fields, a legal reference, a non-platform beneficiary and two distinct LEGAL approvers; the effect goes to LEGAL_DISPOSITION:<case>', () => {
    expect(dispose()).toMatchObject({ allowed: true, targetState: 'CLOSED', effect: { kind: 'LEGAL_DISPOSITION', from: 'PAYOUT_HOLD', to: 'LEGAL_DISPOSITION', caseRef: 'CASE-1', amount: egp(5000) }, gate: { status: 'ACTIVE', operation: 'HONOUR_ORDER' } });
    expect(dispose({ amount: egp(2000) })).toMatchObject({ allowed: true, targetState: 'PARTIALLY_RELEASED' });
    expect(dispose({ beneficiary: { kind: 'NAMED_PARTY', reference: 'claimant' } }).allowed).toBe(true);
  });
  it('each missing ingredient refuses it with its own reason', () => {
    expect(dispose({ beneficiary: { kind: 'PLATFORM', reference: 'kiorly' } })).toMatchObject({ allowed: false, reasons: ['FORFEITURE_REFUSED'], effect: null });
    expect(dispose({ beneficiary: undefined }).reasons).toEqual(['BENEFICIARY_REQUIRED']);
    expect(dispose({ beneficiary: { kind: 'AUTHORITY', reference: '' } }).reasons).toEqual(['BENEFICIARY_REQUIRED']);
    expect(dispose({ legalBasis: undefined }).reasons).toEqual(['LEGAL_BASIS_REQUIRED']);
    expect(dispose({ legalBasis: { reference: '  ' } }).reasons).toEqual(['LEGAL_BASIS_REQUIRED']);
    expect(dispose({ legalBasis: { reference: 'C' } }).reasons).toEqual(['ORDER_FIELDS_MISSING']);
    expect(dispose({ legalBasis: { reference: 'C', fields: { issuer: 'court', caseNumber: ' ' } } }).reasons).toEqual(['ORDER_FIELDS_MISSING']);
    expect(dispose({ approvals: [ap('l1', 'LEGAL')] }).reasons).toEqual(['APPROVAL_INSUFFICIENT']);
    expect(dispose({ approvals: [ap('l1', 'LEGAL'), ap('l1', 'LEGAL')] }).allowed).toBe(false);
    expect(dispose({ approvals: [ap('l1', 'LEGAL'), ap('l2', 'FINANCE')] }).allowed).toBe(false); // the second approver is not legal
    expect(dispose({ approvals: [ap('maker', 'LEGAL'), ap('l2', 'LEGAL')] }).allowed).toBe(false);
    expect(dispose({ approvals: [ap('l1', 'LEGAL', false), ap('l2', 'LEGAL')] }).allowed).toBe(false);
  });
  it('INACTIVE until validated: an empty, expired or future-dated policy refuses; the order must be pending', () => {
    expect(dispose({ policy: emptyPolicy('p', 'm', 'd') })).toMatchObject({ allowed: false, reasons: ['GATE_INACTIVE'] });
    expect(dispose({ policy: { ...policy(), effectiveFrom: '2027-01-01T00:00:00Z' } }).reasons).toEqual(['GATE_INACTIVE']);
    expect(dispose({}, order({ state: 'ACTIVE' })).reasons).toEqual(['ORDER_PENDING_REQUIRED']);
    expect(dispose({}, order({ state: 'PROPOSED' })).allowed).toBe(false); expect(dispose({}, order({ state: 'PROPOSED' })).reasons).toContain('ORDER_PENDING_REQUIRED');
    expect(dispose({ amount: egp(5001) }).reasons).toEqual(['EXCEEDS_REMAINDER']);
  });
  it('no forfeiture, exhaustively: across every class, state, action, beneficiary and approver set, an allowed effect never leaves the three provider-side destinations', () => {
    const benes: (DispositionBeneficiary | undefined)[] = [undefined, { kind: 'PLATFORM', reference: 'kiorly' }, { kind: 'AUTHORITY', reference: 'a' }, { kind: 'NAMED_PARTY', reference: 'n' }];
    const approvalSets: Approval[][] = [[], FIN_CHK, LEGAL2, [ap('a', 'COMPLIANCE'), ap('b', 'LEGAL')], [ap('a', 'RISK'), ap('b', 'CHECKER')], [ap('a', 'LEGAL'), ap('b', 'LEGAL'), ap('c', 'FINANCE'), ap('d', 'CHECKER'), ap('e', 'COMPLIANCE'), ap('f', 'RISK')]];
    let allowed = 0; let dispositions = 0; let forfeitAttempts = 0;
    for (const holdClass of HOLD_CLASSES) for (const state of HOLD_STATES) for (const action of HOLD_ACTIONS) for (const beneficiary of benes) for (const approvals of approvalSets) for (const pol of [policy(), emptyPolicy('e', 'm', 'd')]) {
      const h = hold({ holdClass, state, scope: { kind: 'PROVIDER_FULL' }, placed: egp(1000) });
      const d = evaluateHoldAction(h, action, ctx({ amount: egp(1000), approvals, beneficiary, legalBasis: legal, claimRef: 'c', claimOutstanding: egp(1000), policy: pol, disputeWon: false }), OPT);
      if (action === 'LEGAL_DISPOSITION' && beneficiary?.kind === 'PLATFORM') { forfeitAttempts++; expect(d.allowed).toBe(false); expect(d.effect).toBeNull(); }
      if (!d.allowed) { expect(d.effect).toBeNull(); continue; }
      allowed++;
      expect(HOLD_EFFECT_DESTINATIONS).toContain(d.effect!.to); expect(d.effect!.from).toBe('PAYOUT_HOLD'); expect(JSON.stringify(d.effect)).not.toMatch(/KIORLY|MARKETPLACE|REVENUE|FEES|FORFEIT|PLATFORM/i);
      expect(d.effect!.amount.amountMinor).toBeGreaterThan(0); expect(d.effect!.amount.amountMinor).toBeLessThanOrEqual(1000);
      if (d.effect!.kind === 'LEGAL_DISPOSITION') {
        dispositions++;
        expect(state).toBe('ORDER_PENDING'); expect(beneficiary && beneficiary.kind !== 'PLATFORM').toBe(true); expect(d.effect!.caseRef).toBe('CASE-1'); expect(d.gate?.status).toBe('ACTIVE');
        expect(new Set(approvals.filter((a) => a.function === 'LEGAL').map((a) => a.approverId)).size).toBeGreaterThanOrEqual(2);
      }
    }
    expect(HOLD_EFFECT_DESTINATIONS).toEqual(['PAYABLE', 'PROVIDER_RECEIVABLE', 'LEGAL_DISPOSITION']);
    expect(allowed).toBeGreaterThan(50); expect(dispositions).toBeGreaterThan(0); expect(forfeitAttempts).toBeGreaterThan(100);
  });
  it('multi-currency isolation: another currency is never released, converted or disposed', () => {
    for (const a of HOLD_ACTIONS) expect(evaluateHoldAction(order(), a, ctx({ amount: aed(10), approvals: LEGAL2, legalBasis: legal, beneficiary: { kind: 'AUTHORITY', reference: 'x' }, claimRef: 'c', claimOutstanding: aed(10) }), OPT).allowed).toBe(false);
  });
});
