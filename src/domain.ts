/**
 * Canonical payment domain (mandate section 9): provider-independent types and explicit state machines. Pure types and transition tables;
 * persistence, ids and posting belong to the orchestration core (WS2, kiorly-marketplace). Internal ids are always separate from provider ids,
 * and every attempt keeps the provider, account, adapter version, merchant account, configuration version and routing decision it ran with.
 */
import type { FailureClass } from './failure';
import type { CheckoutAction, MethodFamily } from './methods';
import type { Money } from './money';
import type { PayMode } from './capabilities';

export interface ProviderReference { providerId: string; providerAccountId: string; kind: 'order' | 'transaction' | 'session' | 'refund' | 'payout' | 'dispute' | 'token' | 'mandate' | 'settlement'; ref: string }

export interface MerchantRef { product: string; orgId: string; merchantId?: string; branchId?: string }

// ---------------------------------------------------------------------------------------------------------------------
// State machines
// ---------------------------------------------------------------------------------------------------------------------
export type StateMachine<S extends string> = Readonly<Record<S, readonly S[]>>;

export const PAYMENT_INTENT_STATES = ['REQUIRES_METHOD', 'REQUIRES_ACTION', 'PROCESSING', 'AUTHORIZED', 'SUCCEEDED', 'PARTIALLY_REFUNDED', 'REFUNDED', 'CANCELED', 'FAILED', 'UNKNOWN'] as const;
export type PaymentIntentStatus = (typeof PAYMENT_INTENT_STATES)[number];
/** FAILED is terminal for the attempt that failed; an intent in FAILED may get a new attempt (back to REQUIRES_METHOD / PROCESSING) because nothing was charged. UNKNOWN never goes to FAILED without an inquiry result. */
export const PAYMENT_INTENT_MACHINE: StateMachine<PaymentIntentStatus> = Object.freeze({
  REQUIRES_METHOD: ['REQUIRES_ACTION', 'PROCESSING', 'AUTHORIZED', 'SUCCEEDED', 'CANCELED', 'FAILED', 'UNKNOWN'],
  REQUIRES_ACTION: ['PROCESSING', 'AUTHORIZED', 'SUCCEEDED', 'CANCELED', 'FAILED', 'UNKNOWN', 'REQUIRES_METHOD'],
  PROCESSING: ['REQUIRES_ACTION', 'AUTHORIZED', 'SUCCEEDED', 'FAILED', 'UNKNOWN', 'CANCELED'],
  AUTHORIZED: ['SUCCEEDED', 'CANCELED', 'UNKNOWN'],
  SUCCEEDED: ['PARTIALLY_REFUNDED', 'REFUNDED'],
  PARTIALLY_REFUNDED: ['PARTIALLY_REFUNDED', 'REFUNDED'],
  REFUNDED: [],
  CANCELED: [],
  FAILED: ['REQUIRES_METHOD', 'PROCESSING', 'REQUIRES_ACTION'],
  UNKNOWN: ['PROCESSING', 'REQUIRES_ACTION', 'AUTHORIZED', 'SUCCEEDED', 'FAILED', 'CANCELED'],
});

export const PAYMENT_ATTEMPT_STATES = ['CREATED', 'SUBMITTED', 'REQUIRES_ACTION', 'PENDING', 'AUTHORIZED', 'CAPTURED', 'VOIDED', 'FAILED', 'CANCELED', 'UNKNOWN'] as const;
export type PaymentAttemptStatus = (typeof PAYMENT_ATTEMPT_STATES)[number];
export const PAYMENT_ATTEMPT_MACHINE: StateMachine<PaymentAttemptStatus> = Object.freeze({
  CREATED: ['SUBMITTED', 'FAILED', 'CANCELED'],
  SUBMITTED: ['REQUIRES_ACTION', 'PENDING', 'AUTHORIZED', 'CAPTURED', 'FAILED', 'CANCELED', 'UNKNOWN'],
  REQUIRES_ACTION: ['PENDING', 'AUTHORIZED', 'CAPTURED', 'FAILED', 'CANCELED', 'UNKNOWN'],
  PENDING: ['AUTHORIZED', 'CAPTURED', 'FAILED', 'CANCELED', 'UNKNOWN'],
  AUTHORIZED: ['CAPTURED', 'VOIDED', 'UNKNOWN'],
  CAPTURED: [],
  VOIDED: [],
  FAILED: [],
  CANCELED: [],
  UNKNOWN: ['PENDING', 'AUTHORIZED', 'CAPTURED', 'VOIDED', 'FAILED', 'CANCELED'],
});

export const REFUND_STATES = ['REQUESTED', 'SUBMITTED', 'PENDING', 'SUCCEEDED', 'FAILED', 'UNKNOWN'] as const;
export type RefundStatus = (typeof REFUND_STATES)[number];
export const REFUND_MACHINE: StateMachine<RefundStatus> = Object.freeze({
  REQUESTED: ['SUBMITTED', 'FAILED'],
  SUBMITTED: ['PENDING', 'SUCCEEDED', 'FAILED', 'UNKNOWN'],
  PENDING: ['SUCCEEDED', 'FAILED', 'UNKNOWN'],
  SUCCEEDED: [],
  FAILED: [],
  UNKNOWN: ['PENDING', 'SUCCEEDED', 'FAILED'],
});

/** Mandate section 22. SUBMITTED is not evidence of receipt; CONFIRMED needs the rail's confirmation; RECONCILED needs a matched statement line. */
export const PAYOUT_STATES = ['REQUESTED', 'APPROVED', 'SUBMITTED', 'PROCESSING', 'CONFIRMED', 'FAILED', 'RETURNED', 'RECONCILED', 'CANCELED'] as const;
export type PayoutStatus = (typeof PAYOUT_STATES)[number];
export const PAYOUT_MACHINE: StateMachine<PayoutStatus> = Object.freeze({
  REQUESTED: ['APPROVED', 'CANCELED'],
  APPROVED: ['SUBMITTED', 'CANCELED'],
  SUBMITTED: ['PROCESSING', 'CONFIRMED', 'FAILED'],
  PROCESSING: ['CONFIRMED', 'FAILED', 'RETURNED'],
  CONFIRMED: ['RECONCILED', 'RETURNED'],
  FAILED: [],
  RETURNED: ['RECONCILED'],
  RECONCILED: [],
  CANCELED: [],
});

export const DISPUTE_STATES = ['OPENED', 'EVIDENCE_REQUIRED', 'EVIDENCE_SUBMITTED', 'UNDER_REVIEW', 'WON', 'LOST', 'ACCEPTED', 'CLOSED'] as const;
export type DisputeStatus = (typeof DISPUTE_STATES)[number];
export const DISPUTE_MACHINE: StateMachine<DisputeStatus> = Object.freeze({
  OPENED: ['EVIDENCE_REQUIRED', 'UNDER_REVIEW', 'ACCEPTED', 'WON', 'LOST'],
  EVIDENCE_REQUIRED: ['EVIDENCE_SUBMITTED', 'ACCEPTED', 'LOST'],
  EVIDENCE_SUBMITTED: ['UNDER_REVIEW', 'WON', 'LOST'],
  UNDER_REVIEW: ['WON', 'LOST'],
  WON: ['CLOSED'],
  LOST: ['CLOSED'],
  ACCEPTED: ['CLOSED'],
  CLOSED: [],
});

export const STATE_MACHINES = { intent: PAYMENT_INTENT_MACHINE, attempt: PAYMENT_ATTEMPT_MACHINE, refund: REFUND_MACHINE, payout: PAYOUT_MACHINE, dispute: DISPUTE_MACHINE } as const;

export class InvalidTransitionError extends Error {
  readonly code = 'PAY_INVALID_TRANSITION';
  constructor(readonly machine: string, readonly from: string, readonly to: string) { super(`${machine}: ${from} -> ${to} is not allowed`); this.name = 'InvalidTransitionError'; }
}
export const canTransition = <S extends string>(m: StateMachine<S>, from: S, to: S): boolean => (m[from] ?? []).includes(to);
export function assertTransition<S extends string>(name: string, m: StateMachine<S>, from: S, to: S): void { if (!canTransition(m, from, to)) throw new InvalidTransitionError(name, from, to); }
export const isTerminal = <S extends string>(m: StateMachine<S>, s: S): boolean => (m[s] ?? []).length === 0;

// ---------------------------------------------------------------------------------------------------------------------
// Entities (shapes; WS2 persists them)
// ---------------------------------------------------------------------------------------------------------------------
export interface RoutingDecision {
  id: string;
  policyVersion: string;
  configVersion: string;
  decidedAt: string;
  /** Candidates in order with the reason each was kept or excluded (explainable routing). */
  candidates: { providerId: string; providerAccountId: string; eligible: boolean; reasons: string[] }[];
  selected: { providerId: string; providerAccountId: string } | null;
  mode: PayMode;
  shadow?: boolean;
}

export interface PaymentIntent {
  id: string;
  merchant: MerchantRef;
  subject: { type: string; id: string };
  amount: Money;
  captureMode: 'AUTO' | 'MANUAL';
  status: PaymentIntentStatus;
  methodFamily?: MethodFamily;
  capturedMinor: number;
  refundedMinor: number;
  nextAction?: CheckoutAction;
  createdAt: string;
  updatedAt: string;
}

/** Everything needed to service this attempt later (refund, inquiry, dispute) even after the provider is drained or the routing changes. Never reassigned. */
export interface PaymentAttemptRecord {
  id: string;
  intentId: string;
  status: PaymentAttemptStatus;
  amount: Money;
  methodFamily: MethodFamily;
  providerId: string;
  providerAccountId: string;
  adapterVersion: string;
  merchantAccountId: string;
  configVersion: string;
  routingDecisionId: string;
  mode: PayMode;
  idempotencyKey: string;
  providerRef?: string;
  failureClass?: FailureClass;
  providerCode?: string;
  createdAt: string;
  updatedAt: string;
}

export interface RefundRecord { id: string; intentId: string; attemptId: string; amount: Money; status: RefundStatus; reason?: string; providerId: string; providerAccountId: string; providerRefundRef?: string; idempotencyKey: string; failureClass?: FailureClass; createdAt: string }
export interface DisputeRecord { id: string; intentId: string; attemptId: string; providerId: string; providerAccountId: string; providerDisputeRef: string; amount: Money; status: DisputeStatus; reasonCode?: string; evidenceDueAt?: string; openedAt: string }
export interface PayoutRecord { id: string; merchantAccountId: string; providerId: string; providerAccountId: string; amount: Money; status: PayoutStatus; beneficiaryRef: string; providerPayoutRef?: string; idempotencyKey: string; approvedBy?: string[]; createdAt: string }
export interface FeeLine { kind: 'PROVIDER_FEE' | 'PROVIDER_FEE_TAX' | 'FX' | 'CHARGEBACK_FEE' | 'OTHER'; amount: Money; source: 'PROVIDER_REPORTED' | 'COMPUTED_FROM_SCHEDULE' }
export interface SettlementLine { providerId: string; providerAccountId: string; batchRef: string; kind: 'PAYMENT' | 'REFUND' | 'CHARGEBACK' | 'FEE' | 'ADJUSTMENT' | 'RESERVE' | 'PAYOUT'; providerRef: string; gross: Money; fees: Money; net: Money; valueDate: string; settlementCurrency: string }
export interface ReconciliationLine { providerId: string; providerAccountId: string; providerRef: string; kind: 'PAYMENT' | 'REFUND' | 'CHARGEBACK' | 'VOID' | 'CAPTURE'; amount: Money; status: string; occurredAt: string; merchantReference?: string }

/** Refund guard: cumulative refunds can never exceed what was captured. */
export function refundableMinor(intent: Pick<PaymentIntent, 'capturedMinor' | 'refundedMinor'>, pendingRefundMinor = 0): number {
  return Math.max(0, intent.capturedMinor - intent.refundedMinor - pendingRefundMinor);
}
