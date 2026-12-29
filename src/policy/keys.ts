/**
 * Idempotency keys of the ledger postings and state transitions (design 4.6). One builder per family so no product or unit spells a key by hand.
 * A part may not contain ':' (it would let `a:b` + `c` collide with `a` + `b:c`) and may not be empty: such an input throws.
 */
const part = (label: string, v: string): string => {
  if (typeof v !== 'string' || v.length === 0 || v.includes(':')) throw new RangeError(`${label} must be a non-empty string without ':'`);
  return v;
};
const seq = (n: number): string => { if (!Number.isSafeInteger(n) || n < 0) throw new RangeError('sequence must be a non-negative integer'); return String(n); };

export const recoveryPostingKey = (claimId: string, step: string, n = 0): string => `recovery:${part('claimId', claimId)}:${part('step', step)}:${seq(n)}`;
export const holdPostingKey = (holdId: string, event: string, n = 0): string => `hold:${part('holdId', holdId)}:${part('event', event)}:${seq(n)}`;
export const offsetPostingKey = (payoutId: string, claimId: string): string => `offset:${part('payoutId', payoutId)}:${part('claimId', claimId)}`;
export const reservePostingKey = (ruleId: string, paymentId: string): string => `reserve:${part('ruleId', ruleId)}:${part('paymentId', paymentId)}`;
/** One recovery root per original payment (unique). */
export const recoveryRootKey = (paymentId: string): string => `recovery-root:${part('paymentId', paymentId)}`;
/** One child per (source kind, source reference) under a root (unique together). */
export const recoverySourceKey = (kind: string, ref: string): string => `recovery-source:${part('kind', kind)}:${part('ref', ref)}`;
