import type { StateMachine } from '../domain';

/** What may trigger a transition (segregation of duties is enforced by the approval record, not here). */
export const ACTOR_CLASSES = ['SYSTEM', 'PSP', 'SCHEDULER', 'REVIEWER', 'CHECKER', 'PROVIDER'] as const;
export type ActorClass = (typeof ACTOR_CLASSES)[number];

/** Recovery claim kinds: the three sources that can create a recovery child under one payment root (R076-7). */
export const RECOVERY_CLAIM_KINDS = ['REFUND', 'DISPUTE', 'CHARGEBACK'] as const;
export type RecoveryClaimKind = (typeof RECOVERY_CLAIM_KINDS)[number];

/** Refund-recovery claim states (design 5.1). */
export const RECOVERY_STATES = ['EVALUATING', 'INELIGIBLE', 'NEEDS_REVIEW', 'ELIGIBLE', 'LIABILITY_SET', 'REFUND_FUNDED', 'RECOVERY_OPEN', 'RECOVERING', 'PAUSED_DISPUTED', 'COLLECTIONS', 'RECOVERED', 'WRITTEN_OFF', 'CANCELLED'] as const;
export type RecoveryState = (typeof RECOVERY_STATES)[number];

/**
 * Total transition table: every state is a key. Terminal states (INELIGIBLE, RECOVERED, WRITTEN_OFF, CANCELLED) never leave.
 * ELIGIBLE -> NEEDS_REVIEW is the design's "UNDECIDED liability goes to review" edge.
 */
export const RECOVERY_MACHINE: StateMachine<RecoveryState> = Object.freeze({
  EVALUATING: Object.freeze(['ELIGIBLE', 'INELIGIBLE', 'NEEDS_REVIEW'] as const),
  NEEDS_REVIEW: Object.freeze(['ELIGIBLE', 'INELIGIBLE'] as const),
  ELIGIBLE: Object.freeze(['LIABILITY_SET', 'NEEDS_REVIEW'] as const),
  LIABILITY_SET: Object.freeze(['REFUND_FUNDED', 'CANCELLED'] as const),
  REFUND_FUNDED: Object.freeze(['RECOVERY_OPEN', 'RECOVERED', 'CANCELLED'] as const),
  RECOVERY_OPEN: Object.freeze(['RECOVERING', 'PAUSED_DISPUTED', 'COLLECTIONS'] as const),
  RECOVERING: Object.freeze(['RECOVERED', 'PAUSED_DISPUTED', 'COLLECTIONS'] as const),
  PAUSED_DISPUTED: Object.freeze(['RECOVERING', 'WRITTEN_OFF', 'RECOVERED'] as const),
  COLLECTIONS: Object.freeze(['RECOVERED', 'WRITTEN_OFF'] as const),
  INELIGIBLE: Object.freeze([] as const),
  RECOVERED: Object.freeze([] as const),
  WRITTEN_OFF: Object.freeze([] as const),
  CANCELLED: Object.freeze([] as const),
});

/** The ledger posting family an edge triggers (the postings themselves are U2). */
export type RecoveryLedgerEffect = 'NONE' | 'FUND_REFUND' | 'REVERSE_FUND_REFUND' | 'ALLOCATE' | 'ADJUST' | 'RECEIPT' | 'WRITE_OFF';
export interface TransitionMeta<E extends string> { guard: string; actor: readonly ActorClass[]; effect: E; /** Needs a maker-checker approval record. */ approval: boolean }

const m = (guard: string, actor: readonly ActorClass[], effect: RecoveryLedgerEffect = 'NONE', approval = false): TransitionMeta<RecoveryLedgerEffect> => Object.freeze({ guard, actor: Object.freeze(actor), effect, approval });

/** One entry per edge of RECOVERY_MACHINE (a test keeps the two in step): guard, allowed actor classes, ledger effect, approval need. */
export const RECOVERY_TRANSITIONS: Readonly<Record<string, TransitionMeta<RecoveryLedgerEffect>>> = Object.freeze({
  'EVALUATING->ELIGIBLE': m('policy decision: gate active, window, amount, payment state', ['SYSTEM']),
  'EVALUATING->INELIGIBLE': m('policy decision: outside window, over cap or invalid', ['SYSTEM']),
  'EVALUATING->NEEDS_REVIEW': m('policy decision: undecided liability, cap exceeded or risk', ['SYSTEM']),
  'NEEDS_REVIEW->ELIGIBLE': m('reviewer decision', ['REVIEWER', 'CHECKER'], 'NONE', true),
  'NEEDS_REVIEW->INELIGIBLE': m('reviewer decision', ['REVIEWER', 'CHECKER'], 'NONE', true),
  'ELIGIBLE->LIABILITY_SET': m('pure attribution (PLATFORM or PROVIDER split)', ['SYSTEM']),
  'ELIGIBLE->NEEDS_REVIEW': m('liability undecided', ['SYSTEM']),
  'LIABILITY_SET->REFUND_FUNDED': m('PSP refund accepted', ['PSP', 'SYSTEM'], 'FUND_REFUND'),
  'LIABILITY_SET->CANCELLED': m('PSP refund failed', ['PSP', 'SYSTEM']),
  'REFUND_FUNDED->RECOVERY_OPEN': m('provider-attributed amount greater than zero', ['SYSTEM']),
  'REFUND_FUNDED->RECOVERED': m('provider-attributed amount is zero', ['SYSTEM']),
  'REFUND_FUNDED->CANCELLED': m('PSP refund reversed after funding', ['PSP', 'SYSTEM'], 'REVERSE_FUND_REFUND'),
  'RECOVERY_OPEN->RECOVERING': m('first allocation', ['SYSTEM', 'SCHEDULER'], 'ALLOCATE'),
  'RECOVERY_OPEN->PAUSED_DISPUTED': m('provider financial dispute opened', ['PROVIDER', 'REVIEWER']),
  'RECOVERY_OPEN->COLLECTIONS': m('no payout or balance to take within the period, or provider terminated', ['SCHEDULER', 'REVIEWER']),
  'RECOVERING->RECOVERED': m('outstanding equals zero', ['SYSTEM']),
  'RECOVERING->PAUSED_DISPUTED': m('provider financial dispute opened', ['PROVIDER', 'REVIEWER']),
  'RECOVERING->COLLECTIONS': m('no payout or balance to take within the period, or provider terminated', ['SCHEDULER', 'REVIEWER']),
  'PAUSED_DISPUTED->RECOVERING': m('dispute outcome: recovery resumes', ['REVIEWER', 'CHECKER'], 'ADJUST', true),
  'PAUSED_DISPUTED->WRITTEN_OFF': m('dispute outcome: write-off approved', ['CHECKER'], 'WRITE_OFF', true),
  'PAUSED_DISPUTED->RECOVERED': m('dispute outcome: debt cleared', ['REVIEWER', 'CHECKER'], 'ADJUST', true),
  'COLLECTIONS->RECOVERED': m('receipt reconciled', ['SYSTEM', 'REVIEWER'], 'RECEIPT'),
  'COLLECTIONS->WRITTEN_OFF': m('write-off approved (maker-checker, legal gate)', ['CHECKER'], 'WRITE_OFF', true),
});

export const isTerminalRecoveryState = (s: RecoveryState): boolean => RECOVERY_MACHINE[s].length === 0;
/** States in which money may be allocated against the claim. */
export const RECOVERY_ALLOCATABLE_STATES: readonly RecoveryState[] = Object.freeze(['RECOVERY_OPEN', 'RECOVERING'] as const);
