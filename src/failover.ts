/**
 * Payment-level failover guard (safety case, W65). `mayFailover(class)` in failure.ts judges ONE failure; money safety is a property of the WHOLE payment:
 * a payment must never be sent to a second provider while any earlier attempt may still hold, or may later produce, a charge.
 *
 * Pure and storage-free: the orchestration core passes the attempt history it already persists and acts on the verdict. Rules, in order:
 *   1. Another attempt of this payment is in flight (SUBMITTED, PENDING, REQUIRES_ACTION): WAIT_IN_FLIGHT. One in-flight attempt per payment.
 *   2. An attempt is UNKNOWN, or FAILED with a class that may have charged and no inquiry proved otherwise: RECONCILE. Never another provider, never a blind retry.
 *   3. An attempt is AUTHORIZED or CAPTURED: ALREADY_PAID. A new attempt would be a duplicate charge.
 *   4. Otherwise a new attempt is allowed: the same provider with the SAME key when the last failure allows a same-provider retry,
 *      another provider only when every earlier attempt provably did nothing (failoverAllowed class, or inquiry-confirmed FAILED/CANCELED, or never submitted).
 */
import type { FailureClass } from './failure';
import { FAILURE_POLICY } from './failure';
import type { PaymentAttemptStatus } from './domain';

/** What the guard needs to know about one earlier attempt (a projection of PaymentAttemptRecord). */
export interface AttemptView {
  attemptId: string;
  providerId: string;
  providerAccountId: string;
  status: PaymentAttemptStatus;
  failureClass?: FailureClass;
  idempotencyKey: string;
  /** True when a status inquiry or a verified webhook to the ORIGINAL provider proved the final state. */
  resolvedByInquiry?: boolean;
}

export type AttemptVerdictKind = 'ALLOW_NEW_ATTEMPT' | 'RETRY_SAME_PROVIDER' | 'WAIT_IN_FLIGHT' | 'RECONCILE' | 'ALREADY_PAID' | 'NO_FAILOVER';
export interface AttemptVerdict {
  kind: AttemptVerdictKind;
  /** Stable machine reason for audit and metrics. */
  reason: string;
  /** For RETRY_SAME_PROVIDER: the exact key to resend (never a fresh one). */
  idempotencyKey?: string;
  /** For RECONCILE and WAIT_IN_FLIGHT: the attempt that blocks. */
  blockedBy?: string;
  /** Providers a new attempt may use: empty unless ALLOW_NEW_ATTEMPT. */
  excludeProviderAccountIds?: string[];
}

const IN_FLIGHT: ReadonlySet<PaymentAttemptStatus> = new Set(['SUBMITTED', 'PENDING', 'REQUIRES_ACTION']);

/** True when this FAILED/CANCELED/VOIDED attempt provably moved no money. */
export function attemptProvablyDidNothing(a: AttemptView): boolean {
  if (a.status === 'CREATED') return true; // never left our system
  if (a.status === 'CANCELED' || a.status === 'VOIDED') return true;
  if (a.status !== 'FAILED') return false;
  if (a.resolvedByInquiry) return true;
  if (!a.failureClass) return false; // a failure with no class is not evidence
  return !FAILURE_POLICY[a.failureClass].mayHaveCharged;
}

/**
 * Decide what may happen next for a payment. `history` is every attempt of the payment in order (oldest first).
 * `wantedProviderAccountId` is the account routing now prefers; the verdict says whether sending there is allowed.
 */
export function decideNextAttempt(history: readonly AttemptView[], wantedProviderAccountId: string): AttemptVerdict {
  for (const a of history) if (IN_FLIGHT.has(a.status)) return { kind: 'WAIT_IN_FLIGHT', reason: 'ATTEMPT_IN_FLIGHT', blockedBy: a.attemptId };
  for (const a of history) if (a.status === 'AUTHORIZED' || a.status === 'CAPTURED') return { kind: 'ALREADY_PAID', reason: `ATTEMPT_${a.status}`, blockedBy: a.attemptId };
  for (const a of history) {
    if (a.status === 'UNKNOWN') return { kind: 'RECONCILE', reason: 'ATTEMPT_UNKNOWN', blockedBy: a.attemptId };
    if (a.status === 'FAILED' && !attemptProvablyDidNothing(a)) return { kind: 'RECONCILE', reason: a.failureClass ? `FAILED_MAY_HAVE_CHARGED:${a.failureClass}` : 'FAILED_WITHOUT_CLASS', blockedBy: a.attemptId };
  }
  const last = history[history.length - 1];
  if (!last) return { kind: 'ALLOW_NEW_ATTEMPT', reason: 'FIRST_ATTEMPT', excludeProviderAccountIds: [] };
  if (last.status === 'CREATED') return { kind: 'RETRY_SAME_PROVIDER', reason: 'NEVER_SUBMITTED', idempotencyKey: last.idempotencyKey }; // reuse the key: if it did leave, the provider dedupes
  if (last.resolvedByInquiry) return { kind: 'ALLOW_NEW_ATTEMPT', reason: 'PRIOR_ATTEMPT_PROVEN_EMPTY_BY_INQUIRY', excludeProviderAccountIds: [] };
  const cls = last.failureClass;
  if (last.status === 'FAILED' && cls) {
    const pol = FAILURE_POLICY[cls];
    if (pol.retrySameProvider && last.providerAccountId === wantedProviderAccountId) return { kind: 'RETRY_SAME_PROVIDER', reason: `RETRYABLE:${cls}`, idempotencyKey: last.idempotencyKey };
    if (pol.failoverAllowed) return { kind: 'ALLOW_NEW_ATTEMPT', reason: `FAILOVER:${cls}`, excludeProviderAccountIds: [...new Set(history.map((h) => h.providerAccountId))] };
    return { kind: 'NO_FAILOVER', reason: `NOT_FAILOVER_SAFE:${cls}`, blockedBy: last.attemptId };
  }
  // CANCELED / VOIDED / FAILED proven by inquiry: nothing was charged, the payer or ops asked for another try
  return { kind: 'ALLOW_NEW_ATTEMPT', reason: 'PRIOR_ATTEMPTS_CONFIRMED_EMPTY', excludeProviderAccountIds: [] };
}

/** The key a same-provider retry must carry: the failed attempt's own key, and never a different key for the same operation. */
export function retryKeyFor(history: readonly AttemptView[], providerAccountId: string): string | undefined {
  for (let i = history.length - 1; i >= 0; i--) if (history[i]!.providerAccountId === providerAccountId) return history[i]!.idempotencyKey;
  return undefined;
}
