import { describe, expect, it } from 'vitest';
import { approvedTargets, attemptProvablyDidNothing, decideNextAttempt, FAILURE_CLASSES, NO_FAILOVER_POLICY, retryKeyFor, validateFailoverPolicy, type ApprovedFailoverPolicy, type AttemptView, type FailureClass } from '../src';

const POLICY: ApprovedFailoverPolicy = { version: 'p1', pairs: [{ from: 'A', to: 'B', country: 'EG', method: 'card' }] };
const EG = { policy: POLICY, scope: { country: 'EG', method: 'card' } };

const att = (o: Partial<AttemptView> & { n: number }): AttemptView => ({ attemptId: `a${o.n}`, providerId: 'p', providerAccountId: 'A', status: 'FAILED', idempotencyKey: `pay:p1:${o.n}`, ...o });

describe('payment-level failover guard (no duplicate charge)', () => {
  it('first attempt is allowed with nothing excluded', () => {
    expect(decideNextAttempt([], 'A')).toMatchObject({ kind: 'ALLOW_NEW_ATTEMPT', reason: 'FIRST_ATTEMPT' });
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
    const h = [att({ n: 1, failureClass: 'UNKNOWN', resolvedByInquiry: true })];
    expect(decideNextAttempt(h, 'B', EG).kind).toBe('ALLOW_NEW_ATTEMPT');
    expect(decideNextAttempt(h, 'B').kind).toBe('NO_FAILOVER'); // proven empty still needs an approved pair to change provider
    expect(decideNextAttempt(h, 'A').kind).toBe('ALLOW_NEW_ATTEMPT'); // the same provider needs none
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
  it('failover only for provably-not-submitted classes AND an approved pair; the default policy approves nothing', () => {
    for (const c of FAILURE_CLASSES) {
      const v = decideNextAttempt([att({ n: 1, failureClass: c })], 'B', EG);
      const allowed = c === 'DEFINITIVE' || c === 'PROVIDER_UNAVAILABLE';
      expect(v.kind === 'ALLOW_NEW_ATTEMPT').toBe(allowed);
      if (allowed) expect(v.allowedProviderAccountIds).toEqual(['B']);
      expect(decideNextAttempt([att({ n: 1, failureClass: c })], 'B').kind === 'ALLOW_NEW_ATTEMPT').toBe(false); // no policy
      expect(decideNextAttempt([att({ n: 1, failureClass: c })], 'B', { policy: NO_FAILOVER_POLICY, scope: EG.scope }).kind === 'ALLOW_NEW_ATTEMPT').toBe(false);
    }
  });
  it('approved pairs are scoped: other country, other method, reverse direction, unlisted target and already-tried accounts are refused', () => {
    const h = [att({ n: 1, failureClass: 'PROVIDER_UNAVAILABLE' })];
    expect(decideNextAttempt(h, 'B', { policy: POLICY, scope: { country: 'SA', method: 'card' } }).reason).toBe('FAILOVER_NOT_APPROVED:PROVIDER_UNAVAILABLE');
    expect(decideNextAttempt(h, 'B', { policy: POLICY, scope: { country: 'EG', method: 'wallet' } }).kind).toBe('NO_FAILOVER');
    expect(decideNextAttempt(h, 'C', EG)).toMatchObject({ kind: 'NO_FAILOVER', reason: 'WANTED_PROVIDER_NOT_AN_APPROVED_PAIR', allowedProviderAccountIds: ['B'] });
    expect(decideNextAttempt([att({ n: 1, providerAccountId: 'B', failureClass: 'PROVIDER_UNAVAILABLE' })], 'A', EG).kind).toBe('NO_FAILOVER'); // reverse not approved
    const loop: ApprovedFailoverPolicy = { version: 'p', pairs: [{ from: 'A', to: 'B' }, { from: 'B', to: 'A' }] };
    const h2 = [att({ n: 1, failureClass: 'DEFINITIVE' }), att({ n: 2, providerAccountId: 'B', failureClass: 'DEFINITIVE' })];
    expect(decideNextAttempt(h2, 'A', { policy: loop }).kind).toBe('NO_FAILOVER'); // never ping-pong to an account already tried
  });
  it('RETRYABLE fails over only when the pair lists it explicitly', () => {
    const h = [att({ n: 1, failureClass: 'RETRYABLE' })];
    expect(decideNextAttempt(h, 'B', EG).kind).toBe('NO_FAILOVER');
    const opt: ApprovedFailoverPolicy = { version: 'p2', pairs: [{ from: 'A', to: 'B', onClasses: ['RETRYABLE'] }] };
    expect(decideNextAttempt(h, 'B', { policy: opt }).kind).toBe('ALLOW_NEW_ATTEMPT');
  });
  it('a policy cannot approve UNKNOWN, PENDING or any may-have-charged class; an invalid policy approves nothing', () => {
    const bad = { version: 'x', pairs: [{ from: 'A', to: 'B', onClasses: ['UNKNOWN'] }] } as unknown as ApprovedFailoverPolicy;
    expect(validateFailoverPolicy(bad).join()).toContain('cannot be approved');
    expect(approvedTargets(bad, 'A', {}, 'UNKNOWN')).toEqual([]); expect(approvedTargets(bad, 'A', {}, 'DEFINITIVE')).toEqual([]);
    expect(validateFailoverPolicy({ version: 'x', pairs: [{ from: 'A', to: 'A' }] }).join()).toContain('itself');
    expect(validateFailoverPolicy({ version: 'x', pairs: [{ from: 'A', to: 'B' }, { from: 'A', to: 'B' }] }).join()).toContain('duplicate');
    expect(validateFailoverPolicy(POLICY)).toEqual([]); expect(validateFailoverPolicy(NO_FAILOVER_POLICY)).toEqual([]);
    // even with a hand-built policy, an UNKNOWN attempt is never moved
    expect(decideNextAttempt([att({ n: 1, status: 'UNKNOWN', failureClass: 'UNKNOWN' })], 'B', { policy: { version: 'x', pairs: [{ from: 'A', to: 'B' }] } }).kind).toBe('RECONCILE');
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
  function run(order: string[], behaviour: Record<string, Behaviour>, rounds: number, policy: ApprovedFailoverPolicy = POLICY) {
    const history: AttemptView[] = []; const charged = new Set<string>(); const sent: string[] = []; const keysSeen = new Map<string, Set<string>>();
    for (let r = 0; r < rounds; r++) {
      let pick: { acct: string; key: string } | undefined; let blocked = false;
      for (const cand of order) {
        const v = decideNextAttempt(history, cand, { policy, scope: { country: 'EG', method: 'card' } });
        if (v.kind === 'WAIT_IN_FLIGHT' || v.kind === 'RECONCILE' || v.kind === 'ALREADY_PAID') { blocked = true; break; }
        if (v.kind === 'RETRY_SAME_PROVIDER') { pick = { acct: history[history.length - 1]!.providerAccountId, key: v.idempotencyKey! }; break; }
        if (v.kind === 'ALLOW_NEW_ATTEMPT') { pick = { acct: cand, key: `pay:p1:${history.length + 1}` }; break; }
      }
      if (blocked || !pick) continue;
      const { acct, key } = pick; sent.push(acct); (keysSeen.get(acct) ?? keysSeen.set(acct, new Set()).get(acct)!).add(key);
      let retryCount = 0; if (history.length && history[history.length - 1]!.idempotencyKey === key) retryCount = (history.pop()!.retryCount ?? 0) + 1; // a same-key retry replaces the failed attempt record
      const b = behaviour[acct]!; const base = { attemptId: `a${history.length + 1}`, providerId: acct, providerAccountId: acct, idempotencyKey: key, retryCount };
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
  it('A unavailable (not sent) and A>B approved: B is tried once and charges once; later rounds do nothing', () => {
    const r = run(['A', 'B'], { A: 'UNAVAILABLE', B: 'OK' }, 10);
    expect(r.sent.at(-1)).toBe('B'); expect(r.sent.filter((x) => x === 'B')).toHaveLength(1); expect([...r.charged]).toHaveLength(1);
  });
  it('A unavailable but NO policy (default): B is never used, nothing charged', () => {
    const r = run(['A', 'B'], { A: 'UNAVAILABLE', B: 'OK' }, 10, NO_FAILOVER_POLICY);
    expect(r.sent).not.toContain('B'); expect(r.charged.size).toBe(0);
  });
  it('A unavailable: A is retried with the SAME key within the budget, then B (approved) once', () => {
    const r = run(['A', 'B'], { A: 'UNAVAILABLE', B: 'OK' }, 10);
    expect(r.sent).toEqual(['A', 'A', 'A', 'B']); expect(r.keysSeen.get('A')!.size).toBe(1); expect([...r.charged]).toHaveLength(1);
  });
  it('A rate limited: only A is retried (same key, bounded), B is never used for a RETRYABLE failure', () => {
    const r = run(['A', 'B'], { A: 'RATE_LIMITED', B: 'OK' }, 12);
    expect(r.sent).toEqual(['A', 'A', 'A']); expect(r.keysSeen.get('A')!.size).toBe(1); expect(r.charged.size).toBe(0);
  });
  it('both unavailable: no charge, bounded attempts', () => {
    const r = run(['A', 'B'], { A: 'UNAVAILABLE', B: 'UNAVAILABLE' }, 10, { version: 'p', pairs: [{ from: 'A', to: 'B' }, { from: 'B', to: 'A' }] });
    expect(r.charged.size).toBe(0); expect(r.sent.length).toBeLessThanOrEqual(6); // 2 retries each + one hop, never a loop
  });
});
