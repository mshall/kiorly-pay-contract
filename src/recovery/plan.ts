import { addMoney, divideRounded, percentOf, subtractMoney, type Money } from '../money';
import { evaluateGate, isGateActive, type GateResult } from '../policy/gate';
import { validatedValue, type PolicyInput, type PolicyLookupOptions } from '../policy/lookup';
import { POLICY_COUNTRIES, type CapSpec, type PolicyCountry, type PriorityOrder } from '../policy/params';
import { RECOVERY_ALLOCATABLE_STATES, type RecoveryState } from './machine';

const MS_DAY = 86_400_000;

/** One open claim as the planner sees it. `original` is the first provider-attributed amount (the instalment base); `outstanding` is what is still owed. */
export interface ClaimBalance { claimId: string; state: RecoveryState; original: Money; outstanding: Money; openedAt: string }

export interface RecoveryPlanInput {
  country: string;
  /** What the provider is owed and may be taken now: payable AFTER commission netting and AFTER holds (a held amount is not available). */
  available: Money;
  claims: readonly ClaimBalance[];
  /** Taken by offsets in the current period so far (period cap). */
  recoveredInPeriod: Money;
  /** The provider's released amount in the period, the base of a percentage period cap. Absent with a percentage cap fails closed to zero capacity. */
  periodBase?: Money;
  /** The decision instant (ISO); falls back to `opts.now`. Without a readable instant no policy value can be shown to be in effect and the plan is INACTIVE. */
  now?: string;
}

export interface RecoveryAllocation { claimId: string; amount: Money; remainingAfter: Money; completes: boolean }
export type SkipReason = 'STATE_NOT_ALLOCATABLE' | 'NOTHING_OUTSTANDING' | 'CURRENCY_MISMATCH' | 'NO_BUDGET';
export type RecoveryPlanStatus = 'PLANNED' | 'INACTIVE_UNVALIDATED' | 'INVALID_INPUT';
export interface RecoveryPlan {
  status: RecoveryPlanStatus;
  gate: GateResult;
  allocations: RecoveryAllocation[];
  skipped: { claimId: string; reason: SkipReason }[];
  totalAllocated: Money;
  /** The provider's payable after the plan: never below zero, never above what was available. */
  availableAfter: Money;
  /** PROVIDER_RECEIVABLE after the plan: the debit-normal negative-balance concept (sum of outstanding). A payable is never negative. */
  receivableAfter: Money;
  /** The budget the caps allowed for this run (informational). */
  budget: Money;
  invalidReason?: string;
}

const zero = (currency: string): Money => ({ amountMinor: 0, currency });
const minM = (a: Money, b: Money): Money => (a.amountMinor <= b.amountMinor ? a : b);
const ts = (iso: string): number => { const t = Date.parse(iso); return Number.isNaN(t) ? Number.MAX_SAFE_INTEGER : t; };

/** The amount a cap spec allows against a base: the smaller of the percentage cap and the absolute cap for the currency; a spec with neither yields zero (fail closed). */
export function capAmount(spec: CapSpec, base: Money | undefined, currency: string): Money {
  const parts: Money[] = [];
  if (spec.maxBps !== undefined) parts.push(base && base.currency === currency ? percentOf(base, spec.maxBps, 'DOWN') : zero(currency));
  const abs = spec.maxMinorByCurrency?.[currency];
  if (abs !== undefined) parts.push({ amountMinor: abs, currency });
  if (parts.length === 0) return zero(currency);
  return parts.reduce(minM);
}

const order = (o: PriorityOrder, a: ClaimBalance, b: ClaimBalance): number => {
  const byId = a.claimId < b.claimId ? -1 : a.claimId > b.claimId ? 1 : 0;
  if (o === 'LARGEST_FIRST') return b.outstanding.amountMinor - a.outstanding.amountMinor || ts(a.openedAt) - ts(b.openedAt) || byId;
  const byAge = ts(a.openedAt) - ts(b.openedAt);
  return (o === 'NEWEST_FIRST' ? -byAge : byAge) || byId;
};

/**
 * Recovery plan (R076-3, R076-4): how much of the provider's AVAILABLE money to apply against open claims in this run, within the validated caps and schedule.
 * It serves both recovery from the available balance and the offset of an upcoming payout (one plan, the caller posts the ledger lines).
 * Guarantees: nothing is taken while the gate is inactive; the payable never goes below zero; no claim receives more than it owes or more than one instalment;
 * claims not in RECOVERY_OPEN or RECOVERING (paused, in collections, terminal) receive nothing; the shortfall stays as receivable (never a negative payable);
 * all amounts are in the currency of `available` and a claim in another currency is skipped (no cross-currency movement). Order: `recovery.priorityOrder` if validated, else oldest first.
 */
export function planRecovery(input: RecoveryPlanInput, policy: PolicyInput, opts: PolicyLookupOptions = {}): RecoveryPlan {
  const cur = input.available.currency;
  const o: PolicyLookupOptions = { ...opts, now: input.now ?? opts.now };
  const gate = evaluateGate('OFFSET_FUTURE_PAYOUT', policy, input.country, o);
  const outstandingAll = (): Money => input.claims.filter((c) => c.outstanding.currency === cur).reduce((a, c) => addMoney(a, c.outstanding), zero(cur));
  const base = { gate, allocations: [] as RecoveryAllocation[], skipped: [] as RecoveryPlan['skipped'], totalAllocated: zero(cur), budget: zero(cur) };
  const availablePos: Money = input.available.amountMinor > 0 ? input.available : zero(cur);
  if (input.recoveredInPeriod.currency !== cur || (input.periodBase && input.periodBase.currency !== cur)) {
    return { ...base, status: 'INVALID_INPUT', invalidReason: 'CURRENCY_MISMATCH', availableAfter: availablePos, receivableAfter: outstandingAll() };
  }
  if (!isGateActive(gate)) return { ...base, status: 'INACTIVE_UNVALIDATED', availableAfter: availablePos, receivableAfter: outstandingAll() };

  const runCap = capAmount(validatedValue(policy, gate.country, 'recovery.offsetCapPerRun', o)!, availablePos, cur);
  const periodSpec = validatedValue(policy, gate.country, 'recovery.offsetCapPerPeriod', o)!;
  const periodRemainingRaw = subtractMoney(capAmount(periodSpec, input.periodBase, cur), input.recoveredInPeriod);
  const periodRemaining: Money = periodRemainingRaw.amountMinor > 0 ? periodRemainingRaw : zero(cur);
  const instalments = validatedValue(policy, gate.country, 'recovery.instalmentSchedule', o)!.instalments;
  const priority = validatedValue(policy, gate.country, 'recovery.priorityOrder', o) ?? 'OLDEST_FIRST';

  let budget = minM(minM(availablePos, runCap), periodRemaining);
  const effectiveBudget = budget;
  const allocations: RecoveryAllocation[] = []; const skipped: RecoveryPlan['skipped'] = [];
  let total = zero(cur);
  const candidates: ClaimBalance[] = [];
  for (const c of input.claims) {
    if (c.outstanding.currency !== cur || c.original.currency !== cur) skipped.push({ claimId: c.claimId, reason: 'CURRENCY_MISMATCH' });
    else if (!RECOVERY_ALLOCATABLE_STATES.includes(c.state)) skipped.push({ claimId: c.claimId, reason: 'STATE_NOT_ALLOCATABLE' });
    else if (c.outstanding.amountMinor <= 0) skipped.push({ claimId: c.claimId, reason: 'NOTHING_OUTSTANDING' });
    else candidates.push(c);
  }
  candidates.sort((a, b) => order(priority, a, b));
  for (const c of candidates) {
    if (budget.amountMinor <= 0) { skipped.push({ claimId: c.claimId, reason: 'NO_BUDGET' }); continue; }
    const instalment: Money = { amountMinor: Number(divideRounded(BigInt(c.original.amountMinor), BigInt(instalments), 'UP')), currency: cur };
    const take = minM(minM(c.outstanding, instalment), budget);
    if (take.amountMinor <= 0) { skipped.push({ claimId: c.claimId, reason: 'NO_BUDGET' }); continue; }
    budget = subtractMoney(budget, take); total = addMoney(total, take);
    const remainingAfter = subtractMoney(c.outstanding, take);
    allocations.push({ claimId: c.claimId, amount: take, remainingAfter, completes: remainingAfter.amountMinor === 0 });
  }
  return { ...base, status: 'PLANNED', allocations, skipped, totalAllocated: total, availableAfter: subtractMoney(availablePos, total), receivableAfter: subtractMoney(outstandingAll(), total), budget: effectiveBudget };
}

export interface CollectionsInput { claim: ClaimBalance; now: string; providerTerminated: boolean; /** When the last allocation was made, if any. */ lastAllocationAt?: string }
export interface CollectionsDecision { move: boolean; reason: 'PROVIDER_TERMINATED' | 'NO_RECOVERY_WITHIN_PERIOD' | 'NOT_DUE' | 'NOT_ALLOCATABLE' | 'POLICY_UNVALIDATED' }
/**
 * Move a claim to COLLECTIONS? A terminated provider always does (the debt is kept, never deleted). Otherwise only after `recovery.collectionsStartAfter` days
 * without any allocation, and only when that parameter is validated (unvalidated: never automatic). This moves no money.
 */
export function evaluateCollections(i: CollectionsInput, policy: PolicyInput, country: string, opts: PolicyLookupOptions = {}): CollectionsDecision {
  if (!RECOVERY_ALLOCATABLE_STATES.includes(i.claim.state) || i.claim.outstanding.amountMinor <= 0) return { move: false, reason: 'NOT_ALLOCATABLE' };
  if (i.providerTerminated) return { move: true, reason: 'PROVIDER_TERMINATED' };
  const days = (POLICY_COUNTRIES as readonly string[]).includes(country) ? validatedValue(policy, country as PolicyCountry, 'recovery.collectionsStartAfter', { ...opts, now: i.now })?.days : undefined;
  if (days === undefined) return { move: false, reason: 'POLICY_UNVALIDATED' };
  const since = ts(i.lastAllocationAt ?? i.claim.openedAt); const nowMs = Date.parse(i.now);
  if (Number.isNaN(nowMs) || since === Number.MAX_SAFE_INTEGER) return { move: false, reason: 'NOT_DUE' };
  return nowMs - since >= days * MS_DAY ? { move: true, reason: 'NO_RECOVERY_WITHIN_PERIOD' } : { move: false, reason: 'NOT_DUE' };
}

export interface WriteOffDecision { allowed: boolean; gate: GateResult; reason?: 'NOT_AGED' | 'NOTHING_OUTSTANDING' | 'GATE_INACTIVE' | 'BAD_DATE' }
/** May a write-off be PROPOSED? Gate WRITE_OFF and the validated minimum age. A proposal still needs maker-checker (see evaluateApproval); this never posts anything. */
export function evaluateWriteOffProposal(claim: ClaimBalance, now: string, policy: PolicyInput, country: string, opts: PolicyLookupOptions = {}): WriteOffDecision {
  const o: PolicyLookupOptions = { ...opts, now };
  const gate = evaluateGate('WRITE_OFF', policy, country, o);
  if (!isGateActive(gate)) return { allowed: false, gate, reason: 'GATE_INACTIVE' };
  if (claim.outstanding.amountMinor <= 0) return { allowed: false, gate, reason: 'NOTHING_OUTSTANDING' };
  const minAge = validatedValue(policy, gate.country, 'recovery.writeOffRule', o)!.minAgeDays;
  const opened = Date.parse(claim.openedAt); const nowMs = Date.parse(now);
  if (Number.isNaN(opened) || Number.isNaN(nowMs)) return { allowed: false, gate, reason: 'BAD_DATE' };
  return nowMs - opened >= minAge * MS_DAY ? { allowed: true, gate } : { allowed: false, gate, reason: 'NOT_AGED' };
}

export interface TerminationInput { receivable: Money; reserve: Money; held: Money }
export interface TerminationPlan {
  gate: GateResult;
  /** Reserve applied to the receivable (never above the reserve or the debt). */
  fromReserve: Money;
  /** Held funds converted to the receivable (needs its own approvals and the CONVERT gate; here only the amount). */
  fromHeld: Money;
  receivableAfter: Money;
  /** What stays owed to the provider: the unapplied reserve and held funds are settled, never forfeited. */
  reserveStaysOwed: Money;
  heldStaysOwed: Money;
}
/** Negative balance at termination (A-11): the debt persists; reserve and held funds are applied only under the validated termination treatment, in that order, never beyond the debt. */
export function planTerminationApplication(i: TerminationInput, policy: PolicyInput, country: string, opts: PolicyLookupOptions = {}): TerminationPlan {
  const gate = evaluateGate('TERMINATION_TREATMENT', policy, country, opts);
  const cur = i.receivable.currency; const z = zero(cur);
  const aligned = i.reserve.currency === cur && i.held.currency === cur;
  if (!isGateActive(gate) || !aligned) return { gate, fromReserve: z, fromHeld: z, receivableAfter: i.receivable, reserveStaysOwed: i.reserve, heldStaysOwed: i.held };
  const t = validatedValue(policy, gate.country, 'recovery.terminationTreatment', opts)!;
  const debt: Money = i.receivable.amountMinor > 0 ? i.receivable : z;
  const fromReserve = t.applyReserveToReceivable ? minM(i.reserve.amountMinor > 0 ? i.reserve : z, debt) : z;
  const left = subtractMoney(debt, fromReserve);
  const fromHeld = t.applyHeldFundsToReceivable ? minM(i.held.amountMinor > 0 ? i.held : z, left) : z;
  return { gate, fromReserve, fromHeld, receivableAfter: subtractMoney(left, fromHeld), reserveStaysOwed: subtractMoney(i.reserve, fromReserve), heldStaysOwed: subtractMoney(i.held, fromHeld) };
}

/** The provider's net position: payable and receivable are kept apart; a debt is shown as `negative`, never as a negative payable. */
export function providerNetPosition(payable: Money, receivable: Money): { payable: Money; receivable: Money; net: Money; negative: boolean } {
  const net = subtractMoney(payable, receivable);
  return { payable, receivable, net, negative: net.amountMinor < 0 };
}
