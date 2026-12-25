import { POLICY_COUNTRIES, TEST_ONLY_EVIDENCE_PREFIX, type PayParameter, type PayParameterKey, type PayParameterValues, type PolicyCountry } from '../policy/params';
import { emptyOverlay, type PayPolicyVersion } from '../policy/policy';

/**
 * TEST ONLY fixtures. Every value below is an arbitrary placeholder chosen to exercise the engine: it is NOT a legal, regulatory or commercial value for any country, and the
 * evidence reference starts with `TEST-ONLY`, so the legal gate refuses it unless a caller passes `allowTestOnly: true` (tests). Building one outside a test run throws.
 */
const inTestRun = (): boolean => typeof process !== 'undefined' && (process.env.NODE_ENV === 'test' || process.env.VITEST !== undefined);

export const TEST_ONLY_VALUES: { [K in PayParameterKey]: PayParameterValues[K] } = {
  'recovery.eligibilityWindow': { days: 30 },
  'recovery.liabilityRule': { default: { mode: 'PROVIDER' } },
  'recovery.commissionOnRefund': 'REVERSE_PROPORTIONAL',
  'recovery.pspFeeBearer': 'PLATFORM',
  'recovery.offsetCapPerRun': { maxBps: 5000 },
  'recovery.offsetCapPerPeriod': { maxBps: 8000, periodDays: 30 },
  'recovery.instalmentSchedule': { instalments: 4 },
  'recovery.priorityOrder': 'OLDEST_FIRST',
  'recovery.collectionsStartAfter': { days: 60 },
  'recovery.writeOffRule': { minAgeDays: 180 },
  'recovery.terminationTreatment': { applyReserveToReceivable: true, applyHeldFundsToReceivable: false },
  'recovery.providerDisputeWindow': { days: 14 },
  'reserve.rolling.percent': { bps: 1000 },
  'reserve.rolling.releaseAfter': { days: 90 },
  'reserve.risk.classes': ['HIGH'],
  'hold.reviewIntervalMax': { days: 30 },
  'hold.autoPlaceClasses': ['LICENCE_EXPIRY', 'SUSPECTED_FRAUD', 'FINANCIAL_DISPUTE'],
  'hold.partialReleaseRule': { allowed: true },
  'hold.notificationByClass': { ADMIN_SUSPENSION: { disclose: true, templateRef: 'TEST-ONLY-template' } },
  'hold.appealWindow': { days: 14 },
  'hold.escalationAfter': { days: 7 },
  'hold.orderRequiredFields': ['issuer', 'caseNumber'],
  'approval.thresholds': { tiers: [] },
  'offsetAuthorisation.contractClause': { clauseRef: 'TEST-ONLY-clause' },
};

export interface TestPolicyOptions {
  /** Keys to leave UNVALIDATED (value null). */
  unvalidated?: readonly PayParameterKey[];
  /** Replace values (still marked validated with TEST-ONLY evidence). */
  values?: { [K in PayParameterKey]?: PayParameterValues[K] };
  /** Countries to fill; others keep an empty overlay. Default: all. */
  countries?: readonly PolicyCountry[];
  id?: string;
}

/** An ACTIVE policy whose chosen countries have every parameter VALIDATED with TEST-ONLY evidence. Throws outside a test run. */
export function testOnlyValidatedPolicy(opts: TestPolicyOptions = {}): PayPolicyVersion {
  if (!inTestRun()) throw new Error('testOnlyValidatedPolicy is for tests only (NODE_ENV=test or a test runner); it refuses to run elsewhere');
  const countries = opts.countries ?? POLICY_COUNTRIES;
  const skip = new Set<PayParameterKey>(opts.unvalidated ?? []);
  const overlays: PayPolicyVersion['overlays'] = {};
  for (const c of POLICY_COUNTRIES) {
    const overlay: Record<string, unknown> = { ...emptyOverlay(c) };
    if (countries.includes(c)) {
      for (const key of Object.keys(TEST_ONLY_VALUES) as PayParameterKey[]) {
        if (skip.has(key)) continue;
        const value = (opts.values?.[key] ?? TEST_ONLY_VALUES[key]) as never;
        const p: PayParameter = { key, value, status: 'VALIDATED', validatedBy: 'TEST-ONLY-validator', evidenceRef: `${TEST_ONLY_EVIDENCE_PREFIX}:${key}`, validatedAt: '2026-01-01T00:00:00Z', countryRef: c };
        overlay[key] = p;
      }
    }
    overlays[c] = overlay as PayPolicyVersion['overlays'][PolicyCountry];
  }
  return { id: opts.id ?? 'TEST-ONLY-policy-v1', effectiveFrom: '2026-01-01T00:00:00Z', status: 'ACTIVE', makerId: 'maker-test', checkerId: 'checker-test', overlays };
}
