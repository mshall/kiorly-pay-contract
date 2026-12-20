import { describe, expect, it } from 'vitest';
import * as V from '../src/psp-vendors';
import { duplicate, fawryWebhook, outOfOrder, paymobWebhook, stripeWebhook, tamper } from '../src/testkit';

const PAYMOB_HMAC = 'test_only_paymob_hmac_secret';
const FAWRY_KEY = 'test_only_fawry_secure_key';
const STRIPE_WHSEC = 'test_only_whsec_0123456789';

describe('vendor wire formats: single home, 0.2.0 names kept', () => {
  it('still exports every 0.2.0 symbol (consumers re-export without code changes)', () => {
    for (const n of ['fawryCheckoutUrl', 'fawryCallbackSignature', 'verifyFawryCallback', 'parseFawryCallback', 'fawryStatusUrl', 'fawryRefundBody', 'PAYMOB_HMAC_FIELDS', 'paymobHmacString', 'paymobHmac', 'verifyPaymobHmac', 'paymobAuth', 'paymobIntentionBody', 'parsePaymobIntention', 'parsePaymobCallback', 'paymobRefundBody', 'paymobTransactionIdFromInquiry'])
      expect(typeof (V as Record<string, unknown>)[n], n).not.toBe('undefined');
  });
  it('adds the platform-only functions (capture, void, inquiry, Fawry token charge, Stripe)', () => {
    for (const n of ['paymobCaptureBody', 'paymobVoidBody', 'paymobInquiryBody', 'parsePaymobInquiry', 'paymobCardFacts', 'fawryChargeBody', 'parseFawryCharge', 'parseFawryStatus', 'verifyStripeSignature', 'stripeCheckoutForm', 'parseStripeEvent', 'parseStripeStatus', 'stripeKeyMode', 'cardFingerprint'])
      expect(typeof (V as Record<string, unknown>)[n], n).toBe('function');
  });
});

describe('Paymob', () => {
  it('verifies the processed callback HMAC from the query and identifies the payment by the SIGNED order id only', () => {
    const w = paymobWebhook(PAYMOB_HMAC, { transactionId: 9001, orderId: 777, amountMinor: 15000, success: true });
    const obj = JSON.parse(w.rawBody).obj;
    expect(V.verifyPaymobHmac(PAYMOB_HMAC, obj, String(w.query!.hmac))).toBe(true);
    expect(V.verifyPaymobHmac('other', obj, String(w.query!.hmac))).toBe(false);
    expect(V.verifyPaymobHmac(PAYMOB_HMAC, { ...obj, amount_cents: 15001 }, String(w.query!.hmac))).toBe(false);
    const e = V.parsePaymobCallback(w.rawBody)!;
    expect(e).toMatchObject({ type: 'payment.captured', pspRef: '777', orderRef: '777', amountMinor: 15000, currency: 'EGP', eventId: 'paymob_9001' });
    expect(e.paymentId).toBeUndefined(); // merchant_order_id is unsigned: never trusted (breaking vs 0.2.0, see CHANGELOG)
  });
  it('maps auth, refund, failed refund, void and pending', () => {
    expect(V.parsePaymobCallback(paymobWebhook(PAYMOB_HMAC, { transactionId: 1, orderId: 2, amountMinor: 100, success: true, isAuth: true }).rawBody)?.type).toBe('payment.authorized');
    expect(V.parsePaymobCallback(paymobWebhook(PAYMOB_HMAC, { transactionId: 3, orderId: 2, amountMinor: 50, success: true, isRefunded: true }).rawBody)).toMatchObject({ type: 'refund.settled', refundRef: '3', eventId: 'paymob_3_refund' });
    expect(V.parsePaymobCallback(paymobWebhook(PAYMOB_HMAC, { transactionId: 4, orderId: 2, amountMinor: 50, success: false, isRefunded: true }).rawBody)?.type).toBe('refund.failed');
    expect(V.parsePaymobCallback(paymobWebhook(PAYMOB_HMAC, { transactionId: 5, orderId: 2, amountMinor: 100, success: true, isVoided: true }).rawBody)?.type).toBe('payment.voided');
    expect(V.parsePaymobCallback(paymobWebhook(PAYMOB_HMAC, { transactionId: 6, orderId: 2, amountMinor: 100, success: false, pending: true }).rawBody)).toBeNull();
  });
  it('inquiry: partial refund and the original transaction id behind a refund', () => {
    expect(V.parsePaymobInquiry({ id: 1, amount_cents: 1000, refunded_amount_cents: 400, success: true, is_refunded: true, order: { id: 9 } }).state).toBe('PARTIALLY_REFUNDED');
    expect(V.paymobTransactionIdFromInquiry({ id: 55, has_parent_transaction: true, parent_transaction: 44 })).toBe('44');
  });
});

describe('Fawry', () => {
  it('verifies messageSignature, refuses tampering, parses exact amounts (no float rounding)', () => {
    const w = fawryWebhook(FAWRY_KEY, { fawryRefNumber: '9990001', merchantRefNumber: 'pay_1', amountMinor: 15010, orderStatus: 'PAID' });
    const b = V.verifyFawryCallback(FAWRY_KEY, w.rawBody); expect(b).not.toBeNull();
    expect(V.verifyFawryCallback(FAWRY_KEY, tamper(w).rawBody)).toBeNull(); expect(V.verifyFawryCallback('other', w.rawBody)).toBeNull();
    expect(V.parseFawryCallback(b)).toMatchObject({ type: 'payment.captured', amountMinor: 15010, paymentId: 'pay_1', currency: 'EGP' });
  });
  it('a partial refund takes the refundAmount only when it is <= the signed payment amount; never guessed', () => {
    const ok = JSON.parse(fawryWebhook(FAWRY_KEY, { fawryRefNumber: '1', merchantRefNumber: 'p', amountMinor: 10000, orderStatus: 'PARTIAL_REFUNDED', refundAmountMinor: 2500 }).rawBody);
    expect(V.parseFawryCallback(ok)).toMatchObject({ type: 'refund.settled', amountMinor: 2500, eventId: 'fawry_1_PARTIAL_REFUNDED_2500' });
    expect(V.parseFawryCallback({ ...ok, refundAmount: 'abc' })).toBeNull();
    expect(V.parseFawryCallback({ ...ok, paymentAmount: 100.001 })).toBeNull();
  });
  it('refund and status signatures use exact 2-decimal strings', () => {
    const r = V.fawryRefundBody({ merchantCode: 'M', secureKey: FAWRY_KEY, fawryRefNumber: 'F1', amountMinor: 29 }); expect(r.refundAmount).toBe(0.29);
    expect(V.fawryStatusUrl('https://atfawry.fawrystaging.com/', 'M', FAWRY_KEY, 'pay 1')).toMatch(/^https:\/\/atfawry\.fawrystaging\.com\/ECommerceWeb\/Fawry\/payments\/status\/v2\?merchantCode=M&merchantRefNumber=pay%201&signature=[0-9a-f]{64}$/);
  });
});

describe('Stripe', () => {
  const t = 1764756000;
  const ev = { id: 'evt_1', type: 'checkout.session.completed', created: t, object: { id: 'cs_1', payment_status: 'paid', amount_total: 2500, currency: 'usd', client_reference_id: 'pay_9', metadata: { kiorly_payment_id: 'pay_9' } } };
  it('verifies Stripe-Signature within tolerance, with rotation, and refuses stale or tampered bodies', () => {
    const w = stripeWebhook(STRIPE_WHSEC, ev); const header = String(w.headers['stripe-signature']);
    expect(V.verifyStripeSignature({ secret: STRIPE_WHSEC, rawBody: w.rawBody, header, nowSeconds: t + 10 })).toBe(true);
    expect(V.verifyStripeSignature({ secret: STRIPE_WHSEC, rawBody: w.rawBody, header, nowSeconds: t + 301 })).toBe(false);
    expect(V.verifyStripeSignature({ secret: STRIPE_WHSEC, rawBody: tamper(w).rawBody, header, nowSeconds: t })).toBe(false);
    const rotated = `${header},v1=${'0'.repeat(64)}`; expect(V.verifyStripeSignature({ secret: STRIPE_WHSEC, rawBody: w.rawBody, header: rotated, nowSeconds: t })).toBe(true);
    expect(V.parseStripeEvent(w.rawBody)).toMatchObject({ type: 'payment.captured', amountMinor: 2500, currency: 'USD', paymentId: 'pay_9', eventId: 'stripe_evt_1' });
    const nw = stripeWebhook(STRIPE_WHSEC, { ...ev, object: { ...ev.object, client_reference_id: undefined, metadata: { kiorly_payment_id: 'pay_9' } } });
    expect(V.parseStripeEvent(nw.rawBody)).toMatchObject({ paymentId: 'pay_9' });
  });
  it('maps disputes and test/live key prefixes', () => {
    const d = V.parseStripeEvent(JSON.stringify({ id: 'evt_2', type: 'charge.dispute.created', created: t, data: { object: { id: 'dp_1', payment_intent: 'pi_1', amount: 2500, reason: 'fraudulent', evidence_details: { due_by: t + 86400 } } } }));
    expect(d).toMatchObject({ type: 'dispute.opened', pspRef: 'pi_1', dispute: { ref: 'dp_1', reasonCode: 'fraudulent' } });
    expect(V.stripeKeyMode('sk_test_x')).toBe('test'); expect(V.stripeKeyMode('rk_live_x')).toBe('live'); expect(V.stripeKeyMode('pk_test_x')).toBe('unknown');
  });
});

describe('simulator helpers', () => {
  it('duplicates keep the body; out-of-order is deterministic and actually reorders', () => {
    const w = fawryWebhook(FAWRY_KEY, { fawryRefNumber: '1', merchantRefNumber: 'p', amountMinor: 100, orderStatus: 'PAID' });
    const [a, b] = duplicate(w); expect(a!.rawBody).toBe(b!.rawBody);
    const xs = [1, 2, 3, 4, 5]; expect(outOfOrder(xs)).toEqual(outOfOrder(xs)); expect(outOfOrder(xs)).not.toEqual(xs); expect([...outOfOrder(xs)].sort()).toEqual(xs);
  });
});
