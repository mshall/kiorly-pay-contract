import type { StateMachine } from '../domain';
import { HOLD_CLASSES, type HoldClass } from '../policy/params';
import type { ApproverFunction } from '../policy/approval';
import type { Money } from '../money';
import type { ActorClass } from '../recovery/machine';

export { HOLD_CLASSES, type HoldClass };

/** Payout-hold states (design 5.2). CLOSED is the only terminal state: RELEASED and CONVERTED still end in CLOSED once the remainder is zero. */
export const HOLD_STATES = ['PROPOSED', 'ACTIVE', 'REVIEW_DUE', 'APPEALED', 'PARTIALLY_RELEASED', 'RELEASED', 'CONVERTED', 'ORDER_PENDING', 'CLOSED'] as const;
export type HoldState = (typeof HOLD_STATES)[number];

/**
 * Total transition table. Edges beyond the design's explicit list, all conservative and recorded in CHANGELOG 2.3.0:
 *  - PARTIALLY_RELEASED keeps the remainder held, so it behaves like ACTIVE (review, further partial release, appeal, conversion, order, release, close);
 *  - RELEASED and CONVERTED end in CLOSED (zero remainder); ORDER_PENDING can return to ACTIVE when the order is withdrawn, or end in CLOSED when honoured.
 * Nothing leaves CLOSED. No edge exists from any state to a forfeiture or to a Kiorly account: there is no such state.
 */
export const HOLD_MACHINE: StateMachine<HoldState> = Object.freeze({
  PROPOSED: Object.freeze(['ACTIVE', 'CLOSED'] as const),
  ACTIVE: Object.freeze(['REVIEW_DUE', 'PARTIALLY_RELEASED', 'RELEASED', 'APPEALED', 'CONVERTED', 'ORDER_PENDING', 'CLOSED'] as const),
  REVIEW_DUE: Object.freeze(['ACTIVE', 'PARTIALLY_RELEASED', 'RELEASED', 'APPEALED', 'CONVERTED', 'CLOSED'] as const),
  APPEALED: Object.freeze(['ACTIVE', 'RELEASED', 'PARTIALLY_RELEASED', 'CLOSED'] as const),
  PARTIALLY_RELEASED: Object.freeze(['PARTIALLY_RELEASED', 'REVIEW_DUE', 'RELEASED', 'APPEALED', 'CONVERTED', 'ORDER_PENDING', 'CLOSED'] as const),
  RELEASED: Object.freeze(['CLOSED'] as const),
  CONVERTED: Object.freeze(['CLOSED'] as const),
  ORDER_PENDING: Object.freeze(['ACTIVE', 'RELEASED', 'PARTIALLY_RELEASED', 'CLOSED'] as const),
  CLOSED: Object.freeze([] as const),
});

/** The ledger movement family of an edge. There is deliberately no forfeiture or "to Kiorly" effect. */
export type HoldLedgerEffect = 'NONE' | 'PLACE' | 'RELEASE' | 'CONVERT_TO_RECOVERY' | 'LEGAL_DISPOSITION';
export interface HoldTransitionMeta { guard: string; actor: readonly ActorClass[]; effect: HoldLedgerEffect; approval: boolean }
const m = (guard: string, actor: readonly ActorClass[], effect: HoldLedgerEffect = 'NONE', approval = false): HoldTransitionMeta => Object.freeze({ guard, actor: Object.freeze(actor), effect, approval });

export const HOLD_TRANSITIONS: Readonly<Record<string, HoldTransitionMeta>> = Object.freeze({
  'PROPOSED->ACTIVE': m('checker with fresh MFA, or an automated rule for classes the validated policy allows to auto-place', ['CHECKER', 'SYSTEM'], 'PLACE', true),
  'PROPOSED->CLOSED': m('proposal withdrawn or rejected by the checker', ['CHECKER', 'REVIEWER']),
  'ACTIVE->REVIEW_DUE': m('reviewDueAt reached (escalation only; never releases, never forfeits)', ['SCHEDULER']),
  'ACTIVE->PARTIALLY_RELEASED': m('checker approval; undisputed amount from computeReleasable', ['CHECKER'], 'RELEASE', true),
  'ACTIVE->RELEASED': m('checker approval; class release authority', ['CHECKER'], 'RELEASE', true),
  'ACTIVE->APPEALED': m('provider appeal accepted for review', ['PROVIDER', 'REVIEWER']),
  'ACTIVE->CONVERTED': m('approved attribution to a recovery claim', ['CHECKER'], 'CONVERT_TO_RECOVERY', true),
  'ACTIVE->ORDER_PENDING': m('regulatory or judicial order with a legal reference', ['REVIEWER', 'CHECKER']),
  'ACTIVE->CLOSED': m('zero remainder', ['SYSTEM']),
  'REVIEW_DUE->ACTIVE': m('review outcome keeps the hold and sets a new reviewDueAt', ['REVIEWER', 'CHECKER']),
  'REVIEW_DUE->PARTIALLY_RELEASED': m('checker approval; undisputed amount', ['CHECKER'], 'RELEASE', true),
  'REVIEW_DUE->RELEASED': m('checker approval; class release authority', ['CHECKER'], 'RELEASE', true),
  'REVIEW_DUE->APPEALED': m('provider appeal accepted for review', ['PROVIDER', 'REVIEWER']),
  'REVIEW_DUE->CONVERTED': m('approved attribution to a recovery claim', ['CHECKER'], 'CONVERT_TO_RECOVERY', true),
  'REVIEW_DUE->CLOSED': m('zero remainder', ['SYSTEM']),
  'APPEALED->ACTIVE': m('appeal decision with written reason: hold kept', ['REVIEWER', 'CHECKER'], 'NONE', true),
  'APPEALED->RELEASED': m('appeal decision with written reason: released', ['CHECKER'], 'RELEASE', true),
  'APPEALED->PARTIALLY_RELEASED': m('appeal decision with written reason: partly released', ['CHECKER'], 'RELEASE', true),
  'APPEALED->CLOSED': m('zero remainder', ['SYSTEM']),
  'PARTIALLY_RELEASED->PARTIALLY_RELEASED': m('further partial release (checker approval)', ['CHECKER'], 'RELEASE', true),
  'PARTIALLY_RELEASED->REVIEW_DUE': m('reviewDueAt reached', ['SCHEDULER']),
  'PARTIALLY_RELEASED->RELEASED': m('release of the remainder (checker approval)', ['CHECKER'], 'RELEASE', true),
  'PARTIALLY_RELEASED->APPEALED': m('provider appeal accepted for review', ['PROVIDER', 'REVIEWER']),
  'PARTIALLY_RELEASED->CONVERTED': m('approved attribution to a recovery claim', ['CHECKER'], 'CONVERT_TO_RECOVERY', true),
  'PARTIALLY_RELEASED->ORDER_PENDING': m('regulatory or judicial order with a legal reference', ['REVIEWER', 'CHECKER']),
  'PARTIALLY_RELEASED->CLOSED': m('zero remainder', ['SYSTEM']),
  'RELEASED->CLOSED': m('zero remainder', ['SYSTEM']),
  'CONVERTED->CLOSED': m('zero remainder', ['SYSTEM']),
  'ORDER_PENDING->ACTIVE': m('order withdrawn or not honoured: the hold continues', ['REVIEWER', 'CHECKER'], 'NONE', true),
  'ORDER_PENDING->RELEASED': m('order lifted: released to the provider', ['CHECKER'], 'RELEASE', true),
  'ORDER_PENDING->PARTIALLY_RELEASED': m('order honoured in part under a recorded legal basis with two approvers', ['CHECKER'], 'LEGAL_DISPOSITION', true),
  'ORDER_PENDING->CLOSED': m('order honoured in full under a recorded legal basis with two approvers (inactive until validated)', ['CHECKER'], 'LEGAL_DISPOSITION', true),
});

export const isTerminalHoldState = (s: HoldState): boolean => HOLD_MACHINE[s].length === 0;
/** States in which a hold keeps money from being paid out. PROPOSED does not block (it is not placed yet), nor do RELEASED, CONVERTED and CLOSED. */
export const HOLD_BLOCKING_STATES: readonly HoldState[] = Object.freeze(['ACTIVE', 'REVIEW_DUE', 'APPEALED', 'PARTIALLY_RELEASED', 'ORDER_PENDING'] as const);

// ---------------------------------------------------------------------------------------------------------------------
// Scope and class matrix
// ---------------------------------------------------------------------------------------------------------------------
export const HOLD_SCOPE_KINDS = ['PROVIDER_FULL', 'PROVIDER_PARTIAL', 'TRANSACTION', 'DISPUTED_AMOUNT'] as const;
export type HoldScopeKind = (typeof HOLD_SCOPE_KINDS)[number];
export type HoldScope =
  | { kind: 'PROVIDER_FULL' }
  | { kind: 'PROVIDER_PARTIAL'; amount: Money }
  | { kind: 'TRANSACTION'; paymentIds: readonly string[] }
  | { kind: 'DISPUTED_AMOUNT'; disputeId: string; amount: Money };

/** Who may place a hold of a class. SYSTEM is an automated rule. */
export const HOLD_PLACERS = ['OPS', 'RISK', 'COMPLIANCE', 'LEGAL', 'CHECKER', 'SYSTEM'] as const;
export type HoldPlacer = (typeof HOLD_PLACERS)[number];

export interface HoldClassRule {
  placers: readonly HoldPlacer[];
  /** Structural capability only: whether the class may EVER be auto-placed. Actually doing so also needs the validated policy and its gate. */
  canAutoPlace: boolean;
  allowedScopes: readonly HoldScopeKind[];
  partialRelease: boolean;
  /** Functions that must each approve a release or conversion. */
  releaseFunctions: readonly ApproverFunction[];
  /** Approvers needed besides the maker (a floor; amount tiers can only raise it). */
  minApprovers: number;
  /** A won dispute releases the disputed amount without an approver (it is the provider's own money). */
  autoReleaseOnDisputeWon: boolean;
}
const ALL_SCOPES = HOLD_SCOPE_KINDS;
/** Design 5.2 class behaviour matrix as structure. Every threshold, period and wording is a policy parameter, none lives here. */
export const HOLD_CLASS_RULES: Readonly<Record<HoldClass, HoldClassRule>> = Object.freeze({
  LICENCE_EXPIRY: { placers: ['OPS', 'SYSTEM'], canAutoPlace: true, allowedScopes: ALL_SCOPES, partialRelease: true, releaseFunctions: ['FINANCE', 'CHECKER'], minApprovers: 1, autoReleaseOnDisputeWon: false },
  ADMIN_SUSPENSION: { placers: ['OPS'], canAutoPlace: false, allowedScopes: ALL_SCOPES, partialRelease: true, releaseFunctions: ['FINANCE', 'CHECKER'], minApprovers: 1, autoReleaseOnDisputeWon: false },
  SUSPECTED_FRAUD: { placers: ['RISK', 'SYSTEM'], canAutoPlace: true, allowedScopes: ALL_SCOPES, partialRelease: true, releaseFunctions: ['RISK', 'CHECKER'], minApprovers: 1, autoReleaseOnDisputeWon: false },
  CONFIRMED_FRAUD: { placers: ['RISK', 'CHECKER'], canAutoPlace: false, allowedScopes: ALL_SCOPES, partialRelease: true, releaseFunctions: ['COMPLIANCE', 'LEGAL'], minApprovers: 2, autoReleaseOnDisputeWon: false },
  FINANCIAL_DISPUTE: { placers: ['SYSTEM', 'OPS'], canAutoPlace: true, allowedScopes: ['DISPUTED_AMOUNT'], partialRelease: true, releaseFunctions: ['FINANCE', 'CHECKER'], minApprovers: 1, autoReleaseOnDisputeWon: true },
  COMPLIANCE_INVESTIGATION: { placers: ['COMPLIANCE'], canAutoPlace: false, allowedScopes: ALL_SCOPES, partialRelease: true, releaseFunctions: ['COMPLIANCE', 'CHECKER'], minApprovers: 1, autoReleaseOnDisputeWon: false },
  REGULATORY_OR_JUDICIAL_ORDER: { placers: ['LEGAL'], canAutoPlace: false, allowedScopes: ALL_SCOPES, partialRelease: true, releaseFunctions: ['LEGAL'], minApprovers: 2, autoReleaseOnDisputeWon: false },
  PERMANENT_TERMINATION: { placers: ['OPS', 'CHECKER'], canAutoPlace: false, allowedScopes: ['PROVIDER_FULL'], partialRelease: false, releaseFunctions: ['FINANCE', 'CHECKER'], minApprovers: 1, autoReleaseOnDisputeWon: false },
});
