import { describe, expect, it } from 'vitest';
import { attemptProvablyDidNothing, decideNextAttempt, FAILURE_CLASSES, retryKeyFor, type AttemptView, type FailureClass } from '../src';

const att = (o: Partial<AttemptView> & { n: number }): AttemptView => ({ attemptId: `a${o.n}`, providerId: 'p', providerAccountId: 'A', status: 'FAILED', idempotencyKey: `pay:p1:${o.n}`, ...o });

describe('payment-level failover guard (no duplicate charge)', () => {
  it('first attempt is allowed with nothing excluded', () => {
    expect(decideNextAttempt([], 'A')).toMatchObject({ kind: 'ALLOW_NEW_ATTEMPT', excludeProviderAccountIds: [] });
  });
  it('one in-flight attempt per payment: any in-flight attempt blocks every other attempt, same or other provider', () => {
    for (const status of ['SUBMITTED', 'PENDING', 'REQUIRES_ACTION'] as const) {
      expect(decideNextAttempt([att({ n: 1, status })], 'B').kind).toBe('WAIT_IN_FLIGHT');
      expect(decideNextAttempt([att({ n: 1, status })], 'A').kind).toBe('WAIT_IN_FLIGHT');
    }
  });
  it('an UNKNOWN attempt goes to reconciliation and is NEVER failed over, whatever routing prefers', () => {
    const v = decideNextAttempt([att({ n: 1, status: 'UNKNOWN', failureClass: 'UNKNOWN' })], 'B');
    expect(v.kind).toBe('RECONCILE'); expect(v.blockedBy).toBe('a1');
    expect(decideNextAttempt([att({ n: 1, status: 'UNKNOWN' })], 'A').kind).toBe('RECONCILE');
  });
  it('a FAILED attempt whose class may have charged blocks failover until an inquiry proves it empty', () => {
    for (const c of ['UNKNOWN', 'PENDING'] as FailureClass[]) expect(decideNextAttempt([att({ n: 1, failureClass: c })], 'B').kind).toBe('RECONCILE');
    expect(decideNextAttempt([att({ n: 1 })], 'B').kind).toBe('RECONCILE'); // no class is not evidence
    const proved = decideNextAttempt([att({ n: 1, failureClass: 'UNKNOWN', resolvedByInquiry: true })], 'B');
    expect(proved.kind).toBe('ALLOW_NEW_ATTEMPT');
  });
  it('an UNKNOWN anywhere in the history blocks, even when a later attempt looks clean (the guard reads the whole payment)', () => {
    const h = [att({ n: 1, status: 'UNKNOWN', failureClass: 'UNKNOWN' }), att({ n: 2, providerAccountId: 'B', failureClass: 'PROVIDER_UNAVAILABLE' })];
    expect(decideNextAttempt(h, 'C').kind).toBe('RECONCILE');
  });
  it('authorized or captured: a new attempt would double-charge', () => {
    expect(decideNextAttempt([att({ n: 1, status: 'CAPTURED' })], 'B').kind).toBe('ALREADY_PAID');
    expect(decideNextAttempt([att({ n: 1, status: 'AUTHORIZED' })], 'A').kind).toBe('ALREADY_PAID');
    expect(decideNextAttempt([att({ n: 1, failureClass: 'DEFINITIVE' }), att({ n: 2, providerAccountId: 'B', status: 'CAPTURED' })], 'C').kind).toBe('ALREADY_PAID');
  });
  it('failover only for provably-not-submitted classes, and the failed account is excluded from the next choice', () => {
    for (const c of FAILURE_CLASSES) {
      const v = decideNextAttempt([att({ n: 1, failureClass: c })], 'B');
      const allowed = c === 'DEFINITIVE' || c === 'PROVIDER_UNAVAILABLE';
      expect(v.kind === 'ALLOW_NEW_ATTEMPT').toBe(allowed);
      if (allowed) expect(v.excludeProviderAccountIds).toContain('A');
    }
  });
  it('same-provider retry reuses the failed attempt key (never a new key), and RETRYABLE never fails over', () => {
    const h = [att({ n: 1, failureClass: 'RETRYABLE' })];
    expect(decideNextAttempt(h, 'A')).toMatchObject({ kind: 'RETRY_SAME_PROVIDER', idempotencyKey: 'pay:p1:1' });
    expect(decideNextAttempt(h, 'B').kind).toBe('NO_FAILOVER');
    expect(retryKeyFor(h, 'A')).toBe('pay:p1:1'); expect(retryKeyFor(h, 'B')).toBeUndefined();
  });
  it('a never-submitted attempt is retried with its own key so a lost request cannot become two charges', () => {
    expect(decideNextAttempt([att({ n: 1, status: 'CREATED' })], 'A')).toMatchObject({ kind: 'RETRY_SAME_PROVIDER', idempotencyKey: 'pay:p1:1' });
  });
  it('business rejections, payer cancel and auth challenges are not failover reasons', () => {
    for (const c of ['BUSINESS_REJECTION', 'CUSTOMER_CANCEL', 'AUTH_REQUIRED'] as FailureClass[]) expect(decideNextAttempt([att({ n: 1, failureClass: c })], 'B').kind).toBe('NO_FAILOVER');
  });
  it('provably-did-nothing is false for anything that could hold money', () => {
    expect(attemptProvablyDidNothing(att({ n: 1, status: 'UNKNOWN' }))).toBe(false);
    expect(attemptProvablyDidNothing(att({ n: 1, status: 'CAPTURED' }))).toBe(false);
    expect(attemptProvablyDidNothing(att({ n: 1, status: 'CANCELED' }))).toBe(true);
  });
});

/** Failure simulation: a toy orchestrator driven only by decideNextAttempt, with providers that time out after submit, refuse connection, or succeed. Counts real "charges". */
describe('simulated orchestration: provider switching, timeouts and retries never double-charge', () => {
  type Behaviour = 'OK' | 'TIMEOUT_AFTER_CHARGE' | 'UNAVAILABLE' | 'RATE_LIMITED';
  function run(order: string[], behaviour: Record<string, Behaviour>, rounds: number) {
    const history: AttemptView[] = []; const charged = new Set<string>(); const sent: string[] = []; const keysSeen = new Map<string, Set<string>>();
    for (let r = 0; r < rounds; r++) {
      const wanted = order.find((a) => !history.some((h) => h.providerAccountId === a && h.failureClass === 'PROVIDER_UNAVAILABLE')) ?? order[0]!;
      const v = decideNextAttempt(history, wanted);
      if (v.kind !== 'ALLOW_NEW_ATTEMPT' && v.kind !== 'RETRY_SAME_PROVIDER') continue;
      const acct = v.kind === 'RETRY_SAME_PROVIDER' ? history[history.length - 1]!.providerAccountId : order.find((a) => !(v.excludeProviderAccountIds ?? []).includes(a));
      if (!acct) continue;
      const key = v.idempotencyKey ?? `pay:p1:${history.length + 1}`;
      sent.push(acct); (keysSeen.get(acct) ?? keysSeen.set(acct, new Set()).get(acct)!).add(key);
      const prev = v.kind === 'RETRY_SAME_PROVIDER' ? history.pop()! : undefined; void prev;
      const b = behaviour[acct]!;
      const base = { attemptId: `a${history.length + 1}`, providerId: acct, providerAccountId: acct, idempotencyKey: key };
      if (b === 'OK') { charged.add(`${acct}:${key}`); history.push({ ...base, status: 'CAPTURED' }); }
      else if (b === 'TIMEOUT_AFTER_CHARGE') { charged.add(`${acct}:${key}`); history.push({ ...base, status: 'UNKNOWN', failureClass: 'UNKNOWN' }); }
      else if (b === 'UNAVAILABLE') history.push({ ...base, status: 'FAILED', failureClass: 'PROVIDER_UNAVAILABLE' });
      else history.push({ ...base, status: 'FAILED', failureClass: 'RETRYABLE' });
    }
    return { history, charged, sent, keysSeen };
  }
  it('timeout after charge on A: B is never called, however many times the order is retried', () => {
    const r = run(['A', 'B'], { A: 'TIMEOUT_AFTER_CHARGE', B: 'OK' }, 10);
    expect(r.sent).toEqual(['A']); expect([...r.charged]).toHaveLength(1); expect(r.history.at(-1)!.status).toBe('UNKNOWN');
  });
  it('A unavailable (not sent): B is tried once and charges once; later retries do nothing', () => {
    const r = run(['A', 'B'], { A: 'UNAVAILABLE', B: 'OK' }, 10);
    expect(r.sent).toEqual(['A', 'B']); expect([...r.charged]).toHaveLength(1);
  });
  it('A rate limited: only A is retried (same key), B is never used for a RETRYABLE failure', () => {
    const r = run(['A', 'B'], { A: 'RATE_LIMITED', B: 'OK' }, 6);
    expect(r.sent.every((x) => x === 'A')).toBe(true); expect(r.keysSeen.get('A')!.size).toBe(1); expect(r.charged.size).toBe(0);
  });
  it('both unavailable then nothing left: no charge, no unbounded loop', () => {
    const r = run(['A', 'B'], { A: 'UNAVAILABLE', B: 'UNAVAILABLE' }, 10);
    expect(r.charged.size).toBe(0); expect(r.sent.length).toBeLessThanOrEqual(3);
  });
});
