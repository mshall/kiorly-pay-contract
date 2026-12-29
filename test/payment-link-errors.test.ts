import { describe, expect, it } from 'vitest';
import { PAY_ERROR_CODES, classifyPayError, type CreatePaymentLinkRequest, type PaymentLinkView } from '../src/client';
import { PAY_CONTRACT_VERSION } from '../src/version';

describe('AH-C1 2.2.0: payment link payer fields and error classification', () => {
  it('is 2.2.0 and the new request and view fields are optional (a 2.1.0 caller still type-checks)', () => {
    expect(PAY_CONTRACT_VERSION).toMatch(/^2\.(?:[2-9]|\d{2,})\.\d+$/); // 2.2.0 or any later 2.x (additive)
    const old: CreatePaymentLinkRequest = { merchantRef: { orgId: 'org_1' } as never, subject: { type: 'X', id: '1' }, amount: { amountMinor: 100, currency: 'EGP' } };
    const bound: CreatePaymentLinkRequest = { ...old, payer: { sub: 'sub_a' }, exclusive: true };
    const view = { id: 'l', url: 'u', qr: { kind: 'LINK', content: 'c' }, expiresAt: 'e', status: 'ACTIVE', amount: old.amount, subject: old.subject, paymentId: '', intentId: 'pay_1', payer: { sub: 'sub_a', state: 'BOUND' }, replayed: true } satisfies PaymentLinkView;
    expect(bound.payer!.sub).toBe('sub_a'); expect(view.replayed).toBe(true);
  });

  it.each([
    [503, 'PAY_OWNER_UNAVAILABLE', 'RETRY_SAME_KEY'], [502, undefined, 'RETRY_SAME_KEY'], [500, 'INTERNAL', 'RETRY_SAME_KEY'], [429, undefined, 'RETRY_SAME_KEY'],
    [409, 'LINK_PAYER_CONFLICT', 'CONFLICT'], [409, 'LINK_SUBJECT_BUSY', 'CONFLICT'], [409, 'PAY_CLAIM_CONFLICT', 'CONFLICT'], [409, 'SOMETHING_NEW', 'CONFLICT'],
    [404, 'FEATURE_DISABLED', 'FAIL_CLOSED'], [404, 'PAY_CLAIM_NOT_FOUND', 'FAIL_CLOSED'], [404, 'PAYMENT_NOT_FOUND', 'FAIL_CLOSED'], [404, 'LINK_NOT_FOUND', 'FAIL_CLOSED'], [409, 'PAYMENT_STATE_UNKNOWN', 'FAIL_CLOSED'], [404, undefined, 'FAIL_CLOSED'],
    [409, 'IDEMPOTENCY_KEY_REUSED', 'STOP'], [403, 'NOT_AUTHORIZED', 'STOP'], [400, 'INVALID_AMOUNT', 'STOP'], [400, undefined, 'STOP'],
  ] as const)('%s %s -> %s', (status, code, verdict) => { expect(classifyPayError(status, code)).toBe(verdict); });

  it('never classifies a conflict or a missing payment as retryable or fine, and every listed code has a verdict', () => {
    for (const c of PAY_ERROR_CODES) expect(['RETRY_SAME_KEY', 'CONFLICT', 'FAIL_CLOSED', 'STOP']).toContain(classifyPayError(409, c));
    expect(classifyPayError(409, 'LINK_PAYER_CONFLICT')).not.toBe('RETRY_SAME_KEY');
    expect(classifyPayError(404, 'PAY_CLAIM_NOT_FOUND')).not.toBe('RETRY_SAME_KEY');
  });
});
