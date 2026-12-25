import { addMoney, subtractMoney, type Money } from '../money';
import type { RecoveryClaimKind } from './machine';

/** Whether a child still counts against the payment's recoverable cap. A WON dispute or chargeback RELEASES its child; a failed refund CANCELS it. */
export type RecoveryChildState = 'ACTIVE' | 'RELEASED' | 'CANCELLED';
export interface RecoveryChildView { sourceKind: RecoveryClaimKind; sourceRef: string; state: RecoveryChildState; recovered: Money; outstanding: Money }
export interface RecoveryRootView {
  paymentId: string;
  /** The provider share actually paid out for the payment: the ceiling of everything recoverable (invariant I6). */
  providerSharePaid: Money;
  children: readonly RecoveryChildView[];
  /** An OPEN dispute exists on the payment. */
  openDispute: boolean;
}
export interface RecoveryChildRequest { sourceKind: RecoveryClaimKind; sourceRef: string; amount: Money }

export type AdmitVerdict = 'ADMIT' | 'ADMIT_CAPPED' | 'DUPLICATE_SOURCE' | 'CAP_EXHAUSTED' | 'DUPLICATE_RISK' | 'REJECTED';
export interface AdmitDecision { verdict: AdmitVerdict; /** The amount that may be attached as a child (zero unless ADMIT or ADMIT_CAPPED). */ allowed: Money; remainingBefore: Money; reason?: string }

/** Recovered plus outstanding of every ACTIVE child. */
export function activeRecoveryTotal(root: RecoveryRootView): Money {
  const cur = root.providerSharePaid.currency;
  return root.children.filter((c) => c.state === 'ACTIVE').reduce((acc, c) => addMoney(addMoney(acc, c.recovered), c.outstanding), { amountMinor: 0, currency: cur });
}

/**
 * No duplicate recovery (R076-7, design 4.5). One recovery root per payment; refund, dispute and chargeback attach as children.
 *  - the same (sourceKind, sourceRef) never attaches twice (a replay is DUPLICATE_SOURCE and recovers nothing);
 *  - everything ACTIVE on the root never exceeds the provider share paid out: a child is capped to the remainder (ADMIT_CAPPED), and a full root admits nothing (CAP_EXHAUSTED);
 *  - a refund while a dispute is OPEN on the same payment is DUPLICATE_RISK (unless the caller explicitly allows it);
 *  - a different currency is REJECTED (no cross-currency attach).
 */
export function admitRecoveryChild(root: RecoveryRootView, req: RecoveryChildRequest, opts: { refundWhileDisputed?: 'REFUSE' | 'ALLOW' } = {}): AdmitDecision {
  const cur = root.providerSharePaid.currency;
  const none: Money = { amountMinor: 0, currency: cur };
  const mismatch = req.amount.currency !== cur || root.children.some((c) => c.recovered.currency !== cur || c.outstanding.currency !== cur);
  if (mismatch) return { verdict: 'REJECTED', allowed: none, remainingBefore: none, reason: 'CURRENCY_MISMATCH' };
  if (!Number.isSafeInteger(req.amount.amountMinor) || req.amount.amountMinor <= 0) return { verdict: 'REJECTED', allowed: none, remainingBefore: none, reason: 'AMOUNT_NOT_POSITIVE' };
  const remainingRaw = subtractMoney(root.providerSharePaid, activeRecoveryTotal(root));
  const remaining: Money = remainingRaw.amountMinor > 0 ? remainingRaw : none;
  if (root.children.some((c) => c.sourceKind === req.sourceKind && c.sourceRef === req.sourceRef)) return { verdict: 'DUPLICATE_SOURCE', allowed: none, remainingBefore: remaining };
  if (req.sourceKind === 'REFUND' && root.openDispute && (opts.refundWhileDisputed ?? 'REFUSE') === 'REFUSE') return { verdict: 'DUPLICATE_RISK', allowed: none, remainingBefore: remaining, reason: 'OPEN_DISPUTE' };
  if (remaining.amountMinor === 0) return { verdict: 'CAP_EXHAUSTED', allowed: none, remainingBefore: remaining };
  if (req.amount.amountMinor > remaining.amountMinor) return { verdict: 'ADMIT_CAPPED', allowed: remaining, remainingBefore: remaining };
  return { verdict: 'ADMIT', allowed: req.amount, remainingBefore: remaining };
}

/** A chargeback or dispute WON releases its child (nothing to recover); LOST keeps it ACTIVE (a smaller child when a refund already recovered part, because the cap is shared). */
export const childStateAfterDisputeOutcome = (outcome: 'WON' | 'LOST'): RecoveryChildState => (outcome === 'WON' ? 'RELEASED' : 'ACTIVE');
