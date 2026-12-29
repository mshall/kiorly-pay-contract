import { canTransition, isTerminal, type StateMachine } from './domain';

/**
 * Idempotent, ordered application of a transition request to a state machine (shared by the refund-recovery and payout-hold machines).
 * Pure: the caller stores the applied keys and the last sequence and passes them in. Nothing here reads a clock or a store.
 *
 * Decision order (fixed, so a replayed or reordered webhook always lands on the same final state):
 *   1. key already applied            -> REPLAY (no effect, the stored outcome stands)
 *   2. the entity is in a terminal state -> IGNORED_TERMINAL (recorded, never applied; terminal states never leave)
 *   3. seq <= lastSeq                 -> STALE (a late event: recorded, not applied)
 *   4. seq > lastSeq + 1              -> OUT_OF_ORDER (the caller buffers it until the gap is filled; not applied)
 *   5. the edge is not in the table   -> REJECTED (illegal transition)
 *   6. otherwise                      -> APPLIED
 */
export type TransitionOutcomeKind = 'APPLIED' | 'REPLAY' | 'IGNORED_TERMINAL' | 'STALE' | 'OUT_OF_ORDER' | 'REJECTED';

export interface TransitionRequest<S extends string> {
  /** The idempotency key of this transition (see `transitionKey`). */
  key: string;
  to: S;
  /** Monotonic per-entity sequence, starting at 1. */
  seq: number;
}
export interface TransitionSubject<S extends string> { state: S; lastSeq: number; appliedKeys: ReadonlySet<string> | readonly string[] }
export interface TransitionResult<S extends string> { kind: TransitionOutcomeKind; state: S; lastSeq: number; applied: boolean; from: S; to: S }

/** `<entityKind>:<entityId>:<from>-><to>:<seq>`: stable for one logical transition, different for any other edge or position. */
export const transitionKey = (entityKind: string, entityId: string, from: string, to: string, seq: number): string => `${entityKind}:${entityId}:${from}->${to}:${seq}`;

export function applyTransition<S extends string>(machine: StateMachine<S>, subject: TransitionSubject<S>, req: TransitionRequest<S>): TransitionResult<S> {
  const { state, lastSeq } = subject;
  const result = (kind: TransitionOutcomeKind, nextState: S, nextSeq: number): TransitionResult<S> => ({ kind, state: nextState, lastSeq: nextSeq, applied: kind === 'APPLIED', from: state, to: req.to });
  const keys = subject.appliedKeys instanceof Set ? subject.appliedKeys : new Set(subject.appliedKeys);
  if (!Number.isSafeInteger(req.seq) || req.seq < 1) return result('REJECTED', state, lastSeq);
  if (keys.has(req.key)) return result('REPLAY', state, lastSeq);
  if (isTerminal(machine, state)) return result('IGNORED_TERMINAL', state, lastSeq);
  if (req.seq <= lastSeq) return result('STALE', state, lastSeq);
  if (req.seq > lastSeq + 1) return result('OUT_OF_ORDER', state, lastSeq);
  if (!canTransition(machine, state, req.to)) return result('REJECTED', state, lastSeq);
  return result('APPLIED', req.to, req.seq);
}

/** Every (from, to) edge of a machine as `from->to` strings (sorted): the unit tests and the metadata tables are checked against it. */
export const machineEdges = <S extends string>(m: StateMachine<S>): string[] => (Object.keys(m) as S[]).flatMap((from) => m[from].map((to) => `${from}->${to}`)).sort();
/** True when every state is a key and every target is a known state: the table is total. */
export const isTotalMachine = <S extends string>(states: readonly S[], m: StateMachine<S>): boolean =>
  Object.keys(m).length === states.length && states.every((s) => Array.isArray(m[s]) && m[s].every((t) => states.includes(t)));
