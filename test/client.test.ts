import { describe, expect, it } from 'vitest';
import { PAY_API_ID_PATTERN, SUBJECT_TYPE_PATTERN, createPayClient, PAY_API_ERROR_CODES, PAY_API_ERROR_CODES_BY_STATUS, fulfilmentDecision, KIORLY_PAY_API_BASE_PATH, nextPollDelayMs, onReturnFromProvider, PayApiError, planUiStep, type ControlPlaneSigner } from '../src/client';

const signerCalls: Parameters<ControlPlaneSigner>[0][] = [];
const signer: ControlPlaneSigner = (i) => { signerCalls.push(i); return { headers: { 'X-Kiorex-Product-Key': i.productKey, 'X-Kiorly-Timestamp': '1', 'X-Kiorly-Nonce': 'n', 'X-Kiorly-Signature': `sig:${i.method}:${i.path}:${i.body ?? ''}` } }; };

describe('product client SDK', () => {
  it('signs method + path (no query) + body with the injected control-plane signer, sends Idempotency-Key on POST only', async () => {
    const seen: { url: string; headers: Record<string, string>; body?: string; method: string }[] = [];
    const c = createPayClient({ baseUrl: 'https://api.kiorly.test/', productKey: 'kiorly-clinic', productSecret: 'test_only_product_secret', signer, newKey: () => 'gen-key', fetch: async (url, init) => { seen.push({ url, ...init }); return { status: 200, text: async () => JSON.stringify({ id: 'pi_1', status: 'REQUIRES_METHOD' }) }; } });
    await c.createIntent({ merchantRef: { product: 'clinic', orgId: 'org1' }, subject: { type: 'appointment', id: 'a1' }, amount: { amountMinor: 15000, currency: 'EGP' }, returnUrl: 'https://clinic.test/return' }, { idempotencyKey: 'appt-a1-deposit' });
    await c.listMethods({ orgId: 'org1', country: 'EG', currency: 'EGP', amountMinor: 15000 });
    await c.confirmIntent('pi_1', { orgId: 'org1', method: { family: 'wallet' } }, { idempotencyKey: 'appt-a1-confirm' });
    await c.getIntent('pi_1', 'org1');
    expect(seen[0]!.url).toBe(`https://api.kiorly.test${KIORLY_PAY_API_BASE_PATH}/payment-intents`);
    expect(seen[0]!.headers['Idempotency-Key']).toBe('appt-a1-deposit'); expect(seen[1]!.headers['Idempotency-Key']).toBeUndefined();
    expect(signerCalls[0]).toMatchObject({ method: 'POST', path: '/api/v1/kiorly-pay/v1/payment-intents', productKey: 'kiorly-clinic' }); expect(signerCalls[0]!.body).toBe(seen[0]!.body);
    expect(signerCalls[1]!.path).toBe('/api/v1/kiorly-pay/v1/methods'); expect(seen[1]!.url).toContain('?orgId=org1&country=EG&currency=EGP');
    expect(JSON.parse(seen[2]!.body!)).toEqual({ orgId: 'org1', method: 'wallet' }); // 1.0 object form sent as the plain family string
    expect(seen[3]!.url).toBe(`https://api.kiorly.test${KIORLY_PAY_API_BASE_PATH}/payment-intents/pi_1?orgId=org1`); expect(signerCalls[3]!.path).toBe('/api/v1/kiorly-pay/v1/payment-intents/pi_1');
  });
  it('turns the error envelope into PayApiError and refuses provider secrets in its config', async () => {
    const c = createPayClient({ baseUrl: 'https://api.kiorly.test', productKey: 'k', productSecret: 's', signer, fetch: async () => ({ status: 409, text: async () => JSON.stringify({ code: 'IDEMPOTENCY_KEY_REUSED', message: 'different body' }) }) });
    await expect(c.cancelIntent('pi_1', { orgId: 'o' }, { idempotencyKey: 'cancel-pi_1' })).rejects.toBeInstanceOf(PayApiError);
    await expect(c.cancelIntent('pi_1', { orgId: 'o' }, { idempotencyKey: 'bad key!' })).rejects.toThrow(/Idempotency-Key/);
    expect(() => createPayClient({ baseUrl: 'x', productKey: 'k', productSecret: 'sk_live_abcdefgh', signer })).toThrow(/provider secret/);
  });
  it('plans UI steps for every standard action and never treats a redirect as payment', () => {
    expect(planUiStep({ type: 'redirect', url: 'https://pay.test/x' })).toEqual({ kind: 'navigate', url: 'https://pay.test/x' });
    expect(planUiStep({ type: 'redirect', url: 'http://evil.test/x' }).kind).toBe('invalid');
    expect(planUiStep({ type: 'qr', kind: 'LINK', content: 'https://l' })).toEqual({ kind: 'show_qr', content: 'https://l', isBankAppQr: false });
    expect(planUiStep({ type: 'cash_reference', reference: '123', amountMinor: 100, currency: 'EGP', instructions: { en: 'e', ar: 'ع' } }).kind).toBe('show_reference');
    expect(planUiStep({ type: 'mobile_sdk_init', sdk: 'paymob', payload: { clientSecret: 'cs' } }).kind).toBe('start_sdk');
    expect(planUiStep({ type: 'embedded', clientSecret: 'cs', publicKey: 'sk_live_abcdefgh' }).kind).toBe('invalid');
    expect(planUiStep({ type: 'pending', pollAfterMs: 2000 })).toEqual({ kind: 'poll', afterMs: 2000 });
    expect(onReturnFromProvider().next).toBe('FETCH_INTENT_FROM_SERVER');
  });
  it('fulfils only on verified success (or an authorisation the product captures at confirmation)', () => {
    expect(fulfilmentDecision({ status: 'SUCCEEDED', captureMode: 'AUTO' })).toBe('FULFIL');
    expect(fulfilmentDecision({ status: 'AUTHORIZED', captureMode: 'MANUAL' })).toBe('FULFIL');
    expect(fulfilmentDecision({ status: 'UNKNOWN', captureMode: 'AUTO' })).toBe('WAIT'); expect(fulfilmentDecision({ status: 'PROCESSING', captureMode: 'AUTO' })).toBe('WAIT');
    expect(fulfilmentDecision({ status: 'FAILED', captureMode: 'AUTO' })).toBe('DO_NOT_FULFIL');
    expect(nextPollDelayMs(0)).toBe(2000); expect(nextPollDelayMs(20)).toBe(30000);
  });
  it('error codes mirror the served API', () => {
    expect(PAY_API_ERROR_CODES_BY_STATUS[422]).toContain('NO_ELIGIBLE_PROVIDER'); expect(PAY_API_ERROR_CODES).toContain('REFUND_EXCEEDS_CAPTURE'); expect(PAY_API_ERROR_CODES).toContain('FEATURE_DISABLED');
  });
  it('create body as confirmed by WS2: product and returnUrl optional, country and channel accepted, server id patterns exported', async () => {
    let body = '';
    const c = createPayClient({ baseUrl: 'https://api.kiorly.test', productKey: 'k', productSecret: 's', signer, fetch: async (_u, init) => { body = init.body ?? ''; return { status: 200, text: async () => '{}' }; } });
    await c.createIntent({ merchantRef: { orgId: 'org_1' }, subject: { type: 'Appointment', id: 'apt_1' }, amount: { amountMinor: 1000, currency: 'EGP' }, country: 'EG', channel: 'ios', method: { family: 'card' } }, { idempotencyKey: 'create-apt_1' });
    expect(JSON.parse(body)).toEqual({ merchantRef: { orgId: 'org_1' }, subject: { type: 'Appointment', id: 'apt_1' }, amount: { amountMinor: 1000, currency: 'EGP' }, country: 'EG', channel: 'ios', method: 'card' });
    expect(SUBJECT_TYPE_PATTERN.test('appt-1')).toBe(false); expect(PAY_API_ID_PATTERN.test('apt_01:x.y-z')).toBe(true); expect(PAY_API_ID_PATTERN.test('a b')).toBe(false);
  });
  it('1.3.0: payment links and saved methods follow the served routes', async () => {
    const seen: { url: string; method: string; body?: string }[] = [];
    const c = createPayClient({ baseUrl: 'https://api.kiorly.test', productKey: 'k', productSecret: 's', signer, fetch: async (url, init) => { seen.push({ url, method: init.method, body: init.body }); return { status: 200, text: async () => '{}' }; } });
    const base = `https://api.kiorly.test${KIORLY_PAY_API_BASE_PATH}`;
    await c.createPaymentLink({ merchantRef: { orgId: 'o' }, subject: { type: 'invoice', id: 'i1' }, amount: { amountMinor: 500, currency: 'EGP' }, method: { family: 'card' }, expiresInSec: 3600 }, { idempotencyKey: 'link-i1-0001' });
    await c.getPaymentLink('pl_1', 'o');
    await c.cancelPaymentLink('pl_1', { orgId: 'o' }, { idempotencyKey: 'link-pl_1-cancel' });
    await c.listSavedMethods('o', { kiorlyPatientRef: 'kxpr_01' });
    await c.chargeSavedMethod('sm_1', { orgId: 'o', customer: { orgRef: 'org_payer' }, amount: { amountMinor: 900, currency: 'EGP' }, initiator: 'MIT', subject: { type: 'renewal', id: 'r1' } }, { idempotencyKey: 'renewal-r1-charge' });
    await c.revokeSavedMethod('sm_1', { orgId: 'o' }, { idempotencyKey: 'revoke-sm_1-0001' });
    await c.deleteSavedMethod('sm_1', 'o', { idempotencyKey: 'revoke-sm_1-0002' });
    expect(seen.map((x) => `${x.method} ${x.url.replace(base, '')}`)).toEqual([
      'POST /payment-links', 'GET /payment-links/pl_1?orgId=o', 'POST /payment-links/pl_1/cancel', 'GET /saved-methods?orgId=o&kiorlyPatientRef=kxpr_01&kiorexPatientRef=kxpr_01',
      'POST /saved-methods/sm_1/charges', 'POST /saved-methods/sm_1/revoke', 'POST /saved-methods/sm_1/revoke',
    ]);
    expect(JSON.parse(seen[0]!.body!).method).toBe('card');
    expect(JSON.parse(seen[4]!.body!)).toMatchObject({ initiator: 'MIT', customer: { orgRef: 'org_payer' } });
    expect(PAY_API_ERROR_CODES_BY_STATUS[503]).toEqual(['PAY_ENVIRONMENT_REFUSED']); expect(PAY_API_ERROR_CODES).toContain('MIT_CONSENT_MISSING');
  });

  it('1.4.0: the patient reference alias is read from either name and sent under both', async () => {
    const seen: { url: string; body?: string }[] = [];
    const c = createPayClient({ baseUrl: 'https://api.kiorly.test', productKey: 'k', productSecret: 's', signer, fetch: async (url, init) => { seen.push({ url, body: init.body }); return { status: 200, text: async () => '{}' }; } });
    await c.listSavedMethods('o', { kiorexPatientRef: 'p1' });
    expect(seen[0]!.url).toContain('kiorlyPatientRef=p1');
    expect(seen[0]!.url).toContain('kiorexPatientRef=p1');
    const req = { orgId: 'o', amount: { amountMinor: 900, currency: 'EGP' }, initiator: 'CIT' as const, subject: { type: 'x', id: '1' } };
    await c.chargeSavedMethod('sm_1', { ...req, customer: { kiorlyPatientRef: 'p2' } }, { idempotencyKey: 'charge-sm_1-0001' });
    await c.chargeSavedMethod('sm_1', { ...req, customer: { kiorexPatientRef: 'p3' } }, { idempotencyKey: 'charge-sm_1-0002' });
    expect(JSON.parse(seen[1]!.body!).customer).toEqual({ kiorlyPatientRef: 'p2', kiorexPatientRef: 'p2' });
    expect(JSON.parse(seen[2]!.body!).customer).toEqual({ kiorlyPatientRef: 'p3', kiorexPatientRef: 'p3' });
  });
});
