import { describe, expect, it } from 'vitest';
import { classifyHttpStatus, FAILURE_POLICY, mayFailover } from '../src';

/** W65 decision (23 Dec 2026): RETRYABLE = same provider, same idempotency key, never a failover by default. Failover on it needs an explicit approved pair (failover.ts). The backend keeps a parity test. */
describe('RETRYABLE decision', () => {
  it('policy: retry the same provider, no failover, nothing charged', () => {
    expect(FAILURE_POLICY.RETRYABLE).toEqual({ mayHaveCharged: false, retrySameProvider: true, failoverAllowed: false, inquiryRequired: false });
    expect(mayFailover('RETRYABLE')).toBe(false);
  });
  it('429, 408 and 503 classify as RETRYABLE', () => { for (const st of [408, 429, 503]) expect(classifyHttpStatus(st)).toBe('RETRYABLE'); });
});
