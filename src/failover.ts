/**
 * Payment-level failover guard (safety case, W65). `mayFailover(class)` in failure.ts judges ONE failure; money safety is a property of the WHOLE payment:
 * a payment must never be sent to a second provider while any earlier attempt may still hold, or may later produce, a charge.
 *
 * Pure and storage-free: the orchestration core passes the attempt history it already persists and acts on the verdict. Rules, in order:
 *   1. Another attempt of this payment is in flight (SUBMITTED, PENDING, REQUIRES_ACTION): WAIT_IN_FLIGHT. One in-flight attempt per payment.
 *   2. An attempt is UNKNOWN, or FAILED with a class that may have charged and no inquiry proved otherwise: RECONCILE. Never another provider, never a blind retry.
 *   3. An attempt is AUTHORIZED or CAPTURED: ALREADY_PAID. A new attempt would be a duplicate charge.
 *   4. Otherwise: the same provider with the SAME key when the last failure allows a same-provider retry; another provider ONLY through an APPROVED failover
 *      pair (see ApprovedFailoverPolicy), only after every earlier attempt provably did nothing. No policy (the default) means no failover, ever.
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
  /** Same-key resends already made to this provider for this attempt (0 or absent = none). */
  retryCount?: number;
}

/**
 * Approved failover policy (data, maker-checker in the control plane). Default = NO_FAILOVER_POLICY. A pair says: for this country and method, a payment whose attempt on `from`
 * failed with one of `onClasses` MAY be sent to `to`. Only classes that prove the provider did nothing can be listed; UNKNOWN, PENDING and every may-have-charged class are rejected by
 * validateFailoverPolicy and ignored by decideNextAttempt even if present. RETRYABLE (rate limit) is not in the default class list: listing it is an explicit approval.
 */
export const FAILOVER_ELIGIBLE_CLASSES = ['DEFINITIVE', 'PROVIDER_UNAVAILABLE', 'RETRYABLE'] as const;
export type FailoverEligibleClass = (typeof FAILOVER_ELIGIBLE_CLASSES)[number];
export const DEFAULT_FAILOVER_CLASSES: readonly FailoverEligibleClass[] = ['DEFINITIVE', 'PROVIDER_UNAVAILABLE'];
export interface FailoverPair { from: string; to: string; /** ISO country; omitted = any. */ country?: string; /** Method family; omitted = any. */ method?: string; onClasses?: FailoverEligibleClass[] }
export interface ApprovedFailoverPolicy { version: string; pairs: FailoverPair[] }
export const NO_FAILOVER_POLICY: ApprovedFailoverPolicy = Object.freeze({ version: 'none', pairs: Object.freeze([]) as unknown as FailoverPair[] });
export interface FailoverScope { country?: string; method?: string }

/** Problems with a policy document; empty = valid. Rejects self-pairs, duplicates, and any class that could mean "the provider may have acted". */
export function validateFailoverPolicy(p: ApprovedFailoverPolicy): string[] {
  const e: string[] = []; const seen = new Set<string>();
  if (!p || typeof p.version !== 'string' || !p.version) e.push('version is required');
  (p?.pairs ?? []).forEach((x, i) => {
    const w = `pairs/${i}`;
    if (!x.from || !x.to) e.push(`${w}: from and to are required`);
    if (x.from === x.to) e.push(`${w}: a provider cannot fail over to itself`);
    for (const c of x.onClasses ?? []) if (!(FAILOVER_ELIGIBLE_CLASSES as readonly string[]).includes(c)) e.push(`${w}: class ${c} cannot be approved for failover (the provider may have acted)`);
    if (x.onClasses && x.onClasses.length === 0) e.push(`${w}: onClasses is empty`);
    const k = `${x.from}>${x.to}|${x.country ?? '*'}|${x.method ?? '*'}`; if (seen.has(k)) e.push(`${w}: duplicate pair ${k}`); seen.add(k);
  });
  return e;
}
/** Accounts a payment may move to from `from` for this scope and failure class under the policy. Never contains UNKNOWN-class moves. */
export function approvedTargets(policy: ApprovedFailoverPolicy | undefined, from: string, scope: FailoverScope, cls: FailureClass): string[] {
  if (!policy || !(FAILOVER_ELIGIBLE_CLASSES as readonly string[]).includes(cls)) return [];
  if (validateFailoverPolicy(policy).length) return []; // an invalid document approves nothing
  return policy.pairs.filter((x) => x.from === from && (x.country === undefined || x.country === scope.country) && (x.method === undefined || x.method === scope.method) && ((x.onClasses ?? DEFAULT_FAILOVER_CLASSES) as readonly string[]).includes(cls)).map((x) => x.to);
}

export type AttemptVerdictKind = 'ALLOW_NEW_ATTEMPT' | 'RETRY_SAME_PROVIDER' | 'WAIT_IN_FLIGHT' | 'RECONCILE' | 'ALREADY_PAID' | 'NO_FAILOVER';
export interface AttemptVerdict {
  kind: AttemptVerdictKind;
  /** Stable machine reason for audit and metrics. */
  reason: string;
  /** For RETRY_SAME_PROVIDER: the exact key to resend (never a fresh one). */
  idempotencyKey?: string;
  /** For RECONCILE, WAIT_IN_FLIGHT, NO_FAILOVER: the attempt that blocks. */
  blockedBy?: string;
  /** For ALLOW_NEW_ATTEMPT on another provider: the ONLY accounts the new attempt may use (approved pairs, minus accounts already tried). First attempt: undefined (routing decides). */
  allowedProviderAccountIds?: string[];
}
export interface DecideOptions { policy?: ApprovedFailoverPolicy; scope?: FailoverScope; /** Same-provider resends allowed per attempt before the payment may move on (default 2). */ maxSameProviderRetries?: number }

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
 * Decide what may happen next for a payment. `history` is every attempt of the payment in order (oldest first); `wantedProviderAccountId` is the account routing prefers now.
 * Moving to a different account than the last attempt's needs an approved pair; the verdict lists the accounts the policy allows.
 */
export function decideNextAttempt(history: readonly AttemptView[], wantedProviderAccountId: string, opts: DecideOptions = {}): AttemptVerdict {
  for (const a of history) if (IN_FLIGHT.has(a.status)) return { kind: 'WAIT_IN_FLIGHT', reason: 'ATTEMPT_IN_FLIGHT', blockedBy: a.attemptId };
  for (const a of history) if (a.status === 'AUTHORIZED' || a.status === 'CAPTURED') return { kind: 'ALREADY_PAID', reason: `ATTEMPT_${a.status}`, blockedBy: a.attemptId };
  for (const a of history) {
    if (a.status === 'UNKNOWN') return { kind: 'RECONCILE', reason: 'ATTEMPT_UNKNOWN', blockedBy: a.attemptId };
    if (a.status === 'FAILED' && !attemptProvablyDidNothing(a)) return { kind: 'RECONCILE', reason: a.failureClass ? `FAILED_MAY_HAVE_CHARGED:${a.failureClass}` : 'FAILED_WITHOUT_CLASS', blockedBy: a.attemptId };
  }
  const last = history[history.length - 1];
  if (!last) return { kind: 'ALLOW_NEW_ATTEMPT', reason: 'FIRST_ATTEMPT' };
  if (last.status === 'CREATED') return { kind: 'RETRY_SAME_PROVIDER', reason: 'NEVER_SUBMITTED', idempotencyKey: last.idempotencyKey }; // reuse the key: if it did leave, the provider dedupes
  const tried = new Set(history.map((h) => h.providerAccountId));
  const scope = opts.scope ?? {};
  const move = (cls: FailureClass | undefined, reason: string): AttemptVerdict => {
    const targets = approvedTargets(opts.policy, last.providerAccountId, scope, cls ?? 'DEFINITIVE').filter((t) => !tried.has(t));
    if (!targets.length) return { kind: 'NO_FAILOVER', reason: cls ? `FAILOVER_NOT_APPROVED:${cls}` : 'FAILOVER_NOT_APPROVED', blockedBy: last.attemptId };
    if (!targets.includes(wantedProviderAccountId)) return { kind: 'NO_FAILOVER', reason: 'WANTED_PROVIDER_NOT_AN_APPROVED_PAIR', blockedBy: last.attemptId, allowedProviderAccountIds: targets };
    return { kind: 'ALLOW_NEW_ATTEMPT', reason, allowedProviderAccountIds: targets };
  };
  const cls = last.failureClass;
  if (last.status === 'FAILED' && cls && !last.resolvedByInquiry) {
    const pol = FAILURE_POLICY[cls];
    if (pol.retrySameProvider && last.providerAccountId === wantedProviderAccountId) {
      if ((last.retryCount ?? 0) < (opts.maxSameProviderRetries ?? 2)) return { kind: 'RETRY_SAME_PROVIDER', reason: `RETRYABLE:${cls}`, idempotencyKey: last.idempotencyKey };
      return { kind: 'NO_FAILOVER', reason: `RETRY_BUDGET_EXHAUSTED:${cls}`, blockedBy: last.attemptId }; // the caller may offer other candidates, each through decideNextAttempt
    }
    if (last.providerAccountId === wantedProviderAccountId) return { kind: 'NO_FAILOVER', reason: `SAME_PROVIDER_NOT_RETRYABLE:${cls}`, blockedBy: last.attemptId };
    return move(cls, `FAILOVER:${cls}`);
  }
  // CANCELED / VOIDED / FAILED proven empty by inquiry: nothing was charged; another try is allowed on the same account, another account only through an approved pair
  if (last.providerAccountId === wantedProviderAccountId) return { kind: 'ALLOW_NEW_ATTEMPT', reason: 'PRIOR_ATTEMPTS_CONFIRMED_EMPTY' };
  return move(last.resolvedByInquiry ? undefined : cls, 'PRIOR_ATTEMPTS_CONFIRMED_EMPTY');
}

/** The key a same-provider retry must carry: the failed attempt's own key, and never a different key for the same operation. */
export function retryKeyFor(history: readonly AttemptView[], providerAccountId: string): string | undefined {
  for (let i = history.length - 1; i >= 0; i--) if (history[i]!.providerAccountId === providerAccountId) return history[i]!.idempotencyKey;
  return undefined;
}
