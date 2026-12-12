/**
 * "kxref": the synthetic reference provider. It implements EVERY capability port against an in-memory, deterministic simulation, so the
 * orchestration core, the contract test kit and acceptance scenario A can run with no external provider. It is SIMULATED evidence only:
 * it refuses to run in SANDBOX or LIVE mode, it moves no money and it never opens a network connection.
 *
 * Outcomes are chosen by the last two digits of the amount in minor units (like a provider's test cards):
 *   00 and anything not listed  SUCCEED
 *   01  DECLINE                 BUSINESS_REJECTION (do_not_honour)
 *   02  PENDING                 accepted; the outcome comes later by webhook (control.settlePending)
 *   03  UNKNOWN                 the call times out AFTER the provider captured: inquiry says CAPTURED (no failover allowed)
 *   04  PROVIDER_UNAVAILABLE    connection refused before the request was sent: nothing recorded (failover allowed)
 *   05  REQUIRES_ACTION         3-D Secure challenge; control.completeChallenge(ref, true|false)
 *   06  CUSTOMER_CANCEL         the payer cancels
 *   07  RETRYABLE               first call refused with 429 and NOT processed; the retry with the same idempotency key succeeds
 *   08  payout RETURNED         (payouts only)
 */
import { createHmac } from 'node:crypto';
import { MANIFEST_SCHEMA_VERSION, fillUnsupported, type ManifestCapability, type ProviderManifest } from '../manifest';
import { CAPABILITY_IDS } from '../capabilities';
import { PayProviderError, type FailureClass } from '../failure';
import { computeFee, type Money } from '../money';
import type { CheckoutAction } from '../methods';
import type { DisputeStatus, PayoutStatus, ReconciliationLine, SettlementLine } from '../domain';
import type { CapabilityPorts, CheckoutSession, DisputeView, OperationResult, PaymentRequest, ProviderAdapter, ProviderCallContext, ProviderPaymentStatus, WebhookInput, WebhookVerification } from '../ports';
import type { PayEvent, PayEventType, PayPaymentState } from '../types';
import { constantTimeEqual, headerValue, timestampWithin } from '../sdk/signature';

export const KXREF_PROVIDER_ID = 'kxref';
export const KXREF_SIGNATURE_HEADER = 'x-kxref-signature';
export const KXREF_TOLERANCE_SECONDS = 300;
export const KXREF_HOST = 'https://pay.kxref.invalid';
export type KxrefScenario = 'SUCCEED' | 'DECLINE' | 'PENDING' | 'UNKNOWN' | 'UNAVAILABLE' | 'CHALLENGE' | 'CUSTOMER_CANCEL' | 'RETRYABLE' | 'RETURNED';
/** Amount (minor units) that triggers a scenario: base + scenario digits. */
export const KXREF_SCENARIO_SUFFIX: Readonly<Record<KxrefScenario, number>> = { SUCCEED: 0, DECLINE: 1, PENDING: 2, UNKNOWN: 3, UNAVAILABLE: 4, CHALLENGE: 5, CUSTOMER_CANCEL: 6, RETRYABLE: 7, RETURNED: 8 };
export const kxrefAmount = (scenario: KxrefScenario, base = 10000): number => Math.floor(base / 100) * 100 + KXREF_SCENARIO_SUFFIX[scenario];
export function kxrefScenarioOf(amountMinor: number): KxrefScenario {
  const s = Math.abs(amountMinor) % 100;
  return (Object.entries(KXREF_SCENARIO_SUFFIX).find(([, v]) => v === s)?.[0] as KxrefScenario | undefined) ?? 'SUCCEED';
}

/** Signs a kxref webhook body: `t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>`. */
export const kxrefSignature = (secret: string, rawBody: string, t: number) => `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${rawBody}`, 'utf8').digest('hex')}`;

const supported: ManifestCapability[] = CAPABILITY_IDS.map((id) => ({ id, evidence: 'SIMULATED' as const, notes: 'synthetic reference provider (in-memory)' }));
export const KXREF_MANIFEST: ProviderManifest = {
  schemaVersion: MANIFEST_SCHEMA_VERSION, providerId: KXREF_PROVIDER_ID, displayName: 'Kiorly synthetic reference provider', adapterVersion: '1.0.0', contractRange: '^1',
  supportedApiVersions: ['kxref-1'], countries: ['EG', 'SA', 'AE', 'KW', 'JO', 'BH', 'QA', 'OM'], currencies: ['EGP', 'SAR', 'AED', 'KWD', 'JOD', 'BHD', 'QAR', 'OMR', 'USD', 'JPY'],
  methods: ['card', 'wallet', 'cash_reference', 'bank_transfer', 'qr', 'pos', 'link', 'bnpl'],
  capabilities: supported, unsupported: fillUnsupported(supported, {}, 'n/a'),
  merchantModels: ['MERCHANT_OWNED_ACCOUNT', 'PLATFORM_SUB_MERCHANT', 'PLATFORM_ACCOUNT', 'MARKETPLACE_SPLIT'], businessModels: ['STANDALONE', 'MARKETPLACE', 'SAAS_BILLING'],
  requiredCredentials: [
    { name: 'KXREF_API_KEY', kind: 'api_key', description: 'any non-empty test value' },
    { name: 'KXREF_WEBHOOK_SECRET', kind: 'webhook_secret', description: 'per provider account; signs simulated webhooks' },
  ],
  requiredConfiguration: [{ name: 'KXREF_FEE_BPS', type: 'number', required: false, description: 'synthetic fee in basis points (default 250)' }],
  webhooks: { signatureScheme: 'kxref-hmac-sha256-v1', replayProtection: 'TIMESTAMP', events: [{ providerEvent: '*', mapsTo: ['payment.captured', 'payment.failed', 'payment.authorized', 'payment.voided', 'payment.canceled', 'refund.settled', 'refund.failed', 'dispute.opened', 'dispute.won', 'dispute.lost', 'payment_method.saved'] }] },
  idempotency: Object.fromEntries(CAPABILITY_IDS.map((id) => [id, 'NATIVE_KEY'])) as ProviderManifest['idempotency'],
  retryRestrictions: [{ operation: '*', rule: 'same Idempotency-Key only; a key reused with a different request is refused (DEFINITIVE)' }],
  settlement: { model: 'PROVIDER_SETTLES_MERCHANT', currencies: ['EGP', 'SAR', 'AED', 'KWD', 'USD'], typicalDelayDays: 1, reportFormats: ['kxref-csv-v1', 'api'] },
  tokenPortability: 'NONE',
  sandbox: { available: true, limits: ['SIMULATED mode only; refuses SANDBOX and LIVE'] },
  prerequisites: [],
  docs: [{ url: 'https://github.com/mshall/kiorly-pay-contract/blob/main/docs/PROVIDER_ONBOARDING.md', title: 'Kiorly Pay provider onboarding guide (reference provider section)' }],
};

interface Pay {
  ref: string; account: string; paymentId: string; amount: Money; state: PayPaymentState; captureMode: 'AUTO' | 'MANUAL';
  authorizedMinor: number; capturedMinor: number; refundedMinor: number; scenario: KxrefScenario; createdAt: string; terminalId?: string; kind: string; merchantRef?: string;
}
interface Delivery { providerAccountId: string; event: { id: string; type: PayEventType; created: number; data: Record<string, unknown> }; rawBody: string; headers: Record<string, string> }

export interface KxrefControl {
  /** Signed webhook deliveries emitted so far (oldest first), for the host's webhook endpoint or the simulator. */
  deliveries(): Delivery[];
  drainDeliveries(): Delivery[];
  setOutage(down: boolean): void;
  settlePending(providerRef: string, outcome: 'SUCCEED' | 'FAIL'): void;
  completeChallenge(providerRef: string, passed: boolean): void;
  /** The payer finishes a hosted / link / wallet / QR / cash / bank flow: the outcome follows the amount scenario. */
  payerCompletes(providerRef: string): void;
  completeEnrolment(providerRef: string): string;
  openDispute(providerRef: string, reasonCode?: string): string;
  resolveDispute(disputeRef: string, won: boolean): void;
  payment(providerRef: string): Readonly<Pay> | undefined;
  /** Count of provider-side charges per paymentId (used to prove "no duplicate charge"). */
  chargesFor(paymentId: string): number;
}

export interface KxrefOptions { now?: () => Date; webhookSecretOverride?: string }

export function createReferenceProvider(opts: KxrefOptions = {}): { adapter: ProviderAdapter; control: KxrefControl } {
  const now = opts.now ?? (() => new Date());
  let seq = 0; const id = (k: string) => `kxref_${k}_${String(++seq).padStart(6, '0')}`;
  const pays = new Map<string, Pay>();
  const idem = new Map<string, { fp: string; result: unknown }>();
  const retryOnce = new Set<string>();
  const tokens = new Map<string, { account: string; customerRef: string; revoked: boolean; token?: string }>();
  const mandates = new Map<string, { account: string; active: boolean }>();
  const payouts = new Map<string, { account: string; amount: Money; status: PayoutStatus; polls: number; scenario: KxrefScenario }>();
  const disputes = new Map<string, { account: string; paymentRef: string; amount: Money; status: DisputeStatus; reasonCode?: string; evidenceDueAt: string }>();
  const merchants = new Map<string, { account: string; legalName: string }>();
  const links = new Map<string, { account: string; expired: boolean }>();
  const refunds: { ref: string; account: string; paymentRef: string; amount: Money; at: string }[] = [];
  const secrets = new Map<string, string>();
  let outage = false; const out: Delivery[] = [];
  const charges = new Map<string, number>();

  const fail = (failureClass: FailureClass, operation: string, providerCode: string, httpStatus?: number): never => { throw new PayProviderError({ failureClass, providerId: KXREF_PROVIDER_ID, operation, providerCode, message: `kxref ${operation}: ${providerCode}`, ...(httpStatus ? { httpStatus } : {}) }); };
  const guard = (ctx: ProviderCallContext, op: string) => {
    if (ctx.mode !== 'SIMULATED') fail('DEFINITIVE', op, 'kxref_simulated_only');
    if (!ctx.credentials?.KXREF_API_KEY) fail('DEFINITIVE', op, 'missing_credential');
    if (!ctx.idempotencyKey) fail('DEFINITIVE', op, 'missing_idempotency_key');
    if (ctx.credentials.KXREF_WEBHOOK_SECRET) secrets.set(ctx.providerAccountId, ctx.credentials.KXREF_WEBHOOK_SECRET);
    if (outage) fail('PROVIDER_UNAVAILABLE', op, 'connect_refused');
  };
  /** Idempotent execution: same key + same request = same result (no second charge); same key + different request = refused. */
  const once = async <T>(ctx: ProviderCallContext, op: string, fingerprint: unknown, fn: () => T): Promise<T> => {
    guard(ctx, op);
    const key = `${ctx.providerAccountId}|${op}|${ctx.idempotencyKey}`; const fp = JSON.stringify(fingerprint);
    const prev = idem.get(key);
    if (prev) { if (prev.fp !== fp) fail('DEFINITIVE', op, 'idempotency_key_reused', 409); return prev.result as T; }
    const r = fn(); idem.set(key, { fp, result: r }); return r;
  };
  const own = (ctx: Pick<ProviderCallContext, 'providerAccountId'>, ref: string, op: string): Pay => {
    const p = pays.get(ref); if (!p || p.account !== ctx.providerAccountId) return fail('DEFINITIVE', op, 'not_found', 404); return p;
  };
  const emit = (account: string, type: PayEventType, data: Record<string, unknown>) => {
    const t = Math.floor(now().getTime() / 1000); const ev = { id: id('evt'), type, created: t, data };
    const rawBody = JSON.stringify(ev); const secret = opts.webhookSecretOverride ?? secrets.get(account) ?? '';
    out.push({ providerAccountId: account, event: ev, rawBody, headers: { [KXREF_SIGNATURE_HEADER]: kxrefSignature(secret, rawBody, t), 'content-type': 'application/json' } });
  };
  const evData = (p: Pay, extra: Record<string, unknown> = {}) => ({ ref: p.ref, paymentId: p.paymentId, amountMinor: p.amount.amountMinor, currency: p.amount.currency, ...extra });
  const charge = (p: Pay) => { charges.set(p.paymentId, (charges.get(p.paymentId) ?? 0) + 1); };
  const finish = (p: Pay, success: boolean, code = 'do_not_honour') => {
    if (!success) { p.state = 'FAILED'; emit(p.account, 'payment.failed', evData(p, { code })); return; }
    charge(p);
    if (p.captureMode === 'MANUAL') { p.state = 'AUTHORIZED'; p.authorizedMinor = p.amount.amountMinor; emit(p.account, 'payment.authorized', evData(p)); }
    else { p.state = 'CAPTURED'; p.authorizedMinor = p.capturedMinor = p.amount.amountMinor; emit(p.account, 'payment.captured', evData(p)); }
  };
  const newPay = (ctx: ProviderCallContext, r: PaymentRequest, kind: string, extra: Partial<Pay> = {}): Pay => {
    const p: Pay = { ref: id('pay'), account: ctx.providerAccountId, paymentId: r.paymentId, amount: { ...r.amount }, state: 'PENDING', captureMode: r.captureMode, authorizedMinor: 0, capturedMinor: 0, refundedMinor: 0, scenario: kxrefScenarioOf(r.amount.amountMinor), createdAt: now().toISOString(), kind, ...extra };
    pays.set(p.ref, p); return p;
  };
  /** Apply the amount scenario to a direct (server-to-server) payment. */
  const direct = async (ctx: ProviderCallContext, r: PaymentRequest, op: string, kind: string): Promise<OperationResult> => {
    const sc = kxrefScenarioOf(r.amount.amountMinor);
    guard(ctx, op);
    if (sc === 'UNAVAILABLE') fail('PROVIDER_UNAVAILABLE', op, 'connect_refused');
    const rk = `${ctx.providerAccountId}|${op}|${ctx.idempotencyKey}`;
    if (sc === 'RETRYABLE' && !retryOnce.has(rk) && !idem.has(rk)) { retryOnce.add(rk); fail('RETRYABLE', op, 'rate_limited', 429); }
    return once(ctx, op, { paymentId: r.paymentId, amount: r.amount, captureMode: r.captureMode }, () => {
      const p = newPay(ctx, r, kind);
      switch (sc) {
        case 'DECLINE': finish(p, false); return { outcome: 'FAILED', providerRef: p.ref, failure: { failureClass: 'BUSINESS_REJECTION', providerCode: 'do_not_honour' } } as OperationResult;
        case 'PENDING': return { outcome: 'PENDING', providerRef: p.ref, action: { type: 'pending', pollAfterMs: 5000 } } as OperationResult;
        case 'UNKNOWN': finish(p, true); return { outcome: 'UNKNOWN', providerRef: p.ref, failure: { failureClass: 'UNKNOWN', providerCode: 'timeout_after_send' } } as OperationResult;
        case 'CHALLENGE': return { outcome: 'REQUIRES_ACTION', providerRef: p.ref, action: { type: 'auth_challenge', url: `${KXREF_HOST}/3ds/${p.ref}` } } as OperationResult;
        case 'CUSTOMER_CANCEL': p.state = 'FAILED'; emit(p.account, 'payment.canceled', evData(p, { code: 'customer_cancel' })); return { outcome: 'FAILED', providerRef: p.ref, failure: { failureClass: 'CUSTOMER_CANCEL', providerCode: 'customer_cancel' } } as OperationResult;
        default: finish(p, true); return { outcome: 'SUCCEEDED', providerRef: p.ref } as OperationResult;
      }
    }).then((res) => { if (sc === 'UNKNOWN' && res.outcome === 'UNKNOWN') fail('UNKNOWN', op, 'timeout_after_send'); return res; });
  };
  /** A flow the payer completes elsewhere (hosted page, link, wallet push, QR, cash, bank): created PENDING with an action. */
  const deferred = <T>(ctx: ProviderCallContext, r: PaymentRequest, op: string, kind: string, build: (p: Pay) => T, extra: Partial<Pay> = {}): Promise<T> =>
    once(ctx, op, { paymentId: r.paymentId, amount: r.amount, kind }, () => build(newPay(ctx, r, kind, extra)));
  const session = (p: Pay, path: string): CheckoutSession => ({ providerRef: p.ref, action: { type: 'redirect', url: `${KXREF_HOST}/${path}/${p.ref}` }, expiresAt: new Date(now().getTime() + 3600_000).toISOString() });
  const statusOf = (p: Pay): ProviderPaymentStatus => ({ state: p.refundedMinor > 0 ? (p.refundedMinor >= p.capturedMinor ? 'REFUNDED' : 'PARTIALLY_REFUNDED') : p.state, amount: { ...p.amount }, capturedMinor: p.capturedMinor, refundedMinor: p.refundedMinor, providerRef: p.ref, occurredAt: p.createdAt });
  const feeBps = (ctx: Pick<ProviderCallContext, 'config'>) => (typeof ctx.config?.KXREF_FEE_BPS === 'number' ? ctx.config.KXREF_FEE_BPS : 250);

  const ports: CapabilityPorts = {
    acceptance: { createPayment: (ctx, r) => (r.methodFamily === 'card' || r.methodFamily === 'instalments' ? direct(ctx, r, 'createPayment', 'card') : deferred(ctx, r, 'createPayment', r.methodFamily, (p): OperationResult => {
      const action: CheckoutAction = r.methodFamily === 'cash_reference' ? { type: 'cash_reference', reference: p.ref.replace(/\D/g, '').padStart(10, '9'), amountMinor: p.amount.amountMinor, currency: p.amount.currency, expiresAt: new Date(now().getTime() + 48 * 3600_000).toISOString(), instructions: { en: 'Pay this reference at any outlet (synthetic).', ar: 'ادفع هذا الرقم المرجعي في أي منفذ (تجريبي).' } }
        : r.methodFamily === 'bank_transfer' ? { type: 'bank_transfer', reference: p.ref, beneficiaryLabel: 'Kiorly Reference Bank (synthetic)', accountMasked: '****0000', amountMinor: p.amount.amountMinor, currency: p.amount.currency, instructions: { en: 'Transfer with this reference (synthetic).', ar: 'حوّل مع هذا الرقم المرجعي (تجريبي).' } }
        : r.methodFamily === 'qr' ? { type: 'qr', kind: 'PROVIDER', content: `KXREFQR|${p.ref}|${p.amount.amountMinor}|${p.amount.currency}` }
        : { type: 'redirect', url: `${KXREF_HOST}/pay/${p.ref}` };
      return { outcome: 'REQUIRES_ACTION', providerRef: p.ref, action };
    })) },
    hosted_checkout: { createHostedCheckout: (ctx, r) => deferred(ctx, r, 'createHostedCheckout', 'hosted', (p) => session(p, 'checkout')) },
    embedded_checkout: { createEmbeddedSession: (ctx, r) => deferred(ctx, r, 'createEmbeddedSession', 'embedded', (p): CheckoutSession => ({ providerRef: p.ref, action: r.channel === 'web' ? { type: 'embedded', clientSecret: `${p.ref}_secret_synthetic`, publicKey: 'kxref_pk_synthetic' } : { type: 'mobile_sdk_init', sdk: 'kxref', payload: { clientSecret: `${p.ref}_secret_synthetic`, publicKey: 'kxref_pk_synthetic' } } })) },
    authorization: { authorize: (ctx, r) => direct(ctx, { ...r, captureMode: 'MANUAL' }, 'authorize', 'card') },
    capture: { capture: (ctx, r) => once(ctx, 'capture', r, (): OperationResult => {
      const p = own(ctx, r.providerRef, 'capture');
      if (p.state !== 'AUTHORIZED') fail('DEFINITIVE', 'capture', 'not_authorized', 409);
      if (r.amount.currency !== p.amount.currency || r.amount.amountMinor <= 0 || r.amount.amountMinor > p.authorizedMinor) fail('DEFINITIVE', 'capture', 'amount_exceeds_authorized', 422);
      p.capturedMinor = r.amount.amountMinor; p.state = 'CAPTURED'; emit(p.account, 'payment.captured', evData(p, { amountMinor: r.amount.amountMinor }));
      return { outcome: 'SUCCEEDED', providerRef: p.ref };
    }) },
    void: { void: (ctx, r) => once(ctx, 'void', r, (): OperationResult => {
      const p = own(ctx, r.providerRef, 'void');
      if (p.state !== 'AUTHORIZED' && p.state !== 'PENDING') fail('DEFINITIVE', 'void', 'not_voidable', 409);
      p.state = 'VOIDED'; emit(p.account, 'payment.voided', evData(p)); return { outcome: 'SUCCEEDED', providerRef: p.ref };
    }) },
    status_inquiry: { inquire: async (ctx, r) => {
      guard(ctx, 'inquire');
      const p = r.providerRef ? pays.get(r.providerRef) : [...pays.values()].filter((x) => x.paymentId === r.paymentId && x.account === ctx.providerAccountId).pop();
      if (!p || p.account !== ctx.providerAccountId) return { state: 'UNKNOWN' };
      return statusOf(p);
    } },
    refund: {
      refund: (ctx, r) => once(ctx, 'refund', r, (): OperationResult => {
        const p = own(ctx, r.providerRef, 'refund');
        if (r.amount.currency !== p.amount.currency) fail('DEFINITIVE', 'refund', 'currency_mismatch', 422);
        if (r.amount.amountMinor <= 0 || p.refundedMinor + r.amount.amountMinor > p.capturedMinor) fail('BUSINESS_REJECTION', 'refund', 'refund_exceeds_captured', 422);
        p.refundedMinor += r.amount.amountMinor; const ref = id('rfd'); refunds.push({ ref, account: p.account, paymentRef: p.ref, amount: { ...r.amount }, at: now().toISOString() });
        emit(p.account, 'refund.settled', evData(p, { amountMinor: r.amount.amountMinor, refundRef: ref, refundId: r.refundId }));
        return { outcome: 'SUCCEEDED', providerRef: ref };
      }),
      refundStatus: async (ctx, r) => { guard(ctx, 'refundStatus'); const x = refunds.find((f) => f.ref === r.providerRefundRef && f.account === ctx.providerAccountId); return x ? { outcome: 'SUCCEEDED', providerRef: x.ref } : { outcome: 'UNKNOWN' }; },
    },
    webhook: { verifyWebhook: (ctx, i: WebhookInput): WebhookVerification => {
      const secret = ctx.credentials?.KXREF_WEBHOOK_SECRET; const h = headerValue(i.headers, KXREF_SIGNATURE_HEADER);
      if (!h) return { verified: false, reason: 'MISSING_SIGNATURE' };
      if (!secret) return { verified: false, reason: 'UNKNOWN_ACCOUNT' };
      const m = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/.exec(h); if (!m) return { verified: false, reason: 'MALFORMED' };
      const nowS = Math.floor((ctx.now?.() ?? i.receivedAt ?? now()).getTime() / 1000);
      if (!timestampWithin(Number(m[1]), KXREF_TOLERANCE_SECONDS, nowS)) return { verified: false, reason: 'STALE_TIMESTAMP' };
      if (!constantTimeEqual(kxrefSignature(secret, i.rawBody, Number(m[1])), h)) return { verified: false, reason: 'BAD_SIGNATURE' };
      let ev: Delivery['event']; try { ev = JSON.parse(i.rawBody); } catch { return { verified: false, reason: 'MALFORMED' }; }
      const d = ev.data as Record<string, unknown>;
      const e: PayEvent = { eventId: `kxref_${ev.id}`, type: ev.type, pspRef: String(d.ref ?? ''), ...(d.paymentId ? { paymentId: String(d.paymentId) } : {}), orderRef: String(d.ref ?? ''), amountMinor: Number(d.amountMinor ?? 0), ...(d.currency ? { currency: String(d.currency) } : {}), occurredAt: new Date(ev.created * 1000).toISOString(),
        ...(d.refundRef ? { refundRef: String(d.refundRef) } : {}), ...(d.dispute ? { dispute: d.dispute as PayEvent['dispute'] } : {}), ...(d.token ? { token: d.token as PayEvent['token'] } : {}),
        ...(d.code ? { providerCode: String(d.code) } : {}), ...(ev.type === 'payment.canceled' ? { failureClass: 'CUSTOMER_CANCEL' as const } : ev.type === 'payment.failed' ? { failureClass: 'BUSINESS_REJECTION' as const } : {}) };
      return { verified: true, events: [e], deliveryId: ev.id };
    } },
    saved_method: {
      startEnrolment: (ctx, r) => once(ctx, 'startEnrolment', r, (): CheckoutSession => { const ref = id('enr'); tokens.set(ref, { account: ctx.providerAccountId, customerRef: r.customerRef, revoked: false }); return { providerRef: ref, action: { type: 'redirect', url: `${KXREF_HOST}/enrol/${ref}` } }; }),
      detach: (ctx, r) => once(ctx, 'detach', r, (): OperationResult => { const t = [...tokens.values()].find((x) => x.token === r.providerToken && x.account === ctx.providerAccountId); if (!t) fail('DEFINITIVE', 'detach', 'not_found', 404); t!.revoked = true; return { outcome: 'SUCCEEDED', providerRef: r.providerToken }; }),
    },
    token_charge: { chargeToken: (ctx, r) => {
      const t = [...tokens.values()].find((x) => x.token === r.providerToken);
      if (!t || t.account !== ctx.providerAccountId) return Promise.reject(new PayProviderError({ failureClass: 'DEFINITIVE', providerId: KXREF_PROVIDER_ID, operation: 'chargeToken', providerCode: 'token_not_found', message: 'kxref chargeToken: token_not_found' }));
      if (t.revoked) return Promise.reject(new PayProviderError({ failureClass: 'DEFINITIVE', providerId: KXREF_PROVIDER_ID, operation: 'chargeToken', providerCode: 'token_revoked', message: 'kxref chargeToken: token_revoked' }));
      if (r.initiator === 'MIT' && !r.networkTransactionId) return Promise.reject(new PayProviderError({ failureClass: 'DEFINITIVE', providerId: KXREF_PROVIDER_ID, operation: 'chargeToken', providerCode: 'mit_requires_network_transaction_id', message: 'kxref chargeToken: mit_requires_network_transaction_id' }));
      return direct(ctx, { paymentId: r.paymentId, attemptId: r.attemptId, amount: r.amount, methodFamily: 'card', captureMode: r.captureMode, returnUrl: r.returnUrl ?? `${KXREF_HOST}/return`, notificationUrl: `${KXREF_HOST}/n` }, 'chargeToken', 'token');
    } },
    recurring: {
      createMandate: (ctx, r) => once(ctx, 'createMandate', r, () => { const ref = id('mdt'); mandates.set(ref, { account: ctx.providerAccountId, active: true }); return { providerMandateRef: ref }; }),
      cancelMandate: (ctx, r) => once(ctx, 'cancelMandate', r, (): OperationResult => { const m = mandates.get(r.providerMandateRef); if (!m || m.account !== ctx.providerAccountId) fail('DEFINITIVE', 'cancelMandate', 'not_found', 404); m!.active = false; return { outcome: 'SUCCEEDED', providerRef: r.providerMandateRef }; }),
    },
    payment_link: {
      createLink: (ctx, r) => deferred(ctx, r, 'createLink', 'link', (p) => { links.set(p.ref, { account: ctx.providerAccountId, expired: false }); return { providerRef: p.ref, url: `${KXREF_HOST}/l/${p.ref}`, expiresAt: r.expiresAt ?? new Date(now().getTime() + 86400_000).toISOString() }; }),
      expireLink: (ctx, r) => once(ctx, 'expireLink', r, (): OperationResult => { const l = links.get(r.providerRef); if (!l || l.account !== ctx.providerAccountId) fail('DEFINITIVE', 'expireLink', 'not_found', 404); l!.expired = true; const p = pays.get(r.providerRef); if (p && p.state === 'PENDING') p.state = 'FAILED'; return { outcome: 'SUCCEEDED', providerRef: r.providerRef }; }),
    },
    wallet: { createWalletPayment: (ctx, r) => deferred(ctx, r, 'createWalletPayment', 'wallet', (p): OperationResult => ({ outcome: 'PENDING', providerRef: p.ref, action: { type: 'pending', pollAfterMs: 3000, instructions: { en: 'Approve the request in your wallet app (synthetic).', ar: 'وافق على الطلب في تطبيق المحفظة (تجريبي).' } } })) },
    cash_reference: { createCashReference: (ctx, r) => deferred(ctx, r, 'createCashReference', 'cash', (p) => ({ providerRef: p.ref, reference: p.ref.replace(/\D/g, '').padStart(10, '9'), expiresAt: new Date(now().getTime() + 48 * 3600_000).toISOString(), instructions: { en: 'Pay this reference at any outlet (synthetic).', ar: 'ادفع هذا الرقم المرجعي في أي منفذ (تجريبي).' } })) },
    bank_transfer: { createTransferInstructions: (ctx, r) => deferred(ctx, r, 'createTransferInstructions', 'bank', (p) => ({ providerRef: p.ref, reference: p.ref, beneficiaryLabel: 'Kiorly Reference Bank (synthetic)', accountMasked: '****0000', bankName: 'Synthetic', instructions: { en: 'Transfer with this reference (synthetic).', ar: 'حوّل مع هذا الرقم المرجعي (تجريبي).' } })) },
    qr: { createQr: (ctx, r) => deferred(ctx, r, 'createQr', 'qr', (p) => ({ providerRef: p.ref, kind: 'PROVIDER' as const, payload: `KXREFQR|${p.ref}|${p.amount.amountMinor}|${p.amount.currency}`, expiresAt: new Date(now().getTime() + 900_000).toISOString() })) },
    bnpl: {
      checkEligibility: async (ctx, r) => { guard(ctx, 'checkEligibility'); return r.amount.amountMinor >= 50000 ? { eligible: true } : { eligible: false, reason: 'below_minimum' }; },
      createBnplCheckout: (ctx, r) => deferred(ctx, r, 'createBnplCheckout', 'bnpl', (p) => session(p, 'bnpl')),
    },
    terminal: {
      pushToTerminal: (ctx, r) => deferred(ctx, r, 'pushToTerminal', 'terminal', (p): OperationResult => ({ outcome: 'PENDING', providerRef: p.ref, action: { type: 'terminal', terminalId: r.terminalId, displayMessage: { en: 'Present the card on the terminal', ar: 'قدّم البطاقة على الجهاز' } } }), { terminalId: r.terminalId }),
      terminalStatus: async (ctx, r) => { guard(ctx, 'terminalStatus'); return statusOf(own(ctx, r.providerRef, 'terminalStatus')); },
      cancelOnTerminal: (ctx, r) => once(ctx, 'cancelOnTerminal', r, (): OperationResult => { const p = own(ctx, r.providerRef, 'cancelOnTerminal'); if (p.state !== 'PENDING') fail('DEFINITIVE', 'cancelOnTerminal', 'not_pending', 409); p.state = 'FAILED'; emit(p.account, 'payment.canceled', evData(p, { code: 'terminal_cancel' })); return { outcome: 'SUCCEEDED', providerRef: p.ref }; }),
    },
    payout: {
      submitPayout: (ctx, r) => once(ctx, 'submitPayout', r, () => { const ref = id('po'); payouts.set(ref, { account: ctx.providerAccountId, amount: { ...r.amount }, status: 'SUBMITTED', polls: 0, scenario: kxrefScenarioOf(r.amount.amountMinor) }); return { providerPayoutRef: ref, status: 'SUBMITTED' as PayoutStatus }; }),
      payoutStatus: async (ctx, r) => {
        guard(ctx, 'payoutStatus'); const p = payouts.get(r.providerPayoutRef); if (!p || p.account !== ctx.providerAccountId) return fail('DEFINITIVE', 'payoutStatus', 'not_found', 404);
        p.polls += 1;
        if (p.polls === 1) p.status = 'PROCESSING';
        else if (p.polls >= 2 && p.status === 'PROCESSING') p.status = p.scenario === 'DECLINE' ? 'FAILED' : p.scenario === 'RETURNED' ? 'RETURNED' : 'CONFIRMED';
        return { status: p.status, ...(p.status === 'FAILED' ? { failureReason: 'beneficiary_rejected' } : p.status === 'RETURNED' ? { failureReason: 'account_closed' } : {}) };
      },
    },
    merchant_onboarding: {
      startOnboarding: (ctx, r) => once(ctx, 'startOnboarding', r, () => { const ref = id('mer'); merchants.set(ref, { account: ctx.providerAccountId, legalName: r.legalName }); return { providerMerchantRef: ref, action: { type: 'redirect' as const, url: `${KXREF_HOST}/onboard/${ref}` } }; }),
      onboardingStatus: async (ctx, r) => { guard(ctx, 'onboardingStatus'); const m = merchants.get(r.providerMerchantRef); if (!m || m.account !== ctx.providerAccountId) return fail('DEFINITIVE', 'onboardingStatus', 'not_found', 404); return /REJECT/i.test(m.legalName) ? { status: 'REJECTED' as const, requirements: ['synthetic rejection'] } : { status: 'APPROVED' as const }; },
    },
    marketplace_split: { createSplitPayment: (ctx, r) => {
      const sum = r.legs.reduce((a, l) => (l.amount.currency === r.amount.currency ? a + l.amount.amountMinor : NaN), 0);
      if (sum !== r.amount.amountMinor) return Promise.reject(new PayProviderError({ failureClass: 'DEFINITIVE', providerId: KXREF_PROVIDER_ID, operation: 'createSplitPayment', providerCode: 'legs_do_not_sum', message: 'kxref createSplitPayment: legs_do_not_sum' }));
      return direct(ctx, r, 'createSplitPayment', 'split');
    } },
    settlement_report: {
      fetchSettlements: async (ctx, r) => {
        guard(ctx, 'fetchSettlements'); const lines: SettlementLine[] = []; const bps = feeBps(ctx);
        for (const p of pays.values()) if (p.account === ctx.providerAccountId && p.capturedMinor > 0 && p.createdAt >= r.from && p.createdAt < r.to) {
          const f = computeFee({ amountMinor: p.capturedMinor, currency: p.amount.currency }, { percentBps: bps, fixedMinor: 0 });
          lines.push({ providerId: KXREF_PROVIDER_ID, providerAccountId: p.account, batchRef: `kxref_batch_${p.createdAt.slice(0, 10)}`, kind: 'PAYMENT', providerRef: p.ref, gross: { amountMinor: p.capturedMinor, currency: p.amount.currency }, fees: f.total, net: f.net, valueDate: p.createdAt.slice(0, 10), settlementCurrency: p.amount.currency });
        }
        for (const x of refunds) if (x.account === ctx.providerAccountId && x.at >= r.from && x.at < r.to) lines.push({ providerId: KXREF_PROVIDER_ID, providerAccountId: x.account, batchRef: `kxref_batch_${x.at.slice(0, 10)}`, kind: 'REFUND', providerRef: x.ref, gross: { amountMinor: -x.amount.amountMinor, currency: x.amount.currency }, fees: { amountMinor: 0, currency: x.amount.currency }, net: { amountMinor: -x.amount.amountMinor, currency: x.amount.currency }, valueDate: x.at.slice(0, 10), settlementCurrency: x.amount.currency });
        return lines;
      },
      parseSettlementFile: (ctx, content) => {
        const lines: SettlementLine[] = []; const rejected: { row: number; reason: string }[] = [];
        content.split(/\r?\n/).forEach((row, i) => {
          if (i === 0 || !row.trim()) return; const c = row.split(',');
          if (c.length !== 7) { rejected.push({ row: i + 1, reason: 'COLUMN_COUNT' }); return; }
          const [batch, kind, ref, cur, gross, fee, date] = c as [string, string, string, string, string, string, string];
          if (!/^-?\d+$/.test(gross) || !/^\d+$/.test(fee) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) { rejected.push({ row: i + 1, reason: 'BAD_VALUE' }); return; }
          if (!['PAYMENT', 'REFUND', 'CHARGEBACK', 'FEE', 'ADJUSTMENT', 'RESERVE', 'PAYOUT'].includes(kind)) { rejected.push({ row: i + 1, reason: 'BAD_KIND' }); return; }
          lines.push({ providerId: KXREF_PROVIDER_ID, providerAccountId: ctx.providerAccountId, batchRef: batch, kind: kind as SettlementLine['kind'], providerRef: ref, gross: { amountMinor: Number(gross), currency: cur }, fees: { amountMinor: Number(fee), currency: cur }, net: { amountMinor: Number(gross) - Number(fee), currency: cur }, valueDate: date, settlementCurrency: cur });
        });
        return { lines, rejected };
      },
    },
    reconciliation_report: { fetchTransactions: async (ctx, r) => {
      guard(ctx, 'fetchTransactions'); const lines: ReconciliationLine[] = [];
      for (const p of pays.values()) if (p.account === ctx.providerAccountId && p.createdAt >= r.from && p.createdAt < r.to) lines.push({ providerId: KXREF_PROVIDER_ID, providerAccountId: p.account, providerRef: p.ref, kind: 'PAYMENT', amount: { ...p.amount }, status: p.state, occurredAt: p.createdAt, merchantReference: p.paymentId });
      for (const x of refunds) if (x.account === ctx.providerAccountId && x.at >= r.from && x.at < r.to) lines.push({ providerId: KXREF_PROVIDER_ID, providerAccountId: x.account, providerRef: x.ref, kind: 'REFUND', amount: { ...x.amount }, status: 'SUCCEEDED', occurredAt: x.at });
      return lines;
    } },
    dispute: {
      listDisputes: async (ctx) => { guard(ctx, 'listDisputes'); return [...disputes.entries()].filter(([, d]) => d.account === ctx.providerAccountId).map(([ref, d]): DisputeView => ({ providerDisputeRef: ref, providerPaymentRef: d.paymentRef, amount: { ...d.amount }, status: d.status, ...(d.reasonCode ? { reasonCode: d.reasonCode } : {}), evidenceDueAt: d.evidenceDueAt })); },
      submitEvidence: (ctx, r) => once(ctx, 'submitEvidence', r, (): OperationResult => { const d = disputes.get(r.providerDisputeRef); if (!d || d.account !== ctx.providerAccountId) fail('DEFINITIVE', 'submitEvidence', 'not_found', 404); if (d!.status !== 'EVIDENCE_REQUIRED' && d!.status !== 'OPENED') fail('DEFINITIVE', 'submitEvidence', 'not_accepting_evidence', 409); d!.status = 'EVIDENCE_SUBMITTED'; return { outcome: 'SUCCEEDED', providerRef: r.providerDisputeRef }; }),
      acceptDispute: (ctx, r) => once(ctx, 'acceptDispute', r, (): OperationResult => { const d = disputes.get(r.providerDisputeRef); if (!d || d.account !== ctx.providerAccountId) fail('DEFINITIVE', 'acceptDispute', 'not_found', 404); d!.status = 'ACCEPTED'; return { outcome: 'SUCCEEDED', providerRef: r.providerDisputeRef }; }),
    },
    health: { health: async (ctx) => { if (ctx.mode !== 'SIMULATED') return { status: 'DOWN', checkedAt: now().toISOString(), detail: 'kxref is SIMULATED only' }; return { status: outage ? 'DOWN' : 'UP', latencyMs: 1, checkedAt: now().toISOString() }; } },
  };

  const control: KxrefControl = {
    deliveries: () => out.slice(),
    drainDeliveries: () => out.splice(0, out.length),
    setOutage: (d) => { outage = d; },
    settlePending: (ref, o) => { const p = pays.get(ref); if (!p || p.state !== 'PENDING') throw new Error(`kxref: ${ref} not pending`); finish(p, o === 'SUCCEED'); },
    completeChallenge: (ref, passed) => { const p = pays.get(ref); if (!p || p.state !== 'PENDING') throw new Error(`kxref: ${ref} not awaiting a challenge`); finish(p, passed, 'authentication_failed'); },
    payerCompletes: (ref) => {
      const p = pays.get(ref); if (!p || p.state !== 'PENDING') throw new Error(`kxref: ${ref} not pending`);
      if (p.scenario === 'PENDING' || p.scenario === 'CHALLENGE') return; // stays pending: settlePending / completeChallenge decide
      if (p.scenario === 'CUSTOMER_CANCEL') { p.state = 'FAILED'; emit(p.account, 'payment.canceled', evData(p, { code: 'customer_cancel' })); return; }
      finish(p, p.scenario !== 'DECLINE');
    },
    completeEnrolment: (ref) => {
      const t = tokens.get(ref); if (!t) throw new Error(`kxref: enrolment ${ref} unknown`);
      t.token = id('tok');
      emit(t.account, 'payment_method.saved', { ref, amountMinor: 0, token: { providerToken: t.token, brand: 'visa', last4: '4242', expiryMonth: 12, expiryYear: now().getUTCFullYear() + 3, networkTransactionId: id('ntid'), customerRef: t.customerRef } });
      return t.token;
    },
    openDispute: (ref, reasonCode = 'fraudulent') => {
      const p = pays.get(ref); if (!p || p.capturedMinor === 0) throw new Error(`kxref: ${ref} has no capture to dispute`);
      const dref = id('dsp'); const due = new Date(now().getTime() + 7 * 86400_000).toISOString();
      disputes.set(dref, { account: p.account, paymentRef: p.ref, amount: { amountMinor: p.capturedMinor - p.refundedMinor, currency: p.amount.currency }, status: 'EVIDENCE_REQUIRED', reasonCode, evidenceDueAt: due });
      emit(p.account, 'dispute.opened', evData(p, { amountMinor: p.capturedMinor - p.refundedMinor, dispute: { ref: dref, reasonCode, evidenceDueAt: due } }));
      return dref;
    },
    resolveDispute: (dref, won) => { const d = disputes.get(dref); if (!d) throw new Error(`kxref: dispute ${dref} unknown`); d.status = won ? 'WON' : 'LOST'; const p = pays.get(d.paymentRef)!; emit(d.account, won ? 'dispute.won' : 'dispute.lost', evData(p, { amountMinor: d.amount.amountMinor, dispute: { ref: dref } })); },
    payment: (ref) => pays.get(ref),
    chargesFor: (pid) => charges.get(pid) ?? 0,
  };
  return { adapter: { manifest: KXREF_MANIFEST, ports }, control };
}
