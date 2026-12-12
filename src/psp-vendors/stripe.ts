// Source of truth since @kiorly/pay-contract 1.0.0 (moved from kiorly-marketplace apps/api/src/common/providers/vendors/stripe.ts); consumers re-export, never copy.
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { PspEvent, PspStatus } from './psp-event';

/**
 * Stripe (TEST MODE candidate PSP: the international card path used for sandbox rehearsals and, only when the founder decides so, for non-EGP markets).
 *   env: STRIPE_API_URL (default https://api.stripe.com), STRIPE_SECRET_KEY (sk_test_... / rk_test_..., server), STRIPE_WEBHOOK_SECRET (whsec_..., Dashboard > Developers > Webhooks)
 *   checkout: POST /v1/checkout/sessions (form encoded) Authorization: Bearer <secret key>, Idempotency-Key: checkout:<paymentId> -> { id: cs_..., url }
 *             hosted page = session.url (the card is typed on checkout.stripe.com: cards never touch Kiorly servers, SAQ-A)
 *   webhook:  `Stripe-Signature: t=<unix>,v1=<hex HMAC-SHA256(whsec, "<t>.<rawBody>")>` (several v1 allowed during secret rotation), tolerance 300 s by default.
 *   refund:   POST /v1/refunds { payment_intent, amount } Idempotency-Key: refund:<refundId>   capture: POST /v1/payment_intents/<pi>/capture   void: POST /v1/payment_intents/<pi>/cancel
 *   The payment id travels in `client_reference_id` and `payment_intent_data[metadata][kiorly_payment_id]` (the legacy `kiorex_payment_id` is still written and read); Stripe signs the whole body, so it is trusted (unlike Paymob's unsigned merchant_order_id).
 */
export const stripeAuth = (secretKey: string) => ({ authorization: `Bearer ${secretKey}` });

export interface StripeSignatureParts { t: string; v1: string[] }
export function parseStripeSignature(header: string): StripeSignatureParts | null {
  const parts = header.split(',').map((p) => p.trim()).filter(Boolean);
  let t = ''; const v1: string[] = [];
  for (const p of parts) { const i = p.indexOf('='); if (i < 1) continue; const k = p.slice(0, i); const v = p.slice(i + 1); if (k === 't') t = v; else if (k === 'v1') v1.push(v); }
  return /^\d{1,12}$/.test(t) && v1.length ? { t, v1 } : null;
}
export const stripeSignature = (secret: string, t: number | string, raw: string) => createHmac('sha256', secret).update(`${t}.${raw}`, 'utf8').digest('hex');
export const stripeSignatureHeader = (secret: string, raw: string, t = Math.floor(Date.now() / 1000)) => `t=${t},v1=${stripeSignature(secret, t, raw)}`;

export function verifyStripeSignature(o: { secret: string; rawBody: string; header: string; toleranceSeconds?: number; nowSeconds?: number }): boolean {
  if (!o.secret || !o.header) return false;
  const p = parseStripeSignature(o.header); if (!p) return false;
  const tol = o.toleranceSeconds ?? 300; const now = o.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (tol > 0 && Math.abs(now - Number(p.t)) > tol) return false;
  const expected = Buffer.from(stripeSignature(o.secret, p.t, o.rawBody));
  return p.v1.some((s) => { const b = Buffer.from(s.toLowerCase()); return b.length === expected.length && timingSafeEqual(b, expected); });
}

export interface StripeCheckoutIn { paymentId: string; amountMinor: number; currency: string; capture: boolean; successUrl: string; cancelUrl: string }
export function stripeCheckoutForm(i: StripeCheckoutIn): Record<string, string> {
  return {
    mode: 'payment', client_reference_id: i.paymentId, success_url: i.successUrl, cancel_url: i.cancelUrl,
    'line_items[0][quantity]': '1', 'line_items[0][price_data][currency]': i.currency.toLowerCase(), 'line_items[0][price_data][unit_amount]': String(i.amountMinor), 'line_items[0][price_data][product_data][name]': 'Kiorly payment',
    'payment_intent_data[metadata][kiorly_payment_id]': i.paymentId, 'metadata[kiorly_payment_id]': i.paymentId, 'payment_intent_data[metadata][kiorex_payment_id]': i.paymentId, 'metadata[kiorex_payment_id]': i.paymentId,
    ...(i.capture ? {} : { 'payment_intent_data[capture_method]': 'manual' }),
  };
}
export function parseStripeSession(json: any): { pspRef: string; checkoutUrl: string } {
  if (typeof json?.id !== 'string' || typeof json?.url !== 'string' || !json.url) throw new Error('no session id / url in Stripe response');
  return { pspRef: json.id, checkoutUrl: json.url };
}
export const stripeRefundForm = (i: { paymentIntent: string; refundId: string; amountMinor: number }): Record<string, string> => ({ payment_intent: i.paymentIntent, amount: String(i.amountMinor), 'metadata[kiorly_refund_id]': i.refundId, 'metadata[kiorex_refund_id]': i.refundId });
export const stripeCaptureForm = (amountMinor: number): Record<string, string> => ({ amount_to_capture: String(amountMinor) });

const iso = (s: unknown) => (typeof s === 'number' && Number.isFinite(s) ? new Date(s * 1000).toISOString() : new Date().toISOString());
const pid = (o: any): string | undefined => { const v = o?.metadata?.kiorly_payment_id ?? o?.metadata?.kiorex_payment_id ?? o?.client_reference_id; return typeof v === 'string' && v ? v : undefined; };

/** `raw` is a VERIFIED webhook body. Unhandled event types return null (acknowledged, ignored). */
export function parseStripeEvent(raw: string): PspEvent | null {
  let e: any; try { e = JSON.parse(raw); } catch { return null; }
  const o = e?.data?.object; if (!e?.id || !o) return null;
  const base = { eventId: `stripe_${e.id}`, occurredAt: iso(e.created), ...(pid(o) ? { paymentId: pid(o) } : {}), ...(o.currency ? { currency: String(o.currency).toUpperCase() } : {}) };
  switch (e.type) {
    case 'checkout.session.completed':
    case 'checkout.session.async_payment_succeeded':
      if (o.payment_status !== 'paid' || !Number.isInteger(o.amount_total)) return null;
      return { ...base, type: 'payment.captured', pspRef: String(o.id), orderRef: String(o.id), amountMinor: o.amount_total };
    case 'checkout.session.async_payment_failed':
    case 'checkout.session.expired':
      return { ...base, type: 'payment.failed', pspRef: String(o.id), orderRef: String(o.id), amountMinor: Number.isInteger(o.amount_total) ? o.amount_total : 0 };
    case 'payment_intent.amount_capturable_updated':
      return { ...base, type: 'payment.authorized', pspRef: String(o.id), amountMinor: Number(o.amount_capturable ?? o.amount ?? 0) };
    case 'payment_intent.payment_failed':
      return { ...base, type: 'payment.failed', pspRef: String(o.id), amountMinor: Number(o.amount ?? 0) };
    case 'payment_intent.canceled':
      return { ...base, type: 'payment.voided', pspRef: String(o.id), amountMinor: Number(o.amount ?? 0) };
    case 'charge.refunded': {
      const r = o.refunds?.data?.[0]; const refunded = Number(o.amount_refunded ?? 0);
      return { ...base, eventId: `stripe_${e.id}`, type: 'refund.settled', pspRef: String(o.payment_intent ?? o.id), amountMinor: refunded, ...(r?.id ? { refundRef: String(r.id) } : {}) };
    }
    case 'refund.failed':
      return { ...base, type: 'refund.failed', pspRef: String(o.payment_intent ?? o.id), amountMinor: Number(o.amount ?? 0), refundRef: String(o.id) };
    case 'charge.dispute.created':
      return { ...base, type: 'dispute.opened', pspRef: String(o.payment_intent ?? o.charge ?? o.id), amountMinor: Number(o.amount ?? 0), dispute: { ref: String(o.id), ...(o.reason ? { reasonCode: String(o.reason).slice(0, 64) } : {}), ...(o.evidence_details?.due_by ? { evidenceDueAt: iso(o.evidence_details.due_by) } : {}) } };
    case 'charge.dispute.closed':
      return { ...base, type: o.status === 'won' ? 'dispute.won' : 'dispute.lost', pspRef: String(o.payment_intent ?? o.charge ?? o.id), amountMinor: Number(o.amount ?? 0), dispute: { ref: String(o.id) } };
    default: return null;
  }
}

/** The PSP's own view from GET /v1/checkout/sessions/<id>?expand[]=payment_intent. */
export function parseStripeStatus(json: any): PspStatus {
  if (!json || typeof json !== 'object' || !json.id) return { state: 'UNKNOWN' };
  const pi = typeof json.payment_intent === 'object' && json.payment_intent ? json.payment_intent : null;
  const common = { ...(Number.isInteger(json.amount_total) ? { amountMinor: json.amount_total as number } : {}), ...(json.currency ? { currency: String(json.currency).toUpperCase() } : {}), pspRef: String(json.id), occurredAt: iso(json.created) };
  const refunded = Number(pi?.latest_charge?.amount_refunded ?? 0);
  if (pi?.status === 'canceled') return { state: 'VOIDED', ...common };
  if (pi?.status === 'requires_capture') return { state: 'AUTHORIZED', ...common };
  if (json.status === 'expired') return { state: 'FAILED', ...common };
  if (json.payment_status === 'paid') return { state: refunded > 0 ? (refunded >= (json.amount_total ?? 0) ? 'REFUNDED' : 'PARTIALLY_REFUNDED') : 'CAPTURED', ...(refunded > 0 ? { refundedMinor: refunded } : {}), ...common };
  return { state: 'PENDING', ...common };
}

/** `sk_test_` / `rk_test_` = test mode, `sk_live_` / `rk_live_` = live. Only the public prefix is inspected. */
export const stripeKeyMode = (k: string): 'test' | 'live' | 'unknown' => (/^[sr]k_test_/.test(k) ? 'test' : /^[sr]k_live_/.test(k) ? 'live' : 'unknown');
