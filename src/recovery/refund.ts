import { divideRounded, percentOf, subtractMoney, addMoney, MoneyError, type Money } from '../money';
import { evaluateGate, isGateActive, type GateResult } from '../policy/gate';
import { validatedValue, type PolicyInput, type PolicyLookupOptions } from '../policy/lookup';
import type { FundsSource, LiabilityRule, PayParameterKey, PolicyCountry } from '../policy/params';
import { POLICY_COUNTRIES } from '../policy/params';

/** Where the original payout stands. Only NOT_PAID_OUT is outside this engine (the existing pre-payout refund path applies). */
export const PAYOUT_PHASES = ['NOT_PAID_OUT', 'PAYOUT_IN_FLIGHT', 'PAID_OUT'] as const;
export type PayoutPhase = (typeof PAYOUT_PHASES)[number];

export interface RefundAfterPayoutInput {
  paymentId: string;
  refundId: string;
  country: string;
  refundAmount: Money;
  paymentGross: Money;
  /** The commission Kiorly kept on the original payment. */
  commission: Money;
  /** The PSP fee charged on the original payment. */
  pspFee: Money;
  /** Adapter capability: does the PSP give the fee back on a refund? A fee that is not refundable is a cost that must be attributed, never absorbed silently. */
  pspFeeRefundable: boolean;
  /** The provider's share actually paid out for this payment. */
  providerSharePaid: Money;
  /** Refunds already made on this payment (any path). */
  alreadyRefunded: Money;
  /** Recovery already attributed to the provider for this payment: recovered plus outstanding, across refund, dispute and chargeback children. */
  activeRecovery: Money;
  payoutPhase: PayoutPhase;
  /** ISO timestamp of the payout. The eligibility window is measured from it. */
  payoutAt?: string;
  /** Explicit clock (the engine never reads one). */
  now: string;
  reason?: string;
  hasOpenDispute: boolean;
}

export interface EvaluateOptions extends PolicyLookupOptions {
  /** Engineering safety choice, not a legal value: a refund requested while a dispute is open on the same payment is refused (default) or allowed. */
  refundWhileDisputed?: 'REFUSE' | 'ALLOW';
}

export type RefundReasonCode =
  | 'CURRENCY_MISMATCH' | 'AMOUNT_NOT_POSITIVE' | 'EXCEEDS_REFUNDABLE' | 'NOT_PAID_OUT' | 'PAYOUT_IN_FLIGHT' | 'GATE_INACTIVE'
  | 'OUTSIDE_WINDOW' | 'PAYOUT_DATE_INVALID' | 'OPEN_DISPUTE' | 'LIABILITY_UNDECIDED' | 'RECOVERY_CAP_EXCEEDED';

export interface LiabilityBreakdown {
  /** What the customer receives. */
  customerRefund: Money;
  /** The commission portion Kiorly gives back (Kiorly's own cost), zero unless the commission rule reverses it. */
  commissionReversal: Money;
  /** The unrecoverable PSP fee portion (zero when the PSP refunds its fee). */
  pspFeeLoss: Money;
  providerBase: Money;
  platformBase: Money;
  /** Total debited to PROVIDER_RECEIVABLE: providerBase plus the fee when the provider bears it. */
  providerAttributed: Money;
  /** Total carried by the platform: platformBase, the commission reversal and the fee when the platform bears it. providerAttributed + platformAttributed = customerRefund + pspFeeLoss. */
  platformAttributed: Money;
}

export type LiabilityResult =
  | ({ kind: 'ATTRIBUTED' } & LiabilityBreakdown)
  | { kind: 'UNDECIDED'; reason: 'REVIEW_RULE' }
  | { kind: 'UNVALIDATED'; missing: PayParameterKey[] };

export type RefundOutcome = 'ELIGIBLE' | 'INELIGIBLE' | 'NEEDS_REVIEW' | 'INACTIVE_UNVALIDATED' | 'NOT_AFTER_PAYOUT' | 'DUPLICATE_RISK';
export interface RefundRecoveryDecision {
  outcome: RefundOutcome;
  reasons: RefundReasonCode[];
  gate?: GateResult;
  liability?: LiabilityBreakdown;
  /** After a payout the provider's money is gone: the refund is advanced from platform funds and a provider-attributed receivable is opened. */
  fundsSource?: FundsSource;
  /** What is still recoverable from the provider for this payment before this refund. */
  recoverableRemaining?: Money;
  /** The policy versions whose values this decision used (empty when no policy was consulted). Decisions are reproducible from these ids. */
  policyVersionIds: string[];
  /** When INACTIVE_UNVALIDATED: only provider recovery is blocked. Nothing else in Pay (customer refund path, release, reconciliation) is locked by this decision. */
  blocks?: 'PROVIDER_RECOVERY';
}

const MS_DAY = 86_400_000;
const sameCurrency = (...ms: Money[]): boolean => ms.every((x) => x.currency === ms[0]!.currency);
const zero = (currency: string): Money => ({ amountMinor: 0, currency });
const minMoney = (a: Money, b: Money): Money => (a.amountMinor <= b.amountMinor ? a : b);

/** x * num / den with HALF_EVEN rounding, in the currency of x (exact BigInt arithmetic). */
function proportion(x: Money, num: Money, den: Money): Money {
  if (den.amountMinor <= 0) throw new MoneyError('PAY_MONEY_BAD_INPUT', 'denominator must be positive');
  return { amountMinor: Number(divideRounded(BigInt(x.amountMinor) * BigInt(num.amountMinor), BigInt(den.amountMinor), 'HALF_EVEN')), currency: x.currency };
}

const isCountry = (c: string): c is PolicyCountry => (POLICY_COUNTRIES as readonly string[]).includes(c);

/**
 * Liability attribution (R076-2, R076-6). Pure; reads only validated parameters: `recovery.commissionOnRefund`, `recovery.liabilityRule`, `recovery.pspFeeBearer`.
 * A rule of mode REVIEW (or an absent rule) is UNDECIDED, never a guess. Nothing is attributed to the provider beyond the refund plus the fee it bears.
 */
export function attributeLiability(
  i: Pick<RefundAfterPayoutInput, 'refundAmount' | 'paymentGross' | 'commission' | 'pspFee' | 'pspFeeRefundable' | 'reason'>,
  policy: PolicyInput, country: string, opts: PolicyLookupOptions = {},
): LiabilityResult {
  if (!isCountry(country)) return { kind: 'UNVALIDATED', missing: ['recovery.commissionOnRefund', 'recovery.liabilityRule', 'recovery.pspFeeBearer'] };
  const commissionRule = validatedValue(policy, country, 'recovery.commissionOnRefund', opts);
  const liabilityRule = validatedValue(policy, country, 'recovery.liabilityRule', opts);
  const feeBearer = validatedValue(policy, country, 'recovery.pspFeeBearer', opts);
  const missing: PayParameterKey[] = [];
  if (commissionRule === undefined) missing.push('recovery.commissionOnRefund');
  if (liabilityRule === undefined) missing.push('recovery.liabilityRule');
  if (feeBearer === undefined) missing.push('recovery.pspFeeBearer');
  if (missing.length) return { kind: 'UNVALIDATED', missing };

  const R = i.refundAmount; const G = i.paymentGross;
  const cur = R.currency;
  const commissionReversal = commissionRule === 'REVERSE_PROPORTIONAL' ? minMoney(proportion(i.commission, R, G), i.commission) : zero(cur);
  const base = subtractMoney(R, commissionReversal);
  const rule: LiabilityRule = (i.reason !== undefined ? liabilityRule!.byReason?.[i.reason] : undefined) ?? liabilityRule!.default;
  if (rule.mode === 'REVIEW') return { kind: 'UNDECIDED', reason: 'REVIEW_RULE' };
  let providerBase: Money;
  if (rule.mode === 'PROVIDER') providerBase = base;
  else if (rule.mode === 'PLATFORM') providerBase = zero(cur);
  else providerBase = percentOf(base, rule.providerBps ?? 0, 'HALF_EVEN');
  const platformBase = subtractMoney(base, providerBase);
  const pspFeeLoss = i.pspFeeRefundable ? zero(cur) : minMoney(proportion(i.pspFee, R, G), i.pspFee);
  const providerAttributed = feeBearer === 'PROVIDER' ? addMoney(providerBase, pspFeeLoss) : providerBase;
  const platformAttributed = addMoney(addMoney(platformBase, commissionReversal), feeBearer === 'PLATFORM' ? pspFeeLoss : zero(cur));
  return { kind: 'ATTRIBUTED', customerRefund: R, commissionReversal, pspFeeLoss, providerBase, platformBase, providerAttributed, platformAttributed };
}

/**
 * Refund-after-payout evaluation (R076-1): a refund is EVALUATED, never auto-rejected for being late. Order is fixed:
 * input sanity, not-after-payout, refundable cap, legal gate, window, open-dispute duplicate risk, liability, recovery cap.
 * ELIGIBLE always means: advance the refund from platform funds and open a provider-attributed receivable (never touch the provider's balance here).
 * With any required parameter unvalidated the result is INACTIVE_UNVALIDATED (the caller records it and moves nothing).
 */
export function evaluateRefundAfterPayout(i: RefundAfterPayoutInput, policy: PolicyInput, opts: EvaluateOptions = {}): RefundRecoveryDecision {
  const o: EvaluateOptions = { ...opts, now: i.now };
  const done = (outcome: RefundOutcome, reasons: RefundReasonCode[], extra: Partial<RefundRecoveryDecision> = {}): RefundRecoveryDecision => ({ outcome, reasons, policyVersionIds: extra.gate && extra.gate.status !== 'NOT_OFFERED' ? extra.gate.policyVersionIds : [], ...(outcome === 'INACTIVE_UNVALIDATED' ? { blocks: 'PROVIDER_RECOVERY' as const } : {}), ...extra });
  if (!sameCurrency(i.refundAmount, i.paymentGross, i.commission, i.pspFee, i.providerSharePaid, i.alreadyRefunded, i.activeRecovery)) return done('INELIGIBLE', ['CURRENCY_MISMATCH']);
  if (!Number.isSafeInteger(i.refundAmount.amountMinor) || i.refundAmount.amountMinor <= 0) return done('INELIGIBLE', ['AMOUNT_NOT_POSITIVE']);
  if (i.payoutPhase === 'NOT_PAID_OUT') return done('NOT_AFTER_PAYOUT', ['NOT_PAID_OUT']);
  const refundable = subtractMoney(i.paymentGross, i.alreadyRefunded);
  if (i.refundAmount.amountMinor > refundable.amountMinor) return done('INELIGIBLE', ['EXCEEDS_REFUNDABLE']);
  const recoverableRemaining = subtractMoney(i.providerSharePaid, i.activeRecovery);

  const gate = evaluateGate('FUND_REFUND_AFTER_PAYOUT', policy, i.country, o);
  if (!isGateActive(gate)) return done('INACTIVE_UNVALIDATED', ['GATE_INACTIVE'], { gate, recoverableRemaining });

  const days = validatedValue(policy, gate.country, 'recovery.eligibilityWindow', o)!.days;
  const paidAt = i.payoutAt === undefined ? NaN : Date.parse(i.payoutAt); const nowMs = Date.parse(i.now);
  if (Number.isNaN(paidAt) || Number.isNaN(nowMs)) return done('NEEDS_REVIEW', ['PAYOUT_DATE_INVALID'], { gate, recoverableRemaining });
  if (nowMs - paidAt > days * MS_DAY) return done('INELIGIBLE', ['OUTSIDE_WINDOW'], { gate, recoverableRemaining });

  if (i.hasOpenDispute && (opts.refundWhileDisputed ?? 'REFUSE') === 'REFUSE') return done('DUPLICATE_RISK', ['OPEN_DISPUTE'], { gate, recoverableRemaining });

  const l = attributeLiability(i, policy, gate.country, o);
  if (l.kind === 'UNVALIDATED') return done('INACTIVE_UNVALIDATED', ['GATE_INACTIVE'], { gate, recoverableRemaining });
  if (l.kind === 'UNDECIDED') return done('NEEDS_REVIEW', ['LIABILITY_UNDECIDED'], { gate, recoverableRemaining });
  const { kind: _kind, ...liability } = l;
  const reasons: RefundReasonCode[] = i.payoutPhase === 'PAYOUT_IN_FLIGHT' ? ['PAYOUT_IN_FLIGHT'] : [];
  if (liability.providerAttributed.amountMinor > recoverableRemaining.amountMinor) return done('NEEDS_REVIEW', [...reasons, 'RECOVERY_CAP_EXCEEDED'], { gate, liability, recoverableRemaining, fundsSource: 'PLATFORM_ADVANCE' });
  return done('ELIGIBLE', reasons, { gate, liability, recoverableRemaining, fundsSource: 'PLATFORM_ADVANCE' });
}
