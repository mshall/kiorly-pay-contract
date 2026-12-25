import { addMoney, subtractMoney, type Money } from '../money';

/**
 * Suspension versus payout race (design 5.2, A-9). The payout run and hold placement take the same row lock, so their effects happen one after the other in lock order.
 * This function replays that order deterministically from a snapshot and returns where every minor unit ended up. The result depends only on the input.
 *
 *  - HOLD_PLACED: the hold takes min(requested, payable still unpaid); the part that cannot be taken (already submitted) is PENDING and waits for a return;
 *  - PAYOUT_CLAIMED: the run claims whatever payable is left (everything not held), submitted payouts are untouchable;
 *  - PAYOUT_RETURNED: a returned payout goes back to payable and is then subject to the gate again: pending hold amounts are applied to it first.
 * Conservation: paid + held + payable = the money the snapshot started with (plus nothing, minus nothing). A unit is never both paid and held.
 */
export type LockEvent =
  | { kind: 'HOLD_PLACED'; holdId: string; amount: Money }
  | { kind: 'PAYOUT_CLAIMED'; payoutId: string }
  | { kind: 'PAYOUT_RETURNED'; payoutId: string; amount: Money };

export interface RaceInput { payable: Money; events: readonly LockEvent[] }
export interface RaceStep { event: LockEvent; paidAfter: Money; heldAfter: Money; payableAfter: Money; pendingAfter: Money }
export interface RaceOutcome {
  status: 'OK' | 'INVALID_INPUT';
  invalidReason?: 'CURRENCY_MISMATCH' | 'AMOUNT_INVALID';
  /** Submitted to the PSP and still out (untouchable). */
  paid: Money;
  /** Placed in holds (moved from payable). */
  held: Money;
  /** Hold amount requested but not coverable because the money was already submitted: applied when it returns. */
  pendingHold: Money;
  /** Still payable and not held. */
  payable: Money;
  steps: RaceStep[];
}

const zero = (currency: string): Money => ({ amountMinor: 0, currency });
const minM = (a: Money, b: Money): Money => (a.amountMinor <= b.amountMinor ? a : b);

export function decideSuspensionPayoutRace(input: RaceInput): RaceOutcome {
  const cur = input.payable.currency;
  const bad = (invalidReason: 'CURRENCY_MISMATCH' | 'AMOUNT_INVALID'): RaceOutcome => ({ status: 'INVALID_INPUT', invalidReason, paid: zero(cur), held: zero(cur), pendingHold: zero(cur), payable: input.payable, steps: [] });
  if (!Number.isSafeInteger(input.payable.amountMinor) || input.payable.amountMinor < 0) return bad('AMOUNT_INVALID');
  for (const e of input.events) {
    const a = e.kind === 'PAYOUT_CLAIMED' ? undefined : e.amount;
    if (a && a.currency !== cur) return bad('CURRENCY_MISMATCH');
    if (a && (!Number.isSafeInteger(a.amountMinor) || a.amountMinor < 0)) return bad('AMOUNT_INVALID');
  }
  let payable = input.payable; let paid = zero(cur); let held = zero(cur); let pending = zero(cur);
  const steps: RaceStep[] = [];
  for (const e of input.events) {
    if (e.kind === 'HOLD_PLACED') {
      const take = minM(e.amount, payable);
      held = addMoney(held, take); payable = subtractMoney(payable, take); pending = addMoney(pending, subtractMoney(e.amount, take));
    } else if (e.kind === 'PAYOUT_CLAIMED') {
      paid = addMoney(paid, payable); payable = zero(cur);
    } else {
      const back = minM(e.amount, paid);
      paid = subtractMoney(paid, back); payable = addMoney(payable, back);
      const apply = minM(pending, payable);
      held = addMoney(held, apply); payable = subtractMoney(payable, apply); pending = subtractMoney(pending, apply);
    }
    steps.push({ event: e, paidAfter: paid, heldAfter: held, payableAfter: payable, pendingAfter: pending });
  }
  return { status: 'OK', paid, held, pendingHold: pending, payable, steps };
}
