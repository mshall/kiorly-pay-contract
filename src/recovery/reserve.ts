import { addMoney, percentOf, type Money } from '../money';
import { evaluateGate, isGateActive, type GateResult } from '../policy/gate';
import { validatedValue, type PolicyInput, type PolicyLookupOptions } from '../policy/lookup';

export interface ReserveLot { amount: Money; fundedAt: string }
export interface ReserveRequirement { gate: GateResult; /** Provider money to retain from a release (zero when the gate is inactive: nothing is retained on unvalidated policy). */ retain: Money }

/** Rolling reserve to retain from a release: bps of the amount (explicit rounding). Gate APPLY_RESERVE; inactive means retain nothing and report it. */
export function reserveRequirement(released: Money, policy: PolicyInput, country: string, opts: PolicyLookupOptions = {}): ReserveRequirement {
  const gate = evaluateGate('APPLY_RESERVE', policy, country, opts);
  const zero: Money = { amountMinor: 0, currency: released.currency };
  if (!isGateActive(gate) || released.amountMinor <= 0) return { gate, retain: zero };
  const bps = validatedValue(policy, gate.country, 'reserve.rolling.percent', opts)!.bps;
  return { gate, retain: percentOf(released, bps, 'HALF_EVEN') };
}

/** Reserve lots old enough to release (the whole lot, never partial): fundedAt + releaseAfter days <= now. Never above what is held; other-currency lots are never counted. */
export function reserveReleasable(lots: readonly ReserveLot[], now: string, currency: string, policy: PolicyInput, country: string, opts: PolicyLookupOptions = {}): { gate: GateResult; releasable: Money; lots: ReserveLot[] } {
  const o: PolicyLookupOptions = { ...opts, now };
  const gate = evaluateGate('APPLY_RESERVE', policy, country, o);
  const zero: Money = { amountMinor: 0, currency };
  if (!isGateActive(gate)) return { gate, releasable: zero, lots: [] };
  const days = validatedValue(policy, gate.country, 'reserve.rolling.releaseAfter', o)!.days;
  const nowMs = Date.parse(now);
  const due = lots.filter((l) => l.amount.currency === currency && l.amount.amountMinor > 0 && !Number.isNaN(nowMs) && Date.parse(l.fundedAt) + days * 86_400_000 <= nowMs);
  return { gate, releasable: due.reduce((a, l) => addMoney(a, l.amount), zero), lots: due };
}
