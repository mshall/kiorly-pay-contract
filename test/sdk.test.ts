import { describe, expect, it } from 'vitest';
import { classifyFailure, classifyHttpStatus, correlationFrom, createHttpTransport, createTokenBucket, FAILURE_POLICY, isCorrelationId, mayFailover, memoryReplayGuard, maskPans, networkPhaseOf, operationIdempotencyKey, PayProviderError, redact, redactHeaders, tokenAuth, verifyHmac, hmacDigest, type HttpFetch } from '../src/sdk';

const res = (status: number, body = '{}', headers: Record<string, string> = {}) => ({ ok: status < 300, status, text: async () => body, headers: { get: (n: string) => headers[n.toLowerCase()] ?? null } });
const connErr = () => Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });

describe('failure classes', () => {
  it('policy: only DEFINITIVE and PROVIDER_UNAVAILABLE allow failover; UNKNOWN and PENDING may have charged', () => {
    expect(Object.entries(FAILURE_POLICY).filter(([, p]) => p.failoverAllowed).map(([k]) => k).sort()).toEqual(['DEFINITIVE', 'PROVIDER_UNAVAILABLE']);
    expect(FAILURE_POLICY.UNKNOWN.mayHaveCharged && FAILURE_POLICY.PENDING.mayHaveCharged).toBe(true);
    expect(mayFailover('UNKNOWN')).toBe(false); expect(mayFailover('BUSINESS_REJECTION')).toBe(false);
  });
  it('classifies statuses, network phases and arbitrary throwables conservatively', () => {
    expect(classifyHttpStatus(200)).toBeNull(); expect(classifyHttpStatus(402)).toBe('BUSINESS_REJECTION'); expect(classifyHttpStatus(400)).toBe('DEFINITIVE');
    expect(classifyHttpStatus(429)).toBe('RETRYABLE'); expect(classifyHttpStatus(503)).toBe('RETRYABLE'); expect(classifyHttpStatus(500)).toBe('UNKNOWN'); expect(classifyHttpStatus(504)).toBe('UNKNOWN'); expect(classifyHttpStatus(302)).toBe('UNKNOWN');
    expect(networkPhaseOf(connErr())).toBe('CONNECT'); expect(networkPhaseOf(Object.assign(new Error('x'), { name: 'AbortError' }))).toBe('TIMEOUT');
    expect(classifyFailure(connErr())).toBe('PROVIDER_UNAVAILABLE'); expect(classifyFailure(new Error('boom'))).toBe('UNKNOWN'); expect(classifyFailure({ status: 422 })).toBe('DEFINITIVE');
    expect(classifyFailure(new PayProviderError({ failureClass: 'AUTH_REQUIRED', providerId: 'p', operation: 'o', message: 'm' }))).toBe('AUTH_REQUIRED');
    expect(classifyFailure({ failureClass: 'PENDING' })).toBe('PENDING'); expect(classifyFailure(null)).toBe('UNKNOWN');
  });
});

describe('transport', () => {
  const mk = (seq: (() => Promise<ReturnType<typeof res>>)[], extra: Partial<Parameters<typeof createHttpTransport>[0]> = {}) => {
    const calls: { url: string; headers: Record<string, string>; body?: string }[] = []; let i = 0; const events: string[] = [];
    const fetch: HttpFetch = async (url, init) => { calls.push({ url, headers: init.headers, body: init.body }); return seq[Math.min(i++, seq.length - 1)]!(); };
    const t = createHttpTransport({ providerId: 'acme', baseUrl: 'https://api.acme.invalid/', fetch, retry: { maxAttempts: 3, baseDelayMs: 10 }, sleep: async () => undefined, onEvent: (e) => events.push(`${e.kind}:${e.failureClass ?? e.status ?? ''}:${JSON.stringify(e.headers ?? {})}`), ...extra });
    return { t, calls, events };
  };
  it('retries a keyed POST after 503 and sends Idempotency-Key, correlation and auth headers', async () => {
    const { t, calls } = mk([async () => res(503), async () => res(200, '{"id":"x"}')], { auth: tokenAuth('test_only_secret_key_value') });
    const r = await t.request({ operation: 'refund', method: 'POST', path: '/refund', json: { a: 1 }, idempotencyKey: 'refund:r1', correlationId: 'kp-12345678' });
    expect(r.json<{ id: string }>().id).toBe('x'); expect(calls).toHaveLength(2);
    expect(calls[0]!.url).toBe('https://api.acme.invalid/refund');
    expect(calls[1]!.headers['Idempotency-Key']).toBe('refund:r1'); expect(calls[1]!.headers['x-correlation-id']).toBe('kp-12345678'); expect(calls[1]!.headers.authorization).toBe('Token test_only_secret_key_value');
  });
  it('never retries an un-keyed POST, and never retries UNKNOWN (5xx or timeout after send)', async () => {
    const a = mk([async () => res(503), async () => res(200)]);
    await expect(a.t.request({ operation: 'pay', method: 'POST', path: '/pay', json: {} })).rejects.toMatchObject({ failureClass: 'RETRYABLE' }); expect(a.calls).toHaveLength(1);
    const b = mk([async () => res(500), async () => res(200)]);
    await expect(b.t.request({ operation: 'pay', method: 'POST', path: '/pay', json: {}, idempotencyKey: 'k' })).rejects.toMatchObject({ failureClass: 'UNKNOWN', httpStatus: 500 }); expect(b.calls).toHaveLength(1);
    const c = mk([() => new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error('aborted'), { name: 'AbortError' })), 5))], { timeoutMs: 1 });
    await expect(c.t.request({ operation: 'pay', method: 'POST', path: '/pay', json: {}, idempotencyKey: 'k' })).rejects.toMatchObject({ failureClass: 'UNKNOWN' }); expect(c.calls).toHaveLength(1);
  });
  it('retries a GET after connection refused (request never left), then succeeds', async () => {
    const { t, calls } = mk([async () => { throw connErr(); }, async () => res(200, '{}')]);
    await t.request({ operation: 'status', method: 'GET', path: '/s', idempotent: true, query: { id: 'a b' } }); expect(calls).toHaveLength(2); expect(calls[0]!.url).toContain('id=a%20b');
  });
  it('observability events are redacted and carry no secret', async () => {
    const { t, events } = mk([async () => res(402)], { auth: tokenAuth('test_only_secret_key_value'), knownSecrets: ['test_only_secret_key_value'] });
    await expect(t.request({ operation: 'pay', method: 'POST', path: '/pay', json: { card_number: '4111111111111111', cvv: '123' } })).rejects.toMatchObject({ failureClass: 'BUSINESS_REJECTION' });
    const all = events.join('\n'); expect(all).not.toContain('test_only_secret_key_value'); expect(all).not.toContain('4111111111111111');
  });
});

describe('redaction, signatures, rate limit, correlation', () => {
  it('masks PANs (Luhn), secrets and drops CVV, but keeps ordinary fields like is_auth', () => {
    expect(maskPans('card 4111 1111 1111 1111 ok')).toBe('card ****1111 ok'); expect(maskPans('order 1234567890123')).toBe('order 1234567890123');
    const r = redact({ is_auth: true, api_key: 'k', nested: { cvv: '123', pan: '5123456789012346', note: 'x test_only_abc_secret y' }, list: [{ token: 't' }] }, { knownSecrets: ['test_only_abc_secret'] });
    expect(r).toEqual({ is_auth: true, api_key: '[REDACTED]', nested: { pan: '********2346', note: 'x [REDACTED] y' }, list: [{ token: '[REDACTED]' }] });
    expect(redactHeaders({ authorization: 'Bearer x', 'x-kiorly-product-key': 'pk', accept: 'a' })).toEqual({ authorization: '[REDACTED]', 'x-kiorly-product-key': '[REDACTED]', accept: 'a' });
    const cyc: Record<string, unknown> = { a: 1 }; cyc.self = cyc; expect(redact(cyc)).toEqual({ a: 1, self: '[Circular]' });
  });
  it('verifies HMAC under any active secret (rotation) and refuses others; replay guard admits once', async () => {
    const sig = hmacDigest('new_secret', 'payload');
    expect(verifyHmac({ secrets: ['old_secret', 'new_secret'], data: 'payload', given: sig.toUpperCase() })).toBe(true);
    expect(verifyHmac({ secrets: ['old_secret'], data: 'payload', given: sig })).toBe(false); expect(verifyHmac({ secrets: ['x'], data: 'p', given: '' })).toBe(false);
    let t = 0; const g = memoryReplayGuard(() => t);
    expect(await g.firstSeen('evt1', 10)).toBe(true); expect(await g.firstSeen('evt1', 10)).toBe(false); t = 11_000; expect(await g.firstSeen('evt1', 10)).toBe(true);
  });
  it('token bucket limits deterministically', () => {
    let t = 0; const b = createTokenBucket({ capacity: 2, refillPerSecond: 1, now: () => t });
    expect(b.tryTake().ok).toBe(true); expect(b.tryTake().ok).toBe(true); const r = b.tryTake(); expect(r.ok).toBe(false); expect(!r.ok && r.waitMs).toBe(1000); t = 1000; expect(b.tryTake().ok).toBe(true);
  });
  it('correlation ids are accepted only when well-formed; operation keys are deterministic', () => {
    expect(correlationFrom({ 'X-Correlation-Id': 'kp-abcdef12' })).toBe('kp-abcdef12');
    expect(correlationFrom({ 'x-correlation-id': 'bad id\n' }, () => 'fixed-uuid')).toBe('kp-fixed-uuid'); expect(isCorrelationId('short')).toBe(false);
    expect(operationIdempotencyKey({ operation: 'refund', entityId: 'rf_1' })).toBe('refund:rf_1'); expect(operationIdempotencyKey({ operation: 'pay', entityId: 'p', attempt: 2 })).toBe('pay:p:2');
  });
});
