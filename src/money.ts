import { currencyExponent } from './iso4217';

/**
 * Money on the value path: integer minor units (safe integers) of an ISO 4217 currency. No floating point is ever used to compute a money value:
 * percentages are basis points applied with BigInt and an explicit rounding mode, splits use the largest-remainder method with a deterministic tie-break,
 * and decimal strings are parsed and formatted digit by digit. Anything that would lose precision is refused, never rounded silently.
 */

// ---------------------------------------------------------------------------------------------------------------------
// 0.x helpers kept with their exact behaviour (Clinic decimal strings <-> integer minor).
// ---------------------------------------------------------------------------------------------------------------------
export function toMinor(amount: string | number, decimals = 2): number | null {
  const s = String(amount).trim().replace(/,/g, '');
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) return null;
  const frac = (m[3] ?? '');
  if (frac.length > decimals && /[1-9]/.test(frac.slice(decimals))) return null; // would lose precision: refuse, never round money silently
  const whole = Number(m[2]) * 10 ** decimals + Number((frac + '0'.repeat(decimals)).slice(0, decimals) || '0');
  if (!Number.isSafeInteger(whole)) return null;
  return m[1] ? -whole : whole;
}
export function fromMinor(minor: number, decimals = 2): string {
  const neg = minor < 0; const a = Math.abs(Math.trunc(minor)); const d = 10 ** decimals;
  const s = `${Math.floor(a / d)}${decimals ? `.${String(a % d).padStart(decimals, '0')}` : ''}`;
  return neg ? `-${s}` : s;
}

// ---------------------------------------------------------------------------------------------------------------------
// Vendor helpers (moved from kiorly-marketplace common/providers/vendors/money.ts): exact major strings for vendors that speak major units.
// ---------------------------------------------------------------------------------------------------------------------
/** 15000 -> "150.00" (2 decimals), 1500 -> "1.500" (3 decimals). Exact: pure integer arithmetic. */
export function toMajorString(minor: number, decimals = 2): string {
  if (!Number.isSafeInteger(minor) || minor < 0) throw new RangeError('amountMinor must be a non-negative integer');
  const f = 10 ** decimals; const whole = Math.floor(minor / f); const frac = minor - whole * f;
  return decimals === 0 ? String(whole) : `${whole}.${String(frac).padStart(decimals, '0')}`;
}
/** "150.00" / 150 / "150.5" -> 15000 / 15000 / 15050. Returns null for more fractional digits than `decimals`, a sign, or a non-number (never rounds silently). */
export function fromMajor(v: unknown, decimals = 2): number | null {
  const s = typeof v === 'number' ? (Number.isFinite(v) ? String(v) : '') : typeof v === 'string' ? v.trim() : '';
  const m = /^(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) return null;
  const frac = m[2] ?? '';
  if (frac.length > decimals && /[^0]/.test(frac.slice(decimals))) return null;
  const n = Number(m[1]) * 10 ** decimals + Number((frac + '0'.repeat(decimals)).slice(0, decimals) || 0);
  return Number.isSafeInteger(n) ? n : null;
}

// ---------------------------------------------------------------------------------------------------------------------
// 1.0 Money
// ---------------------------------------------------------------------------------------------------------------------
export interface Money { amountMinor: number; currency: string }

export type MoneyErrorCode = 'PAY_MONEY_NOT_INTEGER' | 'PAY_MONEY_CURRENCY_MISMATCH' | 'PAY_MONEY_OVERFLOW' | 'PAY_MONEY_NEGATIVE' | 'PAY_MONEY_PRECISION' | 'PAY_MONEY_BAD_INPUT';
export class MoneyError extends Error {
  constructor(readonly code: MoneyErrorCode, message: string) { super(message); this.name = 'MoneyError'; }
}

export function assertMinor(n: unknown, what = 'amountMinor'): asserts n is number {
  if (typeof n !== 'number' || !Number.isSafeInteger(n)) throw new MoneyError('PAY_MONEY_NOT_INTEGER', `${what} must be a safe integer of minor units`);
}
export function money(amountMinor: number, currency: string): Money {
  assertMinor(amountMinor); currencyExponent(currency);
  return { amountMinor, currency };
}
const same = (a: Money, b: Money) => { if (a.currency !== b.currency) throw new MoneyError('PAY_MONEY_CURRENCY_MISMATCH', `${a.currency} vs ${b.currency}`); };
const safe = (n: number) => { if (!Number.isSafeInteger(n)) throw new MoneyError('PAY_MONEY_OVERFLOW', 'result outside the safe integer range'); return n; };
export const addMoney = (a: Money, b: Money): Money => { same(a, b); return { amountMinor: safe(a.amountMinor + b.amountMinor), currency: a.currency }; };
export const subtractMoney = (a: Money, b: Money): Money => { same(a, b); return { amountMinor: safe(a.amountMinor - b.amountMinor), currency: a.currency }; };
export const compareMoney = (a: Money, b: Money): -1 | 0 | 1 => { same(a, b); return a.amountMinor < b.amountMinor ? -1 : a.amountMinor > b.amountMinor ? 1 : 0; };
export const sumMoney = (currency: string, xs: Money[]): Money => xs.reduce((acc, x) => addMoney(acc, x), money(0, currency));

/** Parse a major-unit decimal string in the currency's own exponent: "150.5" EGP -> 15050, "1.250" KWD -> 1250, "100" JPY -> 100. "1.5" JPY is refused. */
export function parseMajor(value: string, currency: string): Money {
  const e = currencyExponent(currency);
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(String(value).trim());
  if (!m) throw new MoneyError('PAY_MONEY_BAD_INPUT', `not a decimal amount: ${JSON.stringify(value)}`);
  const frac = m[3] ?? '';
  if (frac.length > e && /[1-9]/.test(frac.slice(e))) throw new MoneyError('PAY_MONEY_PRECISION', `${currency} has ${e} decimals; ${value} would lose precision`);
  const big = BigInt(m[2]!) * 10n ** BigInt(e) + BigInt((frac + '0'.repeat(e)).slice(0, e) || '0');
  const n = Number(m[1] ? -big : big);
  return { amountMinor: safe(n), currency };
}
/** Format minor units in the currency's exponent: 1250 KWD -> "1.250", 100 JPY -> "100", -5 EGP -> "-0.05". */
export function formatMajor(m: Money): string {
  assertMinor(m.amountMinor); const e = currencyExponent(m.currency);
  const neg = m.amountMinor < 0; const a = BigInt(Math.abs(m.amountMinor)); const d = 10n ** BigInt(e);
  const s = e === 0 ? `${a}` : `${a / d}.${String(a % d).padStart(e, '0')}`;
  return neg ? `-${s}` : s;
}

export type RoundingMode = 'HALF_EVEN' | 'HALF_UP' | 'DOWN' | 'UP';

/** Exact integer division with an explicit rounding mode (BigInt; works for negative numerators, rounding is symmetric around zero). */
export function divideRounded(numerator: bigint, denominator: bigint, mode: RoundingMode = 'HALF_EVEN'): bigint {
  if (denominator === 0n) throw new MoneyError('PAY_MONEY_BAD_INPUT', 'division by zero');
  if (denominator < 0n) { numerator = -numerator; denominator = -denominator; }
  const neg = numerator < 0n; const n = neg ? -numerator : numerator;
  let q = n / denominator; const r = n % denominator;
  if (r !== 0n) {
    const twice = r * 2n;
    const up = mode === 'UP' ? true : mode === 'DOWN' ? false : twice > denominator ? true : twice < denominator ? false : mode === 'HALF_UP' ? true : q % 2n === 1n;
    if (up) q += 1n;
  }
  return neg ? -q : q;
}

/** amount x bps / 10000 with explicit rounding: the only way a percentage becomes money. 1 bp = 0.01%. */
export function percentOf(m: Money, bps: number, mode: RoundingMode = 'HALF_EVEN'): Money {
  assertMinor(m.amountMinor); if (!Number.isSafeInteger(bps)) throw new MoneyError('PAY_MONEY_BAD_INPUT', 'bps must be an integer');
  return { amountMinor: safe(Number(divideRounded(BigInt(m.amountMinor) * BigInt(bps), 10000n, mode))), currency: m.currency };
}

/**
 * Split `total` across `weights` exactly (the parts always sum to the total): largest-remainder method.
 * Remainder units go to the largest fractional remainders; ties go to the lower index. Deterministic for the same input.
 */
export function allocate(total: Money, weights: readonly number[]): Money[] {
  assertMinor(total.amountMinor);
  if (!weights.length) throw new MoneyError('PAY_MONEY_BAD_INPUT', 'at least one weight');
  if (weights.some((w) => !Number.isSafeInteger(w) || w < 0)) throw new MoneyError('PAY_MONEY_BAD_INPUT', 'weights must be non-negative integers');
  const W = weights.reduce((a, w) => a + BigInt(w), 0n);
  if (W === 0n) throw new MoneyError('PAY_MONEY_BAD_INPUT', 'weights must not all be zero');
  const neg = total.amountMinor < 0; const T = BigInt(Math.abs(total.amountMinor));
  const base = weights.map((w) => (T * BigInt(w)) / W);
  const rem = weights.map((w, i) => ({ i, r: (T * BigInt(w)) % W }));
  let left = T - base.reduce((a, b) => a + b, 0n);
  rem.sort((a, b) => (a.r === b.r ? a.i - b.i : a.r > b.r ? -1 : 1));
  for (const x of rem) { if (left === 0n) break; if (weights[x.i] === 0) continue; base[x.i]! += 1n; left -= 1n; }
  return base.map((b) => ({ amountMinor: Number(neg ? -b : b), currency: total.currency }));
}

/** A provider fee schedule: percentage (bps) plus fixed, optional minimum and cap, and tax on the fee (bps). Fees are config: a missing schedule is never treated as zero. */
export interface FeeSchedule { percentBps: number; fixedMinor: number; minMinor?: number; capMinor?: number; taxBps?: number; rounding?: RoundingMode }
export interface FeeBreakdown { fee: Money; tax: Money; total: Money; net: Money }
export function computeFee(gross: Money, s: FeeSchedule): FeeBreakdown {
  assertMinor(s.fixedMinor, 'fixedMinor');
  let fee = percentOf(gross, s.percentBps, s.rounding ?? 'HALF_UP').amountMinor + s.fixedMinor;
  if (s.minMinor !== undefined) fee = Math.max(fee, s.minMinor);
  if (s.capMinor !== undefined) fee = Math.min(fee, s.capMinor);
  const feeM = { amountMinor: fee, currency: gross.currency };
  const tax = s.taxBps ? percentOf(feeM, s.taxBps, s.rounding ?? 'HALF_UP') : { amountMinor: 0, currency: gross.currency };
  const total = addMoney(feeM, tax);
  return { fee: feeM, tax, total, net: subtractMoney(gross, total) };
}

/** Allocate one fee across several lines (for example a multi-merchant checkout) in proportion to their gross amounts; parts sum exactly to the fee. */
export const allocateFee = (fee: Money, lineGross: readonly Money[]): Money[] => {
  lineGross.forEach((g) => same(g, fee));
  return allocate(fee, lineGross.map((g) => { if (g.amountMinor < 0) throw new MoneyError('PAY_MONEY_NEGATIVE', 'line gross must be >= 0'); return g.amountMinor; }));
};
