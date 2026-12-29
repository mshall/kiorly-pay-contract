import type { Money } from '../money';
import { approvalTiersOf, type PolicyInput } from './lookup';

/** Approver functions (segregation of duties). The release authority per hold class is a set of functions that must each be present. */
export const APPROVER_FUNCTIONS = ['FINANCE', 'RISK', 'COMPLIANCE', 'LEGAL', 'OPS', 'CHECKER'] as const;
export type ApproverFunction = (typeof APPROVER_FUNCTIONS)[number];

export interface Approval { approverId: string; function: ApproverFunction; /** The approver passed a fresh step-up (MFA) for this action. */ mfaFresh: boolean }

export interface ApprovalRequest {
  makerId: string;
  amount: Money;
  approvals: readonly Approval[];
  /** Functions that must each be covered by at least one approval. */
  requiredFunctions?: readonly ApproverFunction[];
  /** Fresh MFA is demanded for every approver unless explicitly turned off by configuration (default: demanded). */
  requireFreshMfa?: boolean;
  /** The approvers needed in addition to the maker. Default 1 (a two-person rule). Tiers can only raise it. */
  minApprovers?: number;
}

export type ApprovalViolation = 'MAKER_IS_APPROVER' | 'DUPLICATE_APPROVER' | 'NOT_ENOUGH_APPROVERS' | 'MISSING_FUNCTION' | 'MFA_NOT_FRESH' | 'EMPTY_MAKER';
export interface ApprovalDecision { ok: boolean; violations: ApprovalViolation[]; requiredApprovers: number; missingFunctions: ApproverFunction[] }

/**
 * Approvers required for an amount. Default is always two persons (maker plus one checker). The `approval.thresholds` tiers can only RAISE the number,
 * so they apply even while UNVALIDATED (a tightening is never a legal risk); a tier for another currency is ignored (currency isolation).
 */
export function requiredApproverCount(policy: PolicyInput | undefined, country: string | undefined, amount: Money, floor = 1): number {
  let n = Math.max(1, floor);
  const tiers = policy && country ? approvalTiersOf(policy, country) : [];
  for (const t of tiers) if (t.currency === amount.currency && Math.abs(amount.amountMinor) >= t.atOrAboveMinor && t.requiredApprovers > n) n = t.requiredApprovers;
  return n;
}

/** Maker-checker evaluation: the maker is never an approver, approvers are distinct, enough of them, every required function covered, fresh MFA each. */
export function evaluateApproval(req: ApprovalRequest): ApprovalDecision {
  const violations = new Set<ApprovalViolation>();
  const need = Math.max(1, req.minApprovers ?? 1);
  if (!req.makerId) violations.add('EMPTY_MAKER');
  const ids = req.approvals.map((a) => a.approverId);
  if (ids.some((id) => id === req.makerId)) violations.add('MAKER_IS_APPROVER');
  if (new Set(ids).size !== ids.length) violations.add('DUPLICATE_APPROVER');
  const distinctOthers = new Set(ids.filter((id) => id && id !== req.makerId));
  if (distinctOthers.size < need) violations.add('NOT_ENOUGH_APPROVERS');
  if ((req.requireFreshMfa ?? true) && req.approvals.some((a) => !a.mfaFresh)) violations.add('MFA_NOT_FRESH');
  const covered = new Set(req.approvals.filter((a) => a.approverId !== req.makerId).map((a) => a.function));
  const missingFunctions = (req.requiredFunctions ?? []).filter((f) => !covered.has(f));
  if (missingFunctions.length) violations.add('MISSING_FUNCTION');
  return { ok: violations.size === 0, violations: [...violations].sort(), requiredApprovers: need, missingFunctions: [...missingFunctions] };
}
