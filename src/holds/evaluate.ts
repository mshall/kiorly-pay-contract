import { addMoney, subtractMoney, type Money } from '../money';
import { evaluateApproval, requiredApproverCount, type Approval, type ApprovalDecision } from '../policy/approval';
import { evaluateGate, isGateActive, type GateResult } from '../policy/gate';
import { POLICY_COUNTRIES, type HoldClass, type PolicyCountry } from '../policy/params';
import { validatedValue, type PolicyInput, type PolicyLookupOptions } from '../policy/lookup';
import { canTransition } from '../domain';
import { HOLD_BLOCKING_STATES, HOLD_CLASS_RULES, HOLD_MACHINE, type HoldPlacer, type HoldScope, type HoldState } from './machine';

const MS_DAY = 86_400_000;
const zero = (currency: string): Money => ({ amountMinor: 0, currency });
const minM = (a: Money, b: Money): Money => (a.amountMinor <= b.amountMinor ? a : b);
const isCountry = (c: string): c is PolicyCountry => (POLICY_COUNTRIES as readonly string[]).includes(c);
type Opt = PolicyLookupOptions;

/** A hold as the evaluators see it. `placed` is the amount held at placement; remainders derive from it. */
export interface HoldView {
  holdId: string;
  providerId: string;
  holdClass: HoldClass;
  scope: HoldScope;
  state: HoldState;
  placed: Money;
  released: Money;
  converted: Money;
  disposed: Money;
  reason: string;
  /** Mandatory review date, chosen by a human (the engine supplies no default). */
  reviewDueAt: string;
  /** True when the remainder already sits in PAYOUT_HOLD on the ledger (so it is not part of payable any more). */
  ledgerMoved: boolean;
}

/** Money still held: placed minus released, converted and disposed. Never negative. */
export function holdRemainder(h: HoldView): Money {
  const r = subtractMoney(subtractMoney(subtractMoney(h.placed, h.released), h.converted), h.disposed);
  return r.amountMinor > 0 ? r : zero(h.placed.currency);
}

// ---------------------------------------------------------------------------------------------------------------------
// Placement
// ---------------------------------------------------------------------------------------------------------------------
export interface HoldProposal {
  holdId: string;
  providerId: string;
  holdClass: HoldClass;
  scope: HoldScope;
  reason: string;
  /** Chosen by a human. */
  reviewDueAt: string;
  makerId: string;
  placer: HoldPlacer;
  /** Placed by an automated rule (needs the validated policy; see AUTO_PLACE_HOLD). */
  automated: boolean;
  now: string;
}
export type HoldProposalError =
  | 'REASON_REQUIRED' | 'REVIEW_DATE_REQUIRED' | 'REVIEW_DATE_NOT_FUTURE' | 'REVIEW_DATE_BEYOND_MAX' | 'PLACER_NOT_ALLOWED' | 'SCOPE_NOT_ALLOWED_FOR_CLASS'
  | 'SCOPE_INVALID' | 'AUTO_NOT_ALLOWED_FOR_CLASS' | 'AUTO_GATE_INACTIVE' | 'AUTO_CLASS_NOT_VALIDATED' | 'SYSTEM_PLACER_REQUIRED_FOR_AUTO' | 'MAKER_REQUIRED';
export interface HoldProposalDecision {
  valid: boolean;
  errors: HoldProposalError[];
  /** Who must activate: a checker (never the maker), or the automated rule. */
  activation: 'CHECKER' | 'AUTOMATED_RULE';
  gate?: GateResult;
}

function scopeValid(s: HoldScope): boolean {
  switch (s.kind) {
    case 'PROVIDER_FULL': return true;
    case 'PROVIDER_PARTIAL': return Number.isSafeInteger(s.amount.amountMinor) && s.amount.amountMinor > 0;
    case 'DISPUTED_AMOUNT': return !!s.disputeId && Number.isSafeInteger(s.amount.amountMinor) && s.amount.amountMinor > 0;
    case 'TRANSACTION': return s.paymentIds.length > 0 && s.paymentIds.every((p) => !!p) && new Set(s.paymentIds).size === s.paymentIds.length;
    default: return false;
  }
}

/**
 * Validate a hold proposal. Protective placement by a human is ALWAYS available (placing is reversible and keeps the money owed to the provider), but it needs a reason,
 * a human-set review date in the future (and within `hold.reviewIntervalMax` once that is validated), a placer the class allows and a scope the class allows.
 * Automated placement additionally needs the AUTO_PLACE_HOLD gate and the class listed in the validated `hold.autoPlaceClasses`.
 */
export function evaluateHoldProposal(p: HoldProposal, policy: PolicyInput, country: string, opts: Opt = {}): HoldProposalDecision {
  const errors: HoldProposalError[] = [];
  opts = { ...opts, now: p.now };
  const rule = HOLD_CLASS_RULES[p.holdClass];
  if (!p.makerId) errors.push('MAKER_REQUIRED');
  if (!p.reason || !p.reason.trim()) errors.push('REASON_REQUIRED');
  const due = Date.parse(p.reviewDueAt); const now = Date.parse(p.now);
  if (!p.reviewDueAt || Number.isNaN(due)) errors.push('REVIEW_DATE_REQUIRED');
  else if (Number.isNaN(now) || due <= now) errors.push('REVIEW_DATE_NOT_FUTURE');
  else if (isCountry(country)) {
    const max = validatedValue(policy, country, 'hold.reviewIntervalMax', opts);
    if (max && due - now > max.days * MS_DAY) errors.push('REVIEW_DATE_BEYOND_MAX');
  }
  if (!rule || !rule.placers.includes(p.placer)) errors.push('PLACER_NOT_ALLOWED');
  if (rule && !rule.allowedScopes.includes(p.scope.kind)) errors.push('SCOPE_NOT_ALLOWED_FOR_CLASS');
  if (!scopeValid(p.scope)) errors.push('SCOPE_INVALID');
  let gate: GateResult | undefined;
  if (p.automated) {
    if (p.placer !== 'SYSTEM') errors.push('SYSTEM_PLACER_REQUIRED_FOR_AUTO');
    if (rule && !rule.canAutoPlace) errors.push('AUTO_NOT_ALLOWED_FOR_CLASS');
    gate = evaluateGate('AUTO_PLACE_HOLD', policy, country, opts);
    if (!isGateActive(gate)) errors.push('AUTO_GATE_INACTIVE');
    else if (!validatedValue(policy, gate.country, 'hold.autoPlaceClasses', opts)!.includes(p.holdClass)) errors.push('AUTO_CLASS_NOT_VALIDATED');
  }
  return { valid: errors.length === 0, errors, activation: p.automated ? 'AUTOMATED_RULE' : 'CHECKER', ...(gate ? { gate } : {}) };
}

// ---------------------------------------------------------------------------------------------------------------------
// Clock, payout exclusion, releasable amount, provider view
// ---------------------------------------------------------------------------------------------------------------------
export interface ClockDecision { overdue: boolean; /** A scheduler may move ACTIVE to REVIEW_DUE by itself (needs the AUTO_EXPIRE_HOLD gate); otherwise the overdue state is only reported. */ autoTransition: boolean; target: 'REVIEW_DUE' | null; gate: GateResult }
/** Review clock: an overdue hold forces a REVIEW, never a release and never a forfeiture. The overdue flag is always reported; the automatic state change needs the validated policy. */
export function evaluateHoldClock(h: HoldView, now: string, policy: PolicyInput, country: string, opts: Opt = {}): ClockDecision {
  opts = { ...opts, now };
  const gate = evaluateGate('AUTO_EXPIRE_HOLD', policy, country, opts);
  const due = Date.parse(h.reviewDueAt); const t = Date.parse(now);
  const live = canTransition(HOLD_MACHINE, h.state, 'REVIEW_DUE');
  const overdue = (live || h.state === 'REVIEW_DUE') && !Number.isNaN(due) && !Number.isNaN(t) && t >= due;
  const canMove = overdue && live;
  return { overdue, autoTransition: canMove && isGateActive(gate), target: canMove && isGateActive(gate) ? 'REVIEW_DUE' : null, gate };
}

export interface PayoutExclusion {
  /** The part of `payable` the payout run must leave out. */
  excluded: Money;
  /** What may be paid: payable minus excluded, never negative. */
  payable: Money;
  /** The holds that contributed. */
  blockedBy: string[];
}
/**
 * How much of a provider's payable a payout run must exclude because of holds (R082-2). Holds that block: ACTIVE, REVIEW_DUE, APPEALED, PARTIALLY_RELEASED, ORDER_PENDING.
 * A PROVIDER_FULL hold excludes everything. Partial, transaction and disputed-amount holds exclude their remainder (a transaction hold: the payments it names, counted once
 * even when two holds name the same payment), except when their money already sits in PAYOUT_HOLD on the ledger (`ledgerMoved`): that money is not in payable any more.
 * The excluded amount never exceeds the payable. Holds of another currency or provider are ignored (isolation).
 */
export function computePayoutExclusion(holds: readonly HoldView[], payable: Money, providerId: string, paymentAmounts: Readonly<Record<string, Money>> = {}): PayoutExclusion {
  const cur = payable.currency; const avail = payable.amountMinor > 0 ? payable : zero(cur);
  const relevant = holds.filter((h) => h.providerId === providerId && h.placed.currency === cur && HOLD_BLOCKING_STATES.includes(h.state));
  const blockedBy: string[] = [];
  if (relevant.some((h) => h.scope.kind === 'PROVIDER_FULL')) {
    for (const h of relevant) if (h.scope.kind === 'PROVIDER_FULL') blockedBy.push(h.holdId);
    return { excluded: avail, payable: zero(cur), blockedBy };
  }
  let excluded = zero(cur); const counted = new Set<string>();
  for (const h of relevant) {
    if (h.ledgerMoved) continue;
    let add = zero(cur);
    if (h.scope.kind === 'TRANSACTION') {
      for (const id of h.scope.paymentIds) { const a = paymentAmounts[id]; if (!counted.has(id) && a && a.currency === cur && a.amountMinor > 0) { counted.add(id); add = addMoney(add, a); } }
    } else add = holdRemainder(h);
    if (add.amountMinor > 0) { excluded = addMoney(excluded, add); blockedBy.push(h.holdId); }
  }
  const ex = minM(excluded, avail);
  return { excluded: ex, payable: subtractMoney(avail, ex), blockedBy };
}

/** Undisputed money that may be released early: the remainder minus the amount still disputed (for a DISPUTED_AMOUNT hold the disputed amount is its own scope amount unless given). Never negative. */
export function computeReleasable(h: HoldView, disputedAmount?: Money): Money {
  const rem = holdRemainder(h);
  const disputed = disputedAmount ?? (h.scope.kind === 'DISPUTED_AMOUNT' ? h.scope.amount : zero(rem.currency));
  if (disputed.currency !== rem.currency) return zero(rem.currency);
  const r = subtractMoney(rem, disputed);
  return r.amountMinor > 0 ? r : zero(rem.currency);
}

export interface ProviderHoldView { status: 'UNDER_REVIEW' | 'ON_HOLD'; disclosed: boolean; holdClass?: HoldClass; templateRef?: string }
/**
 * What the provider may see. Neutral "under review" (no class, no reason) unless the notification wording for the class is VALIDATED and marked disclose (tipping-off is a
 * legal question). Never reveals more than the validated template allows.
 */
export function holdProviderView(h: Pick<HoldView, 'holdClass'>, policy: PolicyInput, country: string, opts: Opt = {}): ProviderHoldView {
  const gate = evaluateGate('NOTIFY_HOLD_REASON', policy, country, opts);
  if (!isGateActive(gate)) return { status: 'UNDER_REVIEW', disclosed: false };
  const n = validatedValue(policy, gate.country, 'hold.notificationByClass', opts)![h.holdClass];
  return n && n.disclose ? { status: 'ON_HOLD', disclosed: true, holdClass: h.holdClass, templateRef: n.templateRef } : { status: 'UNDER_REVIEW', disclosed: false };
}

// ---------------------------------------------------------------------------------------------------------------------
// Actions: release, convert, legal disposition
// ---------------------------------------------------------------------------------------------------------------------
export const HOLD_ACTIONS = ['RELEASE_PARTIAL', 'RELEASE_FULL', 'CONVERT_TO_RECOVERY', 'LEGAL_DISPOSITION'] as const;
export type HoldAction = (typeof HOLD_ACTIONS)[number];

/** Destinations a hold effect can have. There is no Kiorly revenue account, no forfeit account: this list is the whole vocabulary (and a test enumerates every output against it). */
export const HOLD_EFFECT_DESTINATIONS = ['PAYABLE', 'PROVIDER_RECEIVABLE', 'LEGAL_DISPOSITION'] as const;
export type HoldEffectDestination = (typeof HOLD_EFFECT_DESTINATIONS)[number];
export interface HoldEffectLine { kind: 'RELEASE' | 'CONVERT_TO_RECOVERY' | 'LEGAL_DISPOSITION'; from: 'PAYOUT_HOLD'; to: HoldEffectDestination; amount: Money; caseRef?: string }

export interface LegalBasis { reference: string; fields?: Readonly<Record<string, string>> }
/** Who receives funds under a recorded order. The platform is not a legal beneficiary: an attempt to name it is a forfeiture and is refused. */
export interface DispositionBeneficiary { kind: 'AUTHORITY' | 'NAMED_PARTY' | 'PLATFORM'; reference: string }

export interface HoldActionContext {
  makerId: string;
  approvals: readonly Approval[];
  /** The amount to release, convert or dispose. Required for every action but RELEASE_FULL (then it must equal the remainder when given). */
  amount?: Money;
  /** Amount still in dispute that must stay held (partial release of the undisputed rest). */
  disputedAmount?: Money;
  /** A dispute of this hold's FINANCIAL_DISPUTE class was WON for the disputed amount. */
  disputeWon?: boolean;
  /** CONVERT_TO_RECOVERY: the approved, attributed claim and what it still owes. */
  claimRef?: string;
  claimOutstanding?: Money;
  /** LEGAL_DISPOSITION */
  legalBasis?: LegalBasis;
  beneficiary?: DispositionBeneficiary;
  policy: PolicyInput;
  country: string;
  requireFreshMfa?: boolean;
  /** The decision instant (ISO) for the policy lookups. Without it a gated value cannot be shown to be in effect. */
  now?: string;
}
export type HoldActionReason =
  | 'STATE_NOT_ALLOWED' | 'AMOUNT_INVALID' | 'CURRENCY_MISMATCH' | 'EXCEEDS_REMAINDER' | 'FULL_RELEASE_MUST_EQUAL_REMAINDER' | 'PARTIAL_NOT_ALLOWED_FOR_CLASS' | 'PARTIAL_RULE_NOT_ALLOWED'
  | 'EXCEEDS_RELEASABLE' | 'DISPUTED_AMOUNT_RETAINED' | 'GATE_INACTIVE' | 'APPROVAL_INSUFFICIENT' | 'CLAIM_REQUIRED' | 'EXCEEDS_CLAIM_OUTSTANDING' | 'LEGAL_BASIS_REQUIRED'
  | 'ORDER_FIELDS_MISSING' | 'BENEFICIARY_REQUIRED' | 'FORFEITURE_REFUSED' | 'ORDER_PENDING_REQUIRED' | 'RELEASE_AUTHORITY_INSUFFICIENT';
export interface HoldActionDecision { allowed: boolean; reasons: HoldActionReason[]; effect: HoldEffectLine | null; approval?: ApprovalDecision; gate?: GateResult; targetState?: HoldState; autoApproved?: boolean }

const TARGET: Record<HoldAction, HoldState[]> = { RELEASE_PARTIAL: ['PARTIALLY_RELEASED'], RELEASE_FULL: ['RELEASED'], CONVERT_TO_RECOVERY: ['CONVERTED'], LEGAL_DISPOSITION: ['PARTIALLY_RELEASED', 'CLOSED'] };

/**
 * Decide whether a hold action is allowed and, if so, the single ledger effect line it produces. Fail closed: any unmet condition yields allowed=false and effect=null.
 * Invariants: every effect goes PAYOUT_HOLD -> PAYABLE | PROVIDER_RECEIVABLE | LEGAL_DISPOSITION (never a Kiorly account); a disposition needs ORDER_PENDING, an active HONOUR_ORDER gate,
 * a legal reference, every validated required order field, a beneficiary that is not the platform, and two distinct approvers of function LEGAL (a recorded order is never a forfeiture
 * to Kiorly); amounts are positive, in the hold's currency and never above the remainder.
 */
export function evaluateHoldAction(h: HoldView, action: HoldAction, ctx: HoldActionContext, opts: Opt = {}): HoldActionDecision {
  opts = { ...opts, now: ctx.now ?? opts.now };
  const reasons = new Set<HoldActionReason>();
  const fail = (extra: Partial<HoldActionDecision> = {}): HoldActionDecision => ({ allowed: false, reasons: [...reasons], effect: null, ...extra });
  const rule = HOLD_CLASS_RULES[h.holdClass];
  const rem = holdRemainder(h);
  const cur = rem.currency;

  let amount: Money | undefined = ctx.amount;
  if (action === 'RELEASE_FULL' && amount === undefined) amount = rem;
  if (amount === undefined || !Number.isSafeInteger(amount.amountMinor) || amount.amountMinor <= 0) reasons.add('AMOUNT_INVALID');
  else if (amount.currency !== cur) reasons.add('CURRENCY_MISMATCH');
  else if (amount.amountMinor > rem.amountMinor) reasons.add('EXCEEDS_REMAINDER');
  if (reasons.size) return fail();
  const amt = amount!;

  // The state must allow at least one of the action's target states.
  const targets = TARGET[action].filter((t) => canTransition(HOLD_MACHINE, h.state, t));
  if (targets.length === 0) { reasons.add('STATE_NOT_ALLOWED'); return fail(); }

  let gate: GateResult | undefined;
  let kind: HoldEffectLine['kind']; let to: HoldEffectDestination; let caseRef: string | undefined;
  let functions = rule.releaseFunctions; let minApprovers = rule.minApprovers;
  let targetState: HoldState = targets[0]!;

  if (action === 'RELEASE_FULL' || action === 'RELEASE_PARTIAL') {
    kind = 'RELEASE'; to = 'PAYABLE';
    const disputed = ctx.disputedAmount ?? (h.scope.kind === 'DISPUTED_AMOUNT' ? h.scope.amount : zero(cur));
    if (action === 'RELEASE_FULL') {
      if (amt.amountMinor !== rem.amountMinor) reasons.add('FULL_RELEASE_MUST_EQUAL_REMAINDER');
      if (disputed.currency === cur && disputed.amountMinor > 0 && !ctx.disputeWon) reasons.add('DISPUTED_AMOUNT_RETAINED');
      targetState = 'RELEASED';
    } else {
      gate = evaluateGate('PARTIAL_RELEASE_HOLD', ctx.policy, ctx.country, opts);
      // Release is never locked by a missing legal parameter (founder decision 26 Dec 2026): the gate can only RESTRICT a partial release (a validated rule saying not allowed);
      // an unvalidated rule leaves the checker-approved release of the provider's own undisputed money available.
      if (isGateActive(gate) && !validatedValue(ctx.policy, gate.country, 'hold.partialReleaseRule', opts)!.allowed) reasons.add('PARTIAL_RULE_NOT_ALLOWED');
      if (!rule.partialRelease) reasons.add('PARTIAL_NOT_ALLOWED_FOR_CLASS');
      if (amt.amountMinor > computeReleasable(h, ctx.disputedAmount).amountMinor) reasons.add('EXCEEDS_RELEASABLE');
      targetState = amt.amountMinor === rem.amountMinor ? 'RELEASED' : 'PARTIALLY_RELEASED';
    }
    // A WON dispute releases exactly the disputed amount of a FINANCIAL_DISPUTE hold without an approver: it is the provider's own money.
    if (ctx.disputeWon && rule.autoReleaseOnDisputeWon && h.scope.kind === 'DISPUTED_AMOUNT' && amt.amountMinor <= h.scope.amount.amountMinor && reasons.size === 0) {
      return { allowed: true, reasons: [], effect: { kind, from: 'PAYOUT_HOLD', to, amount: amt }, autoApproved: true, targetState: amt.amountMinor === rem.amountMinor ? 'RELEASED' : 'PARTIALLY_RELEASED', ...(gate ? { gate } : {}) };
    }
  } else if (action === 'CONVERT_TO_RECOVERY') {
    kind = 'CONVERT_TO_RECOVERY'; to = 'PROVIDER_RECEIVABLE';
    gate = evaluateGate('CONVERT_HOLD_TO_RECOVERY', ctx.policy, ctx.country, opts);
    if (!isGateActive(gate)) reasons.add('GATE_INACTIVE');
    if (!ctx.claimRef) reasons.add('CLAIM_REQUIRED');
    else if (!ctx.claimOutstanding || ctx.claimOutstanding.currency !== cur) reasons.add('CURRENCY_MISMATCH');
    else if (amt.amountMinor > ctx.claimOutstanding.amountMinor) reasons.add('EXCEEDS_CLAIM_OUTSTANDING');
    targetState = 'CONVERTED';
  } else {
    kind = 'LEGAL_DISPOSITION'; to = 'LEGAL_DISPOSITION';
    if (h.state !== 'ORDER_PENDING') reasons.add('ORDER_PENDING_REQUIRED');
    gate = evaluateGate('HONOUR_ORDER', ctx.policy, ctx.country, opts);
    if (!isGateActive(gate)) reasons.add('GATE_INACTIVE');
    if (!ctx.legalBasis || !ctx.legalBasis.reference || !ctx.legalBasis.reference.trim()) reasons.add('LEGAL_BASIS_REQUIRED');
    else {
      caseRef = ctx.legalBasis.reference;
      if (isGateActive(gate)) {
        const required = validatedValue(ctx.policy, gate.country, 'hold.orderRequiredFields', opts)!;
        if (required.some((f) => !ctx.legalBasis!.fields?.[f]?.trim())) reasons.add('ORDER_FIELDS_MISSING');
      }
    }
    if (!ctx.beneficiary || !ctx.beneficiary.reference) reasons.add('BENEFICIARY_REQUIRED');
    else if (ctx.beneficiary.kind === 'PLATFORM') reasons.add('FORFEITURE_REFUSED');
    functions = ['LEGAL']; minApprovers = Math.max(2, minApprovers);
    targetState = amt.amountMinor === rem.amountMinor ? 'CLOSED' : 'PARTIALLY_RELEASED';
  }
  if (!canTransition(HOLD_MACHINE, h.state, targetState)) reasons.add('STATE_NOT_ALLOWED');

  const approval = evaluateApproval({
    makerId: ctx.makerId, amount: amt, approvals: ctx.approvals, requiredFunctions: functions, requireFreshMfa: ctx.requireFreshMfa,
    minApprovers: requiredApproverCount(ctx.policy, ctx.country, amt, minApprovers),
  });
  if (!approval.ok) reasons.add(approval.missingFunctions.length && action !== 'LEGAL_DISPOSITION' ? 'RELEASE_AUTHORITY_INSUFFICIENT' : 'APPROVAL_INSUFFICIENT');
  // A legal disposition is a decision about the provider's money: two DISTINCT LEGAL approvers (not one legal plus anyone), neither the maker.
  if (action === 'LEGAL_DISPOSITION' && approval.ok) {
    const legalIds = new Set(ctx.approvals.filter((x) => x.function === 'LEGAL' && x.approverId !== ctx.makerId && (ctx.requireFreshMfa === false || x.mfaFresh)).map((x) => x.approverId));
    if (legalIds.size < 2) reasons.add('APPROVAL_INSUFFICIENT');
  }
  if (reasons.size) return fail({ approval, ...(gate ? { gate } : {}) });
  return { allowed: true, reasons: [], effect: { kind, from: 'PAYOUT_HOLD', to, amount: amt, ...(caseRef ? { caseRef } : {}) }, approval, targetState, ...(gate ? { gate } : {}) };
}
