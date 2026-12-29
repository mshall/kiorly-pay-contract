import { describe, expect, it } from 'vitest';
import {
  activeRecoveryTotal, admitRecoveryChild, APPROVER_FUNCTIONS, childStateAfterDisputeOutcome, emptyPolicy, evaluateApproval, requiredApproverCount, type Approval, type RecoveryChildView, type RecoveryRootView,
} from '@kiorly/pay-contract/recovery';
import { aed, egp, policy, sar } from './_recovery-helpers';

const child = (o: Partial<RecoveryChildView> & { sourceRef: string }): RecoveryChildView => ({ sourceKind: 'REFUND', state: 'ACTIVE', recovered: egp(0), outstanding: egp(1000), ...o });
const root = (o: Partial<RecoveryRootView> = {}): RecoveryRootView => ({ paymentId: 'pay1', providerSharePaid: egp(9000), children: [], openDispute: false, ...o });

describe('one recovery root per payment, no duplicate recovery (R076-7, A-15)', () => {
  it('admits a first child in full', () => {
    expect(admitRecoveryChild(root(), { sourceKind: 'REFUND', sourceRef: 'rf1', amount: egp(4000) })).toEqual({ verdict: 'ADMIT', allowed: egp(4000), remainingBefore: egp(9000) });
  });
  it('the same (kind, ref) never attaches twice, in any state: a replay recovers nothing', () => {
    for (const state of ['ACTIVE', 'RELEASED', 'CANCELLED'] as const) {
      const d = admitRecoveryChild(root({ children: [child({ sourceRef: 'rf1', state })] }), { sourceKind: 'REFUND', sourceRef: 'rf1', amount: egp(100) });
      expect(d).toMatchObject({ verdict: 'DUPLICATE_SOURCE', allowed: egp(0) });
    }
    expect(admitRecoveryChild(root({ children: [child({ sourceRef: 'x1' })] }), { sourceKind: 'CHARGEBACK', sourceRef: 'x1', amount: egp(100) }).verdict).toBe('ADMIT'); // same ref, other kind
    expect(admitRecoveryChild(root({ children: [child({ sourceRef: 'x1' })] }), { sourceKind: 'REFUND', sourceRef: 'x2', amount: egp(100) }).verdict).toBe('ADMIT'); // other ref, same kind
  });
  it('recovered plus outstanding of ACTIVE children caps everything (I6): the child is capped, an exhausted root admits nothing', () => {
    const r = root({ children: [child({ sourceRef: 'rf1', recovered: egp(2000), outstanding: egp(5000) })] });
    expect(activeRecoveryTotal(r)).toEqual(egp(7000));
    expect(admitRecoveryChild(r, { sourceKind: 'CHARGEBACK', sourceRef: 'cb1', amount: egp(5000) })).toEqual({ verdict: 'ADMIT_CAPPED', allowed: egp(2000), remainingBefore: egp(2000) });
    expect(admitRecoveryChild(r, { sourceKind: 'CHARGEBACK', sourceRef: 'cb1', amount: egp(2000) }).verdict).toBe('ADMIT');
    expect(admitRecoveryChild(r, { sourceKind: 'CHARGEBACK', sourceRef: 'cb1', amount: egp(2001) }).verdict).toBe('ADMIT_CAPPED');
    const full = root({ children: [child({ sourceRef: 'rf1', recovered: egp(4000), outstanding: egp(5000) })] });
    expect(admitRecoveryChild(full, { sourceKind: 'CHARGEBACK', sourceRef: 'cb1', amount: egp(1) })).toEqual({ verdict: 'CAP_EXHAUSTED', allowed: egp(0), remainingBefore: egp(0) });
    const over = root({ children: [child({ sourceRef: 'rf1', recovered: egp(9000), outstanding: egp(5000) })] });
    expect(admitRecoveryChild(over, { sourceKind: 'CHARGEBACK', sourceRef: 'cb1', amount: egp(1) })).toMatchObject({ verdict: 'CAP_EXHAUSTED', remainingBefore: egp(0) });
  });
  it('RELEASED and CANCELLED children free their share of the cap', () => {
    const r = root({ children: [child({ sourceRef: 'cb0', sourceKind: 'CHARGEBACK', state: 'RELEASED', outstanding: egp(9000) }), child({ sourceRef: 'rf0', state: 'CANCELLED', outstanding: egp(9000) })] });
    expect(activeRecoveryTotal(r)).toEqual(egp(0));
    expect(admitRecoveryChild(r, { sourceKind: 'REFUND', sourceRef: 'rf9', amount: egp(9000) })).toMatchObject({ verdict: 'ADMIT', allowed: egp(9000) });
  });
  it('a refund while a dispute is open is DUPLICATE_RISK; other kinds are not; ALLOW overrides', () => {
    const r = root({ openDispute: true });
    expect(admitRecoveryChild(r, { sourceKind: 'REFUND', sourceRef: 'rf1', amount: egp(100) })).toMatchObject({ verdict: 'DUPLICATE_RISK', reason: 'OPEN_DISPUTE', allowed: egp(0) });
    expect(admitRecoveryChild(r, { sourceKind: 'REFUND', sourceRef: 'rf1', amount: egp(100) }, { refundWhileDisputed: 'REFUSE' }).verdict).toBe('DUPLICATE_RISK');
    expect(admitRecoveryChild(r, { sourceKind: 'REFUND', sourceRef: 'rf1', amount: egp(100) }, { refundWhileDisputed: 'ALLOW' }).verdict).toBe('ADMIT');
    expect(admitRecoveryChild(r, { sourceKind: 'CHARGEBACK', sourceRef: 'cb1', amount: egp(100) }).verdict).toBe('ADMIT');
    expect(admitRecoveryChild(r, { sourceKind: 'DISPUTE', sourceRef: 'd1', amount: egp(100) }).verdict).toBe('ADMIT');
  });
  it('rejects non-positive and non-integer amounts and any other currency (no cross-currency attach)', () => {
    for (const amount of [egp(0), egp(-1), egp(1.5)]) expect(admitRecoveryChild(root(), { sourceKind: 'REFUND', sourceRef: 'r', amount })).toMatchObject({ verdict: 'REJECTED', reason: 'AMOUNT_NOT_POSITIVE' });
    expect(admitRecoveryChild(root(), { sourceKind: 'REFUND', sourceRef: 'r', amount: sar(100) })).toMatchObject({ verdict: 'REJECTED', reason: 'CURRENCY_MISMATCH' });
    expect(admitRecoveryChild(root({ children: [child({ sourceRef: 'a', outstanding: aed(5) })] }), { sourceKind: 'REFUND', sourceRef: 'r', amount: egp(100) }).reason).toBe('CURRENCY_MISMATCH');
    expect(admitRecoveryChild(root({ children: [child({ sourceRef: 'a', recovered: aed(5) })] }), { sourceKind: 'REFUND', sourceRef: 'r', amount: egp(100) }).reason).toBe('CURRENCY_MISMATCH');
  });
  it('dispute outcomes: WON releases the child, LOST keeps it active (a smaller child when a refund already recovered part)', () => {
    expect(childStateAfterDisputeOutcome('WON')).toBe('RELEASED'); expect(childStateAfterDisputeOutcome('LOST')).toBe('ACTIVE');
    const afterRefund = root({ children: [child({ sourceRef: 'rf1', recovered: egp(4000), outstanding: egp(0) })] });
    expect(admitRecoveryChild(afterRefund, { sourceKind: 'CHARGEBACK', sourceRef: 'cb1', amount: egp(9000) })).toMatchObject({ verdict: 'ADMIT_CAPPED', allowed: egp(5000) });
  });
  it('property: any sequence of admits keeps recovered+outstanding of ACTIVE children within the share, and replays add nothing', () => {
    let r = root(); const kinds = ['REFUND', 'DISPUTE', 'CHARGEBACK'] as const;
    for (let i = 0; i < 40; i++) {
      const req = { sourceKind: kinds[i % 3]!, sourceRef: `s${i % 7}`, amount: egp(((i * 733) % 3000) + 1) };
      const before = activeRecoveryTotal(r).amountMinor;
      const d = admitRecoveryChild(r, req);
      if (d.verdict === 'ADMIT' || d.verdict === 'ADMIT_CAPPED') r = { ...r, children: [...r.children, child({ sourceKind: req.sourceKind, sourceRef: req.sourceRef, outstanding: d.allowed })] };
      else expect(d.allowed.amountMinor).toBe(0);
      expect(activeRecoveryTotal(r).amountMinor).toBeLessThanOrEqual(9000); expect(activeRecoveryTotal(r).amountMinor).toBeGreaterThanOrEqual(before);
    }
    const again = admitRecoveryChild(r, { sourceKind: 'REFUND', sourceRef: 's0', amount: egp(5) });
    expect(['DUPLICATE_SOURCE', 'CAP_EXHAUSTED']).toContain(again.verdict);
  });
});

const ap = (approverId: string, fn: Approval['function'] = 'CHECKER', mfaFresh = true): Approval => ({ approverId, function: fn, mfaFresh });
describe('maker-checker (R082-4, A-18)', () => {
  it('two persons: the maker plus one distinct checker with fresh MFA', () => {
    expect(evaluateApproval({ makerId: 'm', amount: egp(100), approvals: [ap('c')] })).toEqual({ ok: true, violations: [], requiredApprovers: 1, missingFunctions: [] });
  });
  it('the maker is never an approver; approvers are distinct; at least the required number of others', () => {
    expect(evaluateApproval({ makerId: 'm', amount: egp(100), approvals: [ap('m')] }).violations).toEqual(['MAKER_IS_APPROVER', 'NOT_ENOUGH_APPROVERS']);
    expect(evaluateApproval({ makerId: 'm', amount: egp(100), approvals: [ap('c'), ap('c')] }).violations).toEqual(['DUPLICATE_APPROVER']);
    expect(evaluateApproval({ makerId: 'm', amount: egp(100), approvals: [] }).violations).toEqual(['NOT_ENOUGH_APPROVERS']);
    expect(evaluateApproval({ makerId: 'm', amount: egp(100), approvals: [ap('c')], minApprovers: 2 }).violations).toEqual(['NOT_ENOUGH_APPROVERS']);
    expect(evaluateApproval({ makerId: 'm', amount: egp(100), approvals: [ap('c'), ap('d')], minApprovers: 2 }).ok).toBe(true);
    expect(evaluateApproval({ makerId: 'm', amount: egp(100), approvals: [ap('c'), ap('m')], minApprovers: 2 }).ok).toBe(false);
    expect(evaluateApproval({ makerId: 'm', amount: egp(100), approvals: [ap('c')], minApprovers: 0 }).requiredApprovers).toBe(1);
  });
  it('an empty maker is refused; an empty approver id does not count as a person', () => {
    expect(evaluateApproval({ makerId: '', amount: egp(1), approvals: [ap('c')] }).violations).toEqual(['EMPTY_MAKER']);
    expect(evaluateApproval({ makerId: 'm', amount: egp(1), approvals: [ap('')] }).violations).toEqual(['NOT_ENOUGH_APPROVERS']);
  });
  it('fresh MFA is required for every approver unless turned off', () => {
    expect(evaluateApproval({ makerId: 'm', amount: egp(1), approvals: [ap('c', 'CHECKER', false)] }).violations).toEqual(['MFA_NOT_FRESH']);
    expect(evaluateApproval({ makerId: 'm', amount: egp(1), approvals: [ap('c'), ap('d', 'FINANCE', false)] }).violations).toEqual(['MFA_NOT_FRESH']);
    expect(evaluateApproval({ makerId: 'm', amount: egp(1), approvals: [ap('c', 'CHECKER', false)], requireFreshMfa: false }).ok).toBe(true);
    expect(evaluateApproval({ makerId: 'm', amount: egp(1), approvals: [ap('c', 'CHECKER', false)], requireFreshMfa: true }).ok).toBe(false);
  });
  it('every required function must be covered by someone other than the maker', () => {
    expect(evaluateApproval({ makerId: 'm', amount: egp(1), approvals: [ap('c', 'CHECKER')], requiredFunctions: ['FINANCE', 'CHECKER'] })).toMatchObject({ ok: false, violations: ['MISSING_FUNCTION'], missingFunctions: ['FINANCE'] });
    expect(evaluateApproval({ makerId: 'm', amount: egp(1), approvals: [ap('c', 'CHECKER'), ap('f', 'FINANCE')], requiredFunctions: ['FINANCE', 'CHECKER'] }).ok).toBe(true);
    expect(evaluateApproval({ makerId: 'm', amount: egp(1), approvals: [ap('m', 'FINANCE'), ap('c', 'CHECKER')], requiredFunctions: ['FINANCE'] }).violations).toEqual(['MAKER_IS_APPROVER', 'MISSING_FUNCTION']);
    expect(APPROVER_FUNCTIONS).toEqual(['FINANCE', 'RISK', 'COMPLIANCE', 'LEGAL', 'OPS', 'CHECKER']);
  });
  it('violations are sorted and unique', () => {
    const d = evaluateApproval({ makerId: 'm', amount: egp(1), approvals: [ap('m', 'CHECKER', false), ap('m', 'CHECKER', false)], requiredFunctions: ['LEGAL'] });
    expect(d.violations).toEqual([...new Set(d.violations)].sort()); expect(d.violations).toEqual(['DUPLICATE_APPROVER', 'MAKER_IS_APPROVER', 'MFA_NOT_FRESH', 'MISSING_FUNCTION', 'NOT_ENOUGH_APPROVERS']);
  });
  it('approval tiers can only RAISE the number of approvers; other currencies are ignored; applied even while unvalidated', () => {
    const tiers = { tiers: [{ currency: 'EGP', atOrAboveMinor: 100000, requiredApprovers: 2 }, { currency: 'EGP', atOrAboveMinor: 1000000, requiredApprovers: 3 }, { currency: 'SAR', atOrAboveMinor: 1, requiredApprovers: 9 }] };
    const p = policy({ values: { 'approval.thresholds': tiers } });
    expect(requiredApproverCount(p, 'EG', egp(99999))).toBe(1);
    expect(requiredApproverCount(p, 'EG', egp(100000))).toBe(2);
    expect(requiredApproverCount(p, 'EG', egp(1000000))).toBe(3);
    expect(requiredApproverCount(p, 'EG', egp(-1000000))).toBe(3);
    expect(requiredApproverCount(p, 'EG', aed(10000000))).toBe(1);
    expect(requiredApproverCount(p, 'EG', egp(100000), 4)).toBe(4);
    expect(requiredApproverCount(p, 'EG', egp(1), 0)).toBe(1);
    expect(requiredApproverCount(policy({ unvalidated: ['approval.thresholds'] }), 'EG', egp(10 ** 9))).toBe(1);
    expect(requiredApproverCount(emptyPolicy('p', 'm', 'd'), 'EG', egp(10 ** 9))).toBe(1);
    expect(requiredApproverCount(undefined, 'EG', egp(10 ** 9))).toBe(1);
    expect(requiredApproverCount(p, undefined, egp(10 ** 9))).toBe(1);
    const unvalidated = { ...p, overlays: { ...p.overlays, EG: { ...p.overlays.EG, 'approval.thresholds': { key: 'approval.thresholds' as const, value: tiers, status: 'UNVALIDATED' as const, countryRef: 'EG' as const } } } };
    expect(requiredApproverCount(unvalidated, 'EG', egp(100000))).toBe(2); // tightening applies even unvalidated
  });
});
