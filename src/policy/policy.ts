import type { StateMachine } from '../domain';
import { HOLD_CLASSES, POLICY_COUNTRIES, PAY_PARAMETER_KEYS, emptyParameter, isParameterValidated, type PayParameter, type PayParameterKey, type PayParameterValues, type PolicyCountry } from './params';

/** The parameters of one country: each key optional; an absent key is the same as an empty UNVALIDATED parameter. */
export type CountryOverlay = { [K in PayParameterKey]?: PayParameter<K> };

/**
 * Policy lifecycle (founder decision 26 Dec 2026). A policy's values are usable ONLY while it is ACTIVE and in effect (effectiveFrom <= at < effectiveTo).
 * Anything else (draft, pending, validated-but-not-approved, scheduled, suspended or revoked, expired, superseded) blocks NEW dependent operations only;
 * reconciliation, release and remediation stay available (they never read a gated value). Terminal: EXPIRED, SUPERSEDED.
 */
export const POLICY_STATES = ['DRAFT', 'PENDING_VALIDATION', 'VALIDATED', 'APPROVED', 'SCHEDULED', 'ACTIVE', 'SUSPENDED', 'EXPIRED', 'SUPERSEDED'] as const;
export type PolicyStatus = (typeof POLICY_STATES)[number];
export const POLICY_MACHINE: StateMachine<PolicyStatus> = Object.freeze({
  DRAFT: Object.freeze(['PENDING_VALIDATION'] as const),
  PENDING_VALIDATION: Object.freeze(['VALIDATED', 'DRAFT'] as const),
  VALIDATED: Object.freeze(['APPROVED', 'DRAFT'] as const),
  APPROVED: Object.freeze(['SCHEDULED', 'ACTIVE', 'DRAFT'] as const),
  SCHEDULED: Object.freeze(['ACTIVE', 'SUSPENDED', 'DRAFT'] as const),
  ACTIVE: Object.freeze(['SUSPENDED', 'EXPIRED', 'SUPERSEDED'] as const),
  SUSPENDED: Object.freeze(['ACTIVE', 'EXPIRED', 'SUPERSEDED'] as const),
  EXPIRED: Object.freeze([] as const),
  SUPERSEDED: Object.freeze([] as const),
});
/** States from which a checker (different from the maker) must be recorded. */
export const POLICY_CHECKED_STATES: readonly PolicyStatus[] = Object.freeze(['APPROVED', 'SCHEDULED', 'ACTIVE', 'SUSPENDED', 'EXPIRED', 'SUPERSEDED'] as const);

/**
 * A versioned, effective-dated policy document (design section 6). Documents are append-only: a change is a new version that supersedes the old one,
 * and every decision records the `id` it used so it can be reproduced. Resolution: the country overlay is the ONLY source of a country's legal values;
 * a platform-wide value never validates a country (fail closed). Provider-class and provider overrides belong to the policy store (U3).
 */
export interface PayPolicyVersion {
  id: string;
  effectiveFrom: string;
  /** End of effect (exclusive). Absent = open ended. */
  effectiveTo?: string;
  status: PolicyStatus;
  makerId: string;
  /** Required from APPROVED on, and never equal to `makerId` (maker-checker). */
  checkerId?: string;
  supersedes?: string;
  overlays: { [C in PolicyCountry]?: CountryOverlay };
}

/** A full overlay for one country with every key present, empty and UNVALIDATED. */
export function emptyOverlay(country: PolicyCountry): CountryOverlay {
  const o: Record<string, unknown> = {};
  for (const k of PAY_PARAMETER_KEYS) o[k] = emptyParameter(k, country);
  return o as CountryOverlay;
}

/** A DRAFT policy with an empty overlay for every supported country: the shipped default. Nothing in it is validated. */
export function emptyPolicy(id: string, makerId: string, effectiveFrom: string): PayPolicyVersion {
  return { id, effectiveFrom, status: 'DRAFT', makerId, overlays: Object.fromEntries(POLICY_COUNTRIES.map((c) => [c, emptyOverlay(c)])) as PayPolicyVersion['overlays'] };
}

export function getParameter<K extends PayParameterKey>(policy: PayPolicyVersion, country: PolicyCountry, key: K): PayParameter<K> | undefined {
  const overlay = (POLICY_COUNTRIES as readonly string[]).includes(country) ? policy.overlays[country] : undefined;
  return overlay?.[key] as PayParameter<K> | undefined;
}

const isInt = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n);
const isBps = (n: unknown): n is number => isInt(n) && n >= 0 && n <= 10000;
const posInt = (n: unknown): n is number => isInt(n) && n > 0;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function capErrors(v: unknown, label: string): string[] {
  if (!isObj(v)) return [`${label}: object expected`];
  const e: string[] = [];
  if (v.maxBps !== undefined && !isBps(v.maxBps)) e.push(`${label}.maxBps must be an integer 0..10000`);
  if (v.maxMinorByCurrency !== undefined) {
    if (!isObj(v.maxMinorByCurrency)) e.push(`${label}.maxMinorByCurrency must be an object`);
    else for (const [c, n] of Object.entries(v.maxMinorByCurrency)) if (!isInt(n) || n < 0) e.push(`${label}.maxMinorByCurrency.${c} must be a non-negative integer`);
  }
  if (v.maxBps === undefined && v.maxMinorByCurrency === undefined) e.push(`${label}: at least one cap is required`);
  return e;
}
function ruleErrors(r: unknown, label: string): string[] {
  if (!isObj(r)) return [`${label}: object expected`];
  const e: string[] = [];
  if (!['PROVIDER', 'PLATFORM', 'SHARED_BPS', 'REVIEW'].includes(r.mode as string)) e.push(`${label}.mode invalid`);
  if (r.mode === 'SHARED_BPS' && !isBps(r.providerBps)) e.push(`${label}.providerBps must be an integer 0..10000 for SHARED_BPS`);
  if (r.mode !== 'SHARED_BPS' && r.providerBps !== undefined) e.push(`${label}.providerBps is only valid for SHARED_BPS`);
  return e;
}
const strList = (v: unknown, label: string): string[] => (Array.isArray(v) && v.every((s) => typeof s === 'string' && s.length > 0) ? [] : [`${label}: array of non-empty strings expected`]);
const daysOf = (v: unknown, label: string): string[] => (isObj(v) && posInt(v.days) ? [] : [`${label}.days must be a positive integer`]);

/** Shape check of a value for its key. Returns the list of problems (empty = well formed). It checks structure, never legal correctness. */
export function validateParameterValue(key: PayParameterKey, value: unknown): string[] {
  switch (key) {
    case 'recovery.eligibilityWindow': case 'recovery.collectionsStartAfter': case 'recovery.providerDisputeWindow': case 'reserve.rolling.releaseAfter':
    case 'hold.reviewIntervalMax': case 'hold.appealWindow': case 'hold.escalationAfter':
      return daysOf(value, key);
    case 'recovery.liabilityRule': {
      if (!isObj(value)) return [`${key}: object expected`];
      const e = ruleErrors(value.default, `${key}.default`);
      if (value.byReason !== undefined) { if (!isObj(value.byReason)) e.push(`${key}.byReason must be an object`); else for (const [r, rule] of Object.entries(value.byReason)) e.push(...ruleErrors(rule, `${key}.byReason.${r}`)); }
      return e;
    }
    case 'recovery.commissionOnRefund': return value === 'REVERSE_PROPORTIONAL' || value === 'PROVIDER_CARRIES' ? [] : [`${key} invalid`];
    case 'recovery.pspFeeBearer': return value === 'PLATFORM' || value === 'PROVIDER' ? [] : [`${key} invalid`];
    case 'recovery.offsetCapPerRun': return capErrors(value, key);
    case 'recovery.offsetCapPerPeriod': return [...capErrors(value, key), ...(isObj(value) && posInt(value.periodDays) ? [] : [`${key}.periodDays must be a positive integer`])];
    case 'recovery.instalmentSchedule': return isObj(value) && posInt(value.instalments) ? [] : [`${key}.instalments must be a positive integer`];
    case 'recovery.priorityOrder': return value === 'OLDEST_FIRST' || value === 'NEWEST_FIRST' || value === 'LARGEST_FIRST' ? [] : [`${key} invalid`];
    case 'recovery.writeOffRule': return isObj(value) && isInt(value.minAgeDays) && value.minAgeDays >= 0 ? [] : [`${key}.minAgeDays must be a non-negative integer`];
    case 'recovery.terminationTreatment': return isObj(value) && typeof value.applyReserveToReceivable === 'boolean' && typeof value.applyHeldFundsToReceivable === 'boolean' ? [] : [`${key}: two booleans expected`];
    case 'reserve.rolling.percent': return isObj(value) && isBps(value.bps) ? [] : [`${key}.bps must be an integer 0..10000`];
    case 'reserve.risk.classes': case 'hold.orderRequiredFields': return strList(value, key);
    case 'hold.autoPlaceClasses': return Array.isArray(value) && value.every((c) => (HOLD_CLASSES as readonly string[]).includes(c)) ? [] : [`${key}: hold classes expected`];
    case 'hold.partialReleaseRule': return isObj(value) && typeof value.allowed === 'boolean' ? [] : [`${key}.allowed must be a boolean`];
    case 'hold.notificationByClass': {
      if (!isObj(value)) return [`${key}: object expected`];
      const e: string[] = [];
      for (const [c, n] of Object.entries(value)) {
        if (!(HOLD_CLASSES as readonly string[]).includes(c)) e.push(`${key}.${c}: unknown hold class`);
        else if (!isObj(n) || typeof n.disclose !== 'boolean' || typeof n.templateRef !== 'string' || !n.templateRef) e.push(`${key}.${c}: { disclose, templateRef } expected`);
      }
      return e;
    }
    case 'approval.thresholds': {
      if (!isObj(value) || !Array.isArray(value.tiers)) return [`${key}.tiers must be an array`];
      return value.tiers.flatMap((t: unknown, i: number) => (isObj(t) && typeof t.currency === 'string' && /^[A-Z]{3}$/.test(t.currency) && isInt(t.atOrAboveMinor) && t.atOrAboveMinor >= 0 && isInt(t.requiredApprovers) && t.requiredApprovers >= 1 ? [] : [`${key}.tiers[${i}] invalid`]));
    }
    case 'offsetAuthorisation.contractClause': return isObj(value) && typeof value.clauseRef === 'string' && value.clauseRef.length > 0 ? [] : [`${key}.clauseRef must be a non-empty reference`];
    default: return [`unknown parameter key ${String(key)}`];
  }
}

export interface PolicyIssue { path: string; code: 'MAKER_IS_CHECKER' | 'CHECKER_REQUIRED' | 'KEY_MISMATCH' | 'COUNTRY_MISMATCH' | 'VALIDATED_INCOMPLETE' | 'BAD_VALUE' | 'UNKNOWN_COUNTRY' | 'UNKNOWN_KEY' | 'MISSING_EFFECTIVE_FROM' | 'BAD_EFFECTIVE_RANGE' }

/**
 * Structural validation of a policy version. It never judges legal content. Rules: PUBLISHED needs a checker different from the maker;
 * every parameter sits under its own key and country; a VALIDATED parameter is complete (value, validator, evidence reference, date) and well formed.
 */
export function validatePolicyVersion(p: PayPolicyVersion): PolicyIssue[] {
  const issues: PolicyIssue[] = [];
  if (!p.effectiveFrom) issues.push({ path: 'effectiveFrom', code: 'MISSING_EFFECTIVE_FROM' });
  if (p.effectiveTo !== undefined && !(Date.parse(p.effectiveTo) > Date.parse(p.effectiveFrom))) issues.push({ path: 'effectiveTo', code: 'BAD_EFFECTIVE_RANGE' });
  if (POLICY_CHECKED_STATES.includes(p.status)) {
    if (!p.checkerId) issues.push({ path: 'checkerId', code: 'CHECKER_REQUIRED' });
    else if (p.checkerId === p.makerId) issues.push({ path: 'checkerId', code: 'MAKER_IS_CHECKER' });
  }
  for (const [country, overlay] of Object.entries(p.overlays)) {
    if (!(POLICY_COUNTRIES as readonly string[]).includes(country)) { issues.push({ path: `overlays.${country}`, code: 'UNKNOWN_COUNTRY' }); continue; }
    for (const [key, param] of Object.entries(overlay ?? {}) as [string, PayParameter][]) {
      const path = `overlays.${country}.${key}`;
      if (!(PAY_PARAMETER_KEYS as readonly string[]).includes(key)) { issues.push({ path, code: 'UNKNOWN_KEY' }); continue; }
      if (param.key !== key) issues.push({ path, code: 'KEY_MISMATCH' });
      if (param.countryRef !== country) issues.push({ path, code: 'COUNTRY_MISMATCH' });
      if (param.status === 'VALIDATED') {
        if (!isParameterValidated(param, country as PolicyCountry, { allowTestOnly: true })) issues.push({ path, code: 'VALIDATED_INCOMPLETE' });
        else if (validateParameterValue(key as PayParameterKey, param.value).length) issues.push({ path, code: 'BAD_VALUE' });
      }
    }
  }
  return issues;
}

/** JSON Schema (draft 2020-12) of the policy document structure. Structure only: values are checked by `validateParameterValue`. */
export const PAY_POLICY_JSON_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://kiorly.com/schemas/pay-policy-version.v1.json',
  title: 'PayPolicyVersion',
  type: 'object',
  required: ['id', 'effectiveFrom', 'status', 'makerId', 'overlays'],
  additionalProperties: false,
  properties: {
    id: { type: 'string', minLength: 1 },
    effectiveFrom: { type: 'string', minLength: 1 },
    status: { enum: [...POLICY_STATES] },
    effectiveTo: { type: 'string', minLength: 1 },
    makerId: { type: 'string', minLength: 1 },
    checkerId: { type: 'string', minLength: 1 },
    supersedes: { type: 'string', minLength: 1 },
    overlays: {
      type: 'object',
      additionalProperties: false,
      propertyNames: { enum: [...POLICY_COUNTRIES] },
      patternProperties: {
        '^(EG|SA|AE)$': {
          type: 'object',
          additionalProperties: false,
          propertyNames: { enum: [...PAY_PARAMETER_KEYS] },
          patternProperties: {
            '^.+$': {
              type: 'object',
              required: ['key', 'value', 'status', 'countryRef'],
              additionalProperties: false,
              properties: {
                key: { enum: [...PAY_PARAMETER_KEYS] },
                value: {},
                status: { enum: ['UNVALIDATED', 'VALIDATED'] },
                validatedBy: { type: 'string' },
                evidenceRef: { type: 'string' },
                validatedAt: { type: 'string' },
                countryRef: { enum: [...POLICY_COUNTRIES] },
              },
            },
          },
        },
      },
    },
  },
} as const;
