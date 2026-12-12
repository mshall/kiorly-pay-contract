/**
 * Thin signed HTTP client for the product payment API. Server-side use only (it holds the PRODUCT key secret, never a provider credential).
 * Signing reuses the platform's product-key HMAC from @kiorly/contracts: pass `signControlPlaneRequest` as `signer`, so the canonical string,
 * headers (the product-key header, X-Kiorly-Timestamp, X-Kiorly-Nonce, X-Kiorly-Signature) and nonce rules stay defined in exactly one place.
 * Every POST carries an Idempotency-Key (required by the API; the same key with a different body is refused 409 IDEMPOTENCY_KEY_REUSED).
 */
import { IDEMPOTENCY_KEY_PATTERN, KIORLY_PAY_API_BASE_PATH, type AvailableMethodsQuery, type AvailableMethodsResponse, type CancelPaymentLinkRequest, type CancelRequest, type ChargeSavedMethodRequest, type RevokeSavedMethodRequest, type SavedMethodList, type SavedMethodOwnerQuery, type CaptureRequest, type ConfirmPaymentIntentRequest, type CreatePaymentIntentRequest, type CreatePaymentLinkRequest, type CreateRefundRequest, type MethodInput, type PayApiErrorBody, type PaymentIntentView, type PaymentLinkView, type RefundView, type SavedMethodView } from './types';

/** Shape of `signControlPlaneRequest` from @kiorly/contracts (only what the client needs). */
export type ControlPlaneSigner = (input: { productKey: string; productSecret: string; method: string; path: string; body?: string; timestamp?: string | number; nonce?: string }) => { headers: Record<string, string> };
export type ClientFetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{ status: number; text(): Promise<string> }>;

export interface PayClientOptions {
  /** Origin of the Kiorly API, e.g. https://api.kiorly.example (the base path is appended). */
  baseUrl: string;
  productKey: string;
  productSecret: string;
  signer: ControlPlaneSigner;
  fetch?: ClientFetch;
  timeoutMs?: number;
  /** Generates idempotency keys when the caller gives none (callers SHOULD pass a key derived from their own operation id). */
  newKey?: () => string;
  basePath?: string;
}
export class PayApiError extends Error {
  constructor(readonly status: number, readonly body: PayApiErrorBody) { super(`${status} ${body.code}: ${body.message}`); this.name = 'PayApiError'; }
}
export interface CallOptions { idempotencyKey?: string; correlationId?: string }

const enc = encodeURIComponent;
export function createPayClient(o: PayClientOptions) {
  if (/(sk_live_|sk_test_|egy_sk_)/.test(`${o.productKey}${o.productSecret}`)) throw new Error('a provider secret key was passed to the product client; products never hold provider credentials');
  const f: ClientFetch = o.fetch ?? ((url, init) => globalThis.fetch(url, init));
  const base = o.basePath ?? KIORLY_PAY_API_BASE_PATH;
  const newKey = o.newKey ?? (() => globalThis.crypto.randomUUID());
  async function call<T>(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown, c: CallOptions = {}): Promise<T> {
    const fullPath = `${base}${path}`; const raw = body === undefined ? '' : JSON.stringify(body);
    const signed = o.signer({ productKey: o.productKey, productSecret: o.productSecret, method, path: fullPath.split('?')[0]!, body: raw });
    const key = method !== 'GET' ? c.idempotencyKey ?? newKey() : undefined;
    if (key !== undefined && !IDEMPOTENCY_KEY_PATTERN.test(key)) throw new Error('Idempotency-Key must be 8-120 characters of [A-Za-z0-9_.:-]');
    const headers: Record<string, string> = { accept: 'application/json', ...signed.headers, ...(raw ? { 'content-type': 'application/json' } : {}), ...(c.correlationId ? { 'x-correlation-id': c.correlationId } : {}), ...(key !== undefined ? { 'Idempotency-Key': key } : {}) };
    const ac = new AbortController(); const t = setTimeout(() => ac.abort(), o.timeoutMs ?? 15000);
    try {
      const res = await f(`${o.baseUrl.replace(/\/+$/, '')}${fullPath}`, { method, headers, ...(raw ? { body: raw } : {}), signal: ac.signal });
      const text = await res.text(); const json = text ? JSON.parse(text) : undefined;
      if (res.status >= 400) throw new PayApiError(res.status, json && typeof json.code === 'string' ? json : { code: 'INTERNAL', message: `HTTP ${res.status}` });
      return json as T;
    } finally { clearTimeout(t); }
  }
  /** Additive alias: the patient reference travels under both the new and the legacy wire name until the API drops the old one. */
  const bothPatientRefs = <T extends object>(o: T): T => {
    const r = o as { kiorlyPatientRef?: string; kiorexPatientRef?: string };
    const ref = r.kiorlyPatientRef ?? r.kiorexPatientRef;
    return ref === undefined ? o : { ...o, kiorlyPatientRef: ref, kiorexPatientRef: ref };
  };
  const withCustomer = <T extends { customer?: object }>(x: T): T => (x.customer ? { ...x, customer: bothPatientRefs(x.customer) } : x);
  const q = (x: Record<string, string | number | undefined>) => Object.entries(x).filter(([, v]) => v !== undefined).map(([k, v]) => `${enc(k)}=${enc(String(v))}`).join('&');
  const fam = (m: MethodInput) => (typeof m === 'string' ? m : m.family);
  const withMethod = <T extends { method?: MethodInput }>(x: T) => (x.method === undefined ? x : { ...x, method: fam(x.method) });
  return {
    listMethods: (x: AvailableMethodsQuery) => call<AvailableMethodsResponse>('GET', `/methods?${q({ ...x })}`),
    createIntent: (x: CreatePaymentIntentRequest, c?: CallOptions) => call<PaymentIntentView>('POST', '/payment-intents', withMethod(x), c),
    getIntent: (id: string, orgId: string) => call<PaymentIntentView>('GET', `/payment-intents/${enc(id)}?${q({ orgId })}`),
    confirmIntent: (id: string, x: ConfirmPaymentIntentRequest, c?: CallOptions) => call<PaymentIntentView>('POST', `/payment-intents/${enc(id)}/confirm`, withMethod(x), c),
    captureIntent: (id: string, x: CaptureRequest, c?: CallOptions) => call<PaymentIntentView>('POST', `/payment-intents/${enc(id)}/capture`, x, c),
    cancelIntent: (id: string, x: CancelRequest, c?: CallOptions) => call<PaymentIntentView>('POST', `/payment-intents/${enc(id)}/cancel`, x, c),
    createRefund: (intentId: string, x: CreateRefundRequest, c?: CallOptions) => call<RefundView>('POST', `/payment-intents/${enc(intentId)}/refunds`, x, c),
    getRefund: (id: string, orgId: string) => call<RefundView>('GET', `/refunds/${enc(id)}?${q({ orgId })}`),
    listSavedMethods: (orgId: string, owner: SavedMethodOwnerQuery) => call<SavedMethodList>('GET', `/saved-methods?${q({ orgId, ...bothPatientRefs(owner) })}`),
    chargeSavedMethod: (id: string, x: ChargeSavedMethodRequest, c?: CallOptions) => call<PaymentIntentView>('POST', `/saved-methods/${enc(id)}/charges`, withCustomer(x), c),
    revokeSavedMethod: (id: string, x: RevokeSavedMethodRequest, c?: CallOptions) => call<SavedMethodView>('POST', `/saved-methods/${enc(id)}/revoke`, withCustomer(x), c),
    /** @deprecated 1.3.0: the server revokes with POST /saved-methods/{id}/revoke; this calls revokeSavedMethod. */
    deleteSavedMethod: (id: string, orgId: string, c?: CallOptions) => call<SavedMethodView>('POST', `/saved-methods/${enc(id)}/revoke`, { orgId }, c),
    createPaymentLink: (x: CreatePaymentLinkRequest, c?: CallOptions) => call<PaymentLinkView>('POST', '/payment-links', withMethod(x), c),
    getPaymentLink: (id: string, orgId: string) => call<PaymentLinkView>('GET', `/payment-links/${enc(id)}?${q({ orgId })}`),
    cancelPaymentLink: (id: string, x: CancelPaymentLinkRequest, c?: CallOptions) => call<PaymentLinkView>('POST', `/payment-links/${enc(id)}/cancel`, x, c),
  };
}
export type PayClient = ReturnType<typeof createPayClient>;
