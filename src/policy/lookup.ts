import { isParameterValidated, POLICY_COUNTRIES, type ApprovalTier, type PayParameterKey, type PayParameterValues, type PolicyCountry } from './params';
import { getParameter, type PayPolicyVersion } from './policy';

/**
 * The narrow policy input of every evaluator (founder decision 26 Dec 2026). The engine never owns a policy store: it asks a PORT for one value at one instant and must
 * cope with "no usable answer". Any answer other than `ok: true` makes ONLY the operations that depend on that value inactive (typed reason below); the engine never defaults,
 * never invents a value and never reads another country's parameter. The country policy management library (W493) and the policy store (U3) satisfy this port later.
 */
export type PolicyLookupReason =
  | 'MISSING'            // no version carries the parameter (or no version at all)
  | 'UNVALIDATED'        // present but not VALIDATED for this country (or TEST-ONLY evidence outside tests)
  | 'NO_OVERLAY'         // unknown country or no overlay for it: never falls back to another country
  | 'NO_CLOCK'           // no readable decision instant: a value cannot be shown to be in effect
  | 'NOT_ACTIVE'         // lifecycle not ACTIVE (draft, pending validation, validated, approved)
  | 'NOT_YET_EFFECTIVE'  // future dated
  | 'EXPIRED'            // past effectiveTo, or lifecycle EXPIRED
  | 'SUSPENDED'          // suspended or revoked
  | 'SUPERSEDED'
  | 'CONFLICT';          // more than one in-effect version supplies the value: ambiguous, never guessed
export const POLICY_LOOKUP_REASONS: readonly PolicyLookupReason[] = Object.freeze(['MISSING', 'UNVALIDATED', 'NO_OVERLAY', 'NO_CLOCK', 'NOT_ACTIVE', 'NOT_YET_EFFECTIVE', 'EXPIRED', 'SUSPENDED', 'SUPERSEDED', 'CONFLICT'] as const);

export type PolicyLookup<K extends PayParameterKey = PayParameterKey> =
  | { ok: true; value: PayParameterValues[K]; versionId: string }
  | { ok: false; reason: PolicyLookupReason; versionIds: string[] };

export interface PolicyLookupOptions {
  /** Tests only: accept TEST-ONLY validated fixtures. */
  allowTestOnly?: boolean;
  /** The decision instant (ISO). Evaluators that carry their own clock override it with theirs. Absent or unreadable = NO_CLOCK (fail closed). */
  now?: string;
}

export interface PayPolicyPort {
  lookup<K extends PayParameterKey>(country: string, key: K, opts?: PolicyLookupOptions): PolicyLookup<K>;
  /** Optional: approval tiers that can only TIGHTEN maker-checker (read regardless of lifecycle). Absent = none. */
  approvalTiers?(country: string): readonly ApprovalTier[];
}
/** What an evaluator accepts: a single policy document, or any port. */
export type PolicyInput = PayPolicyVersion | PayPolicyPort;
const isPort = (p: PolicyInput): p is PayPolicyPort => typeof (p as PayPolicyPort).lookup === 'function';

/** Why a version may not be used at instant `at`; null when it is ACTIVE and in effect (effectiveFrom <= at < effectiveTo). */
export function policyVersionBlock(v: PayPolicyVersion, at: string | undefined): PolicyLookupReason | null {
  const t = at === undefined ? Number.NaN : Date.parse(at);
  if (Number.isNaN(t)) return 'NO_CLOCK';
  const from = Date.parse(v.effectiveFrom);
  if (v.status === 'SUSPENDED') return 'SUSPENDED';
  if (v.status === 'EXPIRED') return 'EXPIRED';
  if (v.status === 'SUPERSEDED') return 'SUPERSEDED';
  if (v.status === 'SCHEDULED' && !Number.isNaN(from) && t < from) return 'NOT_YET_EFFECTIVE';
  if (v.status !== 'ACTIVE') return 'NOT_ACTIVE';
  if (Number.isNaN(from)) return 'NOT_ACTIVE';
  if (t < from) return 'NOT_YET_EFFECTIVE';
  if (v.effectiveTo !== undefined) { const to = Date.parse(v.effectiveTo); if (Number.isNaN(to)) return 'NOT_ACTIVE'; if (t >= to) return 'EXPIRED'; }
  return null;
}

function lookupInVersion<K extends PayParameterKey>(v: PayPolicyVersion, country: string, key: K, o: PolicyLookupOptions, ignoreLifecycle: boolean): PolicyLookup<K> {
  const fail = (reason: PolicyLookupReason): PolicyLookup<K> => ({ ok: false, reason, versionIds: [v.id] });
  if (!ignoreLifecycle) { const b = policyVersionBlock(v, o.now); if (b) return fail(b); }
  if (!(POLICY_COUNTRIES as readonly string[]).includes(country) || !v.overlays[country as PolicyCountry]) return fail('NO_OVERLAY');
  const p = getParameter(v, country as PolicyCountry, key);
  if (!p) return fail('MISSING');
  if (!isParameterValidated(p, country as PolicyCountry, o)) return fail('UNVALIDATED');
  return { ok: true, value: p.value as PayParameterValues[K], versionId: v.id };
}
const tiersOf = (v: PayPolicyVersion, country: string): readonly ApprovalTier[] => ((POLICY_COUNTRIES as readonly string[]).includes(country) ? v.overlays[country as PolicyCountry]?.['approval.thresholds']?.value?.tiers : undefined) ?? [];

/** A port over one policy document (lifecycle and effective window enforced). */
export const versionPolicyPort = (v: PayPolicyVersion): PayPolicyPort => ({ lookup: (country, key, opts = {}) => lookupInVersion(v, country, key, opts, false), approvalTiers: (c) => tiersOf(v, c) });

const BLOCK_PRIORITY: PolicyLookupReason[] = ['NO_CLOCK', 'SUSPENDED', 'EXPIRED', 'NOT_YET_EFFECTIVE', 'SUPERSEDED', 'NOT_ACTIVE'];
const USABLE_PRIORITY: PolicyLookupReason[] = ['UNVALIDATED', 'MISSING', 'NO_OVERLAY'];
/**
 * A port over several versions (a store's history). A value is usable when exactly ONE in-effect ACTIVE version supplies it VALIDATED for the country:
 * two or more is CONFLICT (ambiguous, fail closed); none is the most informative reason among the versions (never another country's value).
 */
export function multiVersionPolicyPort(versions: readonly PayPolicyVersion[]): PayPolicyPort {
  return {
    lookup(country, key, opts = {}) {
      const results = versions.map((v) => lookupInVersion(v, country, key, opts, false));
      const oks = results.filter((r): r is Extract<PolicyLookup<typeof key>, { ok: true }> => r.ok);
      if (oks.length === 1) return oks[0]!;
      const ids = versions.map((v) => v.id);
      if (oks.length > 1) return { ok: false, reason: 'CONFLICT', versionIds: oks.map((r) => r.versionId) };
      const reasons = results.map((r) => (r.ok ? 'MISSING' : r.reason));
      const usable = versions.filter((v) => policyVersionBlock(v, opts.now) === null);
      const pool: PolicyLookupReason[] = usable.length ? USABLE_PRIORITY : BLOCK_PRIORITY;
      const reason = pool.find((r) => reasons.includes(r)) ?? 'MISSING';
      return { ok: false, reason, versionIds: ids };
    },
    approvalTiers: (c) => versions.flatMap((v) => tiersOf(v, c)),
  };
}

/** Reproduce a past decision: a port over exactly the versions named in the decision, lifecycle and clock ignored (history is read, never acted on). Unknown ids are MISSING. */
export function historicalPolicyPort(versions: readonly PayPolicyVersion[], versionIds: readonly string[]): PayPolicyPort {
  const pinned = versions.filter((v) => versionIds.includes(v.id));
  return {
    lookup(country, key, opts = {}) {
      const results = pinned.map((v) => lookupInVersion(v, country, key, opts, true));
      const oks = results.filter((r): r is Extract<PolicyLookup<typeof key>, { ok: true }> => r.ok);
      if (oks.length === 1) return oks[0]!;
      if (oks.length > 1) return { ok: false, reason: 'CONFLICT', versionIds: oks.map((r) => r.versionId) };
      return { ok: false, reason: pinned.length ? (USABLE_PRIORITY.find((r) => results.some((x) => !x.ok && x.reason === r)) ?? 'MISSING') : 'MISSING', versionIds: [...versionIds] };
    },
    approvalTiers: (c) => pinned.flatMap((v) => tiersOf(v, c)),
  };
}

export const toPolicyPort = (p: PolicyInput): PayPolicyPort => (isPort(p) ? p : versionPolicyPort(p));

/** One parameter value through the port. */
export function readParameter<K extends PayParameterKey>(policy: PolicyInput, country: string, key: K, opts: PolicyLookupOptions = {}): PolicyLookup<K> {
  return toPolicyPort(policy).lookup(country, key, opts);
}
/** The value if (and only if) the port answers ok; otherwise undefined (callers that need the reason use `readParameter`). */
export function validatedValue<K extends PayParameterKey>(policy: PolicyInput, country: string, key: K, opts: PolicyLookupOptions = {}): PayParameterValues[K] | undefined {
  const r = readParameter(policy, country, key, opts);
  return r.ok ? r.value : undefined;
}
/** Approval tiers from a policy input (tightening only; never fails). */
export const approvalTiersOf = (policy: PolicyInput | undefined, country: string): readonly ApprovalTier[] => (policy ? (toPolicyPort(policy).approvalTiers?.(country) ?? []) : []);
