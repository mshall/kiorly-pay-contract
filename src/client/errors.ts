/**
 * Error semantics of the product payment API (AH-C1, 2.2.0). The owner answers with a stable `code`; a product decides what to do with `classifyPayError` instead of
 * re-implementing status handling. The rule behind every verdict: a payment is never created twice (an unknown outcome retries the SAME idempotency key), a payer is never
 * overwritten (a conflict is shown to the user, never swallowed), and an owner that cannot answer closes the flow (no link, no "assume fine").
 */
export const PAY_ERROR_CODES = [
  'IDEMPOTENCY_KEY_REQUIRED', 'IDEMPOTENCY_KEY_REUSED', 'INVALID_AMOUNT', 'UNSUPPORTED_CURRENCY', 'INVALID_PAYER',
  'NOT_AUTHORIZED', 'FEATURE_DISABLED', 'LINK_NOT_FOUND', 'PAYMENT_NOT_FOUND',
  'LINK_PAYER_CONFLICT', 'LINK_SUBJECT_BUSY', 'PAYMENT_STATE_UNKNOWN',
  'PAY_CLAIM_BAD_INPUT', 'PAY_CLAIM_NOT_FOUND', 'PAY_CLAIM_CONFLICT', 'PAY_OWNER_UNAVAILABLE',
] as const;
export type PayErrorCode = (typeof PAY_ERROR_CODES)[number];

/**
 * - `RETRY_SAME_KEY`: the owner is unreachable or the outcome is unknown; repeat the identical request with the identical Idempotency-Key (never a new key). Show "try again".
 * - `CONFLICT`: another payer or another open payment holds it; show it to the user, return no link, never overwrite.
 * - `FAIL_CLOSED`: the owner does not hold what was expected, the feature is off, or the state is unknown; return no link and no success, record it for reconciliation.
 * - `STOP`: a caller error (bad input, key reused for another request, not authorised); do not retry.
 */
export type PayErrorVerdict = 'RETRY_SAME_KEY' | 'CONFLICT' | 'FAIL_CLOSED' | 'STOP';

export function classifyPayError(status: number, code?: string): PayErrorVerdict {
  switch (code) {
    case 'PAY_OWNER_UNAVAILABLE': return 'RETRY_SAME_KEY';
    case 'LINK_PAYER_CONFLICT': case 'LINK_SUBJECT_BUSY': case 'PAY_CLAIM_CONFLICT': return 'CONFLICT';
    case 'FEATURE_DISABLED': case 'LINK_NOT_FOUND': case 'PAYMENT_NOT_FOUND': case 'PAY_CLAIM_NOT_FOUND': case 'PAYMENT_STATE_UNKNOWN': return 'FAIL_CLOSED';
    case 'IDEMPOTENCY_KEY_REUSED': case 'IDEMPOTENCY_KEY_REQUIRED': case 'INVALID_AMOUNT': case 'UNSUPPORTED_CURRENCY': case 'INVALID_PAYER': case 'NOT_AUTHORIZED': case 'PAY_CLAIM_BAD_INPUT': return 'STOP';
  }
  if (status === 429 || status >= 500) return 'RETRY_SAME_KEY'; // a timeout or a server error leaves the outcome unknown: the same key replays safely
  if (status === 404) return 'FAIL_CLOSED';
  if (status === 409) return 'CONFLICT';
  return 'STOP';
}
