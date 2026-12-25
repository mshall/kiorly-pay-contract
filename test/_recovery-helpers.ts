import { testOnlyValidatedPolicy, type TestPolicyOptions } from '@kiorly/pay-contract/testkit';
import type { Money } from '../src/money';

/** Every recovery/holds test passes this: the gate refuses TEST-ONLY evidence unless a caller opts in. */
export const egp = (amountMinor: number): Money => ({ amountMinor, currency: 'EGP' });
export const sar = (amountMinor: number): Money => ({ amountMinor, currency: 'SAR' });
export const aed = (amountMinor: number): Money => ({ amountMinor, currency: 'AED' });
export const policy = (o?: TestPolicyOptions) => testOnlyValidatedPolicy(o);
export const NOW = '2026-06-30T00:00:00Z';
/** Test opt-in for TEST-ONLY evidence plus the decision instant (a gated value must be shown to be in effect). */
export const OPT = { allowTestOnly: true, now: NOW } as const;
export const daysAgo = (d: number, from = NOW): string => new Date(Date.parse(from) - d * 86_400_000).toISOString();
export const daysAhead = (d: number, from = NOW): string => new Date(Date.parse(from) + d * 86_400_000).toISOString();
import type { HoldView } from '@kiorly/pay-contract/holds';
export const hold = (o: Partial<HoldView> = {}): HoldView => ({
  holdId: 'h1', providerId: 'prov1', holdClass: 'ADMIN_SUSPENSION', scope: { kind: 'PROVIDER_PARTIAL', amount: egp(5000) }, state: 'ACTIVE', placed: egp(5000), released: egp(0), converted: egp(0), disposed: egp(0),
  reason: 'review', reviewDueAt: daysAhead(10), ledgerMoved: true, ...o,
});
