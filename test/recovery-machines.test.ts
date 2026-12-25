import { describe, expect, it } from 'vitest';
import {
  ACTOR_CLASSES, applyTransition, isTerminalRecoveryState, isTotalMachine, machineEdges, RECOVERY_ALLOCATABLE_STATES, RECOVERY_CLAIM_KINDS, RECOVERY_MACHINE, RECOVERY_STATES, RECOVERY_TRANSITIONS,
  recoveryPostingKey, holdPostingKey, offsetPostingKey, reservePostingKey, recoveryRootKey, recoverySourceKey, transitionKey, type RecoveryState,
} from '@kiorly/pay-contract/recovery';
import {
  HOLD_BLOCKING_STATES, HOLD_CLASS_RULES, HOLD_CLASSES, HOLD_MACHINE, HOLD_SCOPE_KINDS, HOLD_STATES, HOLD_TRANSITIONS, isTerminalHoldState, type HoldState,
  machineEdges as holdEdges, isTotalMachine as holdTotal, applyTransition as holdApply,
} from '@kiorly/pay-contract/holds';
import { assertTransition, canTransition, InvalidTransitionError } from '../src/domain';

describe('refund-recovery machine: total table', () => {
  it('is total over the 13 states and only targets known states', () => {
    expect(RECOVERY_STATES).toHaveLength(13);
    expect(isTotalMachine(RECOVERY_STATES, RECOVERY_MACHINE)).toBe(true);
  });
  it('the metadata table has exactly one entry per edge (no extras, none missing) and valid actors', () => {
    expect(Object.keys(RECOVERY_TRANSITIONS).sort()).toEqual(machineEdges(RECOVERY_MACHINE));
    for (const meta of Object.values(RECOVERY_TRANSITIONS)) { expect(meta.actor.length).toBeGreaterThan(0); meta.actor.forEach((a) => expect(ACTOR_CLASSES).toContain(a)); expect(meta.guard.length).toBeGreaterThan(5); }
  });
  it('terminal states never leave', () => {
    const terminals = RECOVERY_STATES.filter(isTerminalRecoveryState).sort();
    expect(terminals).toEqual(['CANCELLED', 'INELIGIBLE', 'RECOVERED', 'WRITTEN_OFF']);
    for (const t of terminals) expect(RECOVERY_MACHINE[t]).toHaveLength(0);
  });
  it('100% of the 169 (from,to) pairs: exactly the table edges are legal, every other pair is rejected', () => {
    const legal = new Set(machineEdges(RECOVERY_MACHINE));
    let illegal = 0; let rejected = 0; let accepted = 0;
    for (const from of RECOVERY_STATES) for (const to of RECOVERY_STATES) {
      const isLegal = legal.has(`${from}->${to}`);
      expect(canTransition(RECOVERY_MACHINE, from, to)).toBe(isLegal);
      const r = applyTransition(RECOVERY_MACHINE, { state: from, lastSeq: 0, appliedKeys: [] }, { key: transitionKey('claim', 'c1', from, to, 1), to, seq: 1 });
      if (isLegal) { accepted++; expect(r.kind).toBe('APPLIED'); expect(r.state).toBe(to); }
      else { illegal++; expect(r.applied).toBe(false); expect(r.state).toBe(from); if (isTerminalRecoveryState(from)) expect(r.kind).toBe('IGNORED_TERMINAL'); else { rejected++; expect(r.kind).toBe('REJECTED'); } if (!isLegal) expect(() => assertTransition('recovery', RECOVERY_MACHINE, from, to)).toThrow(InvalidTransitionError); }
    }
    expect(accepted + illegal).toBe(169); expect(accepted).toBe(legal.size); expect(illegal).toBeGreaterThan(130); expect(rejected).toBeGreaterThan(0);
  });
  it('the happy path and the failure paths walk the design edges', () => {
    const walk = (...s: RecoveryState[]) => s.slice(1).every((to, i) => canTransition(RECOVERY_MACHINE, s[i]!, to));
    expect(walk('EVALUATING', 'ELIGIBLE', 'LIABILITY_SET', 'REFUND_FUNDED', 'RECOVERY_OPEN', 'RECOVERING', 'RECOVERED')).toBe(true);
    expect(walk('EVALUATING', 'NEEDS_REVIEW', 'ELIGIBLE', 'NEEDS_REVIEW', 'INELIGIBLE')).toBe(true);
    expect(walk('LIABILITY_SET', 'CANCELLED')).toBe(true);
    expect(walk('REFUND_FUNDED', 'RECOVERED')).toBe(true);
    expect(walk('RECOVERING', 'PAUSED_DISPUTED', 'RECOVERING', 'COLLECTIONS', 'WRITTEN_OFF')).toBe(true);
    expect(walk('PAUSED_DISPUTED', 'WRITTEN_OFF')).toBe(true);
    expect(canTransition(RECOVERY_MACHINE, 'EVALUATING', 'RECOVERING')).toBe(false); // no skipping the evaluation
    expect(canTransition(RECOVERY_MACHINE, 'RECOVERY_OPEN', 'WRITTEN_OFF')).toBe(false); // write-off only from collections or after a dispute
    expect(canTransition(RECOVERY_MACHINE, 'RECOVERED', 'RECOVERING')).toBe(false);
  });
  it('money is only allocated in RECOVERY_OPEN and RECOVERING', () => expect([...RECOVERY_ALLOCATABLE_STATES]).toEqual(['RECOVERY_OPEN', 'RECOVERING']));
  it('only maker-checker edges demand approval, and the ledger effects are the declared families', () => {
    expect(RECOVERY_TRANSITIONS['LIABILITY_SET->REFUND_FUNDED']).toMatchObject({ effect: 'FUND_REFUND', approval: false });
    expect(RECOVERY_TRANSITIONS['COLLECTIONS->WRITTEN_OFF']).toMatchObject({ effect: 'WRITE_OFF', approval: true });
    expect(RECOVERY_TRANSITIONS['PAUSED_DISPUTED->WRITTEN_OFF']).toMatchObject({ effect: 'WRITE_OFF', approval: true });
    expect(RECOVERY_TRANSITIONS['EVALUATING->ELIGIBLE']).toMatchObject({ effect: 'NONE', approval: false });
    expect(RECOVERY_CLAIM_KINDS).toEqual(['REFUND', 'DISPUTE', 'CHARGEBACK']);
  });
});

describe('payout-hold machine: total table', () => {
  it('is total over the 9 states', () => { expect(HOLD_STATES).toHaveLength(9); expect(holdTotal(HOLD_STATES, HOLD_MACHINE)).toBe(true); });
  it('metadata has one entry per edge; no edge has a forfeiture or Kiorly effect', () => {
    expect(Object.keys(HOLD_TRANSITIONS).sort()).toEqual(holdEdges(HOLD_MACHINE));
    for (const [edge, meta] of Object.entries(HOLD_TRANSITIONS)) { expect(['NONE', 'PLACE', 'RELEASE', 'CONVERT_TO_RECOVERY', 'LEGAL_DISPOSITION']).toContain(meta.effect); expect(edge).not.toMatch(/FORFEIT|KIORLY/i); }
  });
  it('CLOSED is the only terminal state', () => {
    expect(HOLD_STATES.filter(isTerminalHoldState)).toEqual(['CLOSED']);
    expect(HOLD_MACHINE.RELEASED).toEqual(['CLOSED']); expect(HOLD_MACHINE.CONVERTED).toEqual(['CLOSED']);
  });
  it('100% of the 81 (from,to) pairs: exactly the table edges are legal, every other is rejected', () => {
    const legal = new Set(holdEdges(HOLD_MACHINE)); let n = 0; let ok = 0;
    for (const from of HOLD_STATES) for (const to of HOLD_STATES) {
      n++;
      const r = holdApply(HOLD_MACHINE, { state: from, lastSeq: 4, appliedKeys: new Set<string>() }, { key: `k:${from}:${to}`, to, seq: 5 });
      if (legal.has(`${from}->${to}`)) { ok++; expect(r).toMatchObject({ kind: 'APPLIED', state: to, lastSeq: 5, applied: true }); }
      else { expect(r.applied).toBe(false); expect(r.state).toBe(from); expect(r.lastSeq).toBe(4); expect(r.kind).toBe(isTerminalHoldState(from) ? 'IGNORED_TERMINAL' : 'REJECTED'); expect(() => assertTransition('hold', HOLD_MACHINE, from, to)).toThrow(InvalidTransitionError); }
    }
    expect(n).toBe(81); expect(ok).toBe(legal.size);
  });
  it('design edges: protective place, review clock, partial releases, appeal, order, conversion', () => {
    const w = (...s: HoldState[]) => s.slice(1).every((to, i) => canTransition(HOLD_MACHINE, s[i]!, to));
    expect(w('PROPOSED', 'ACTIVE', 'REVIEW_DUE', 'ACTIVE', 'PARTIALLY_RELEASED', 'PARTIALLY_RELEASED', 'RELEASED', 'CLOSED')).toBe(true);
    expect(w('ACTIVE', 'APPEALED', 'PARTIALLY_RELEASED', 'APPEALED', 'ACTIVE')).toBe(true);
    expect(w('ACTIVE', 'ORDER_PENDING', 'CLOSED')).toBe(true);
    expect(w('REVIEW_DUE', 'CONVERTED', 'CLOSED')).toBe(true);
    expect(canTransition(HOLD_MACHINE, 'PROPOSED', 'RELEASED')).toBe(false); // an unplaced hold releases nothing
    expect(canTransition(HOLD_MACHINE, 'REVIEW_DUE', 'CLOSED')).toBe(true);
    expect(canTransition(HOLD_MACHINE, 'RELEASED', 'ACTIVE')).toBe(false);
    expect(canTransition(HOLD_MACHINE, 'CLOSED', 'ACTIVE')).toBe(false);
  });
  it('blocking states', () => { expect([...HOLD_BLOCKING_STATES].sort()).toEqual(['ACTIVE', 'APPEALED', 'ORDER_PENDING', 'PARTIALLY_RELEASED', 'REVIEW_DUE']); });
  it('every class has a rule: placers, scopes, release functions, minimum approvers', () => {
    expect(Object.keys(HOLD_CLASS_RULES).sort()).toEqual([...HOLD_CLASSES].sort());
    for (const c of HOLD_CLASSES) { const r = HOLD_CLASS_RULES[c]; expect(r.placers.length).toBeGreaterThan(0); expect(r.releaseFunctions.length).toBeGreaterThan(0); expect(r.minApprovers).toBeGreaterThanOrEqual(1); r.allowedScopes.forEach((s) => expect(HOLD_SCOPE_KINDS).toContain(s)); }
    expect(HOLD_CLASS_RULES.REGULATORY_OR_JUDICIAL_ORDER.minApprovers).toBe(2);
    expect(HOLD_CLASS_RULES.CONFIRMED_FRAUD.releaseFunctions).toEqual(['COMPLIANCE', 'LEGAL']);
    expect(HOLD_CLASS_RULES.PERMANENT_TERMINATION.partialRelease).toBe(false);
    expect(HOLD_CLASS_RULES.FINANCIAL_DISPUTE.allowedScopes).toEqual(['DISPUTED_AMOUNT']);
    expect(HOLD_CLASS_RULES.FINANCIAL_DISPUTE.autoReleaseOnDisputeWon).toBe(true);
    expect(HOLD_CLASSES.filter((c) => HOLD_CLASS_RULES[c].autoReleaseOnDisputeWon)).toEqual(['FINANCIAL_DISPUTE']);
    expect(HOLD_CLASSES.filter((c) => HOLD_CLASS_RULES[c].canAutoPlace).sort()).toEqual(['FINANCIAL_DISPUTE', 'LICENCE_EXPIRY', 'SUSPECTED_FRAUD']);
  });
});

describe('idempotent, ordered transition application', () => {
  const sub = (state: RecoveryState, lastSeq: number, keys: string[] = []) => ({ state, lastSeq, appliedKeys: keys });
  it('a replayed key is a REPLAY with no effect, whatever the state', () => {
    const k = transitionKey('claim', 'c1', 'EVALUATING', 'ELIGIBLE', 1);
    const r = applyTransition(RECOVERY_MACHINE, sub('ELIGIBLE', 1, [k]), { key: k, to: 'ELIGIBLE', seq: 1 });
    expect(r).toMatchObject({ kind: 'REPLAY', state: 'ELIGIBLE', lastSeq: 1, applied: false });
    expect(applyTransition(RECOVERY_MACHINE, sub('RECOVERED', 9, [k]), { key: k, to: 'ELIGIBLE', seq: 1 }).kind).toBe('REPLAY'); // replay wins over terminal
    expect(applyTransition(RECOVERY_MACHINE, { state: 'ELIGIBLE', lastSeq: 1, appliedKeys: new Set([k]) }, { key: k, to: 'LIABILITY_SET', seq: 2 }).kind).toBe('REPLAY');
  });
  it('terminal wins over stale, out of order and illegal; a late event for a terminal claim is recorded and ignored', () => {
    for (const seq of [1, 5, 99]) expect(applyTransition(RECOVERY_MACHINE, sub('RECOVERED', 5), { key: `k${seq}`, to: 'RECOVERING', seq }).kind).toBe('IGNORED_TERMINAL');
  });
  it('seq must be exactly lastSeq+1: stale is ignored, a gap is OUT_OF_ORDER, neither moves state', () => {
    expect(applyTransition(RECOVERY_MACHINE, sub('ELIGIBLE', 3), { key: 'a', to: 'LIABILITY_SET', seq: 3 })).toMatchObject({ kind: 'STALE', state: 'ELIGIBLE', lastSeq: 3 });
    expect(applyTransition(RECOVERY_MACHINE, sub('ELIGIBLE', 3), { key: 'a', to: 'LIABILITY_SET', seq: 1 }).kind).toBe('STALE');
    expect(applyTransition(RECOVERY_MACHINE, sub('ELIGIBLE', 3), { key: 'a', to: 'LIABILITY_SET', seq: 5 })).toMatchObject({ kind: 'OUT_OF_ORDER', state: 'ELIGIBLE', lastSeq: 3 });
    expect(applyTransition(RECOVERY_MACHINE, sub('ELIGIBLE', 3), { key: 'a', to: 'LIABILITY_SET', seq: 4 })).toMatchObject({ kind: 'APPLIED', state: 'LIABILITY_SET', lastSeq: 4 });
  });
  it('an invalid sequence number is rejected', () => {
    for (const seq of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) expect(applyTransition(RECOVERY_MACHINE, sub('EVALUATING', 0), { key: 'a', to: 'ELIGIBLE', seq }).kind).toBe('REJECTED');
  });
  it('an illegal edge at the right sequence is REJECTED and leaves state and sequence alone', () => {
    expect(applyTransition(RECOVERY_MACHINE, sub('EVALUATING', 0), { key: 'a', to: 'RECOVERED', seq: 1 })).toMatchObject({ kind: 'REJECTED', state: 'EVALUATING', lastSeq: 0, applied: false });
  });
  it('delivery order does not change the final state: in-order, duplicated and shuffled-with-buffering all converge (A-6)', () => {
    const path: RecoveryState[] = ['EVALUATING', 'ELIGIBLE', 'LIABILITY_SET', 'REFUND_FUNDED', 'RECOVERY_OPEN', 'RECOVERING', 'RECOVERED'];
    const events = path.slice(1).map((to, i) => ({ key: transitionKey('claim', 'c9', path[i]!, to, i + 1), to, seq: i + 1 }));
    const run = (order: number[]) => {
      let s = { state: 'EVALUATING' as RecoveryState, lastSeq: 0, appliedKeys: [] as string[] };
      const pending = order.map((i) => events[i]!);
      for (let guard = 0; guard < 200 && pending.length; guard++) {
        const e = pending.shift()!;
        const r = applyTransition(RECOVERY_MACHINE, s, e);
        if (r.kind === 'APPLIED') s = { state: r.state, lastSeq: r.lastSeq, appliedKeys: [...s.appliedKeys, e.key] };
        else if (r.kind === 'OUT_OF_ORDER') pending.push(e); // the caller buffers and retries
      }
      return s;
    };
    const inOrder = run([0, 1, 2, 3, 4, 5]);
    expect(inOrder).toMatchObject({ state: 'RECOVERED', lastSeq: 6 });
    expect(run([5, 4, 3, 2, 1, 0])).toEqual(inOrder);
    expect(run([0, 0, 1, 1, 2, 3, 3, 4, 5, 5, 2])).toEqual(inOrder);
    expect(run([2, 0, 5, 1, 4, 3])).toEqual(inOrder);
  });
});

describe('transition and posting keys', () => {
  it('transition keys are stable and distinct per edge and position', () => {
    expect(transitionKey('hold', 'h1', 'ACTIVE', 'RELEASED', 3)).toBe('hold:h1:ACTIVE->RELEASED:3');
    expect(transitionKey('hold', 'h1', 'ACTIVE', 'RELEASED', 3)).not.toBe(transitionKey('hold', 'h1', 'ACTIVE', 'RELEASED', 4));
  });
  it('posting keys follow design 4.6', () => {
    expect(recoveryPostingKey('c1', 'fund', 2)).toBe('recovery:c1:fund:2');
    expect(recoveryPostingKey('c1', 'fund')).toBe('recovery:c1:fund:0');
    expect(holdPostingKey('h1', 'place', 1)).toBe('hold:h1:place:1');
    expect(holdPostingKey('h1', 'place')).toBe('hold:h1:place:0');
    expect(offsetPostingKey('po1', 'c1')).toBe('offset:po1:c1');
    expect(reservePostingKey('r1', 'pay1')).toBe('reserve:r1:pay1');
    expect(recoveryRootKey('pay1')).toBe('recovery-root:pay1');
    expect(recoverySourceKey('REFUND', 'rf1')).toBe('recovery-source:REFUND:rf1');
  });
  it('refuses parts that could make two different keys collide', () => {
    for (const bad of ['', 'a:b']) {
      expect(() => recoveryPostingKey(bad, 's')).toThrow(RangeError); expect(() => recoveryPostingKey('c', bad)).toThrow(RangeError); expect(() => holdPostingKey(bad, 'e')).toThrow(RangeError);
      expect(() => holdPostingKey('h', bad)).toThrow(RangeError); expect(() => offsetPostingKey(bad, 'c')).toThrow(RangeError); expect(() => offsetPostingKey('p', bad)).toThrow(RangeError);
      expect(() => reservePostingKey(bad, 'p')).toThrow(RangeError); expect(() => reservePostingKey('r', bad)).toThrow(RangeError); expect(() => recoveryRootKey(bad)).toThrow(RangeError);
      expect(() => recoverySourceKey(bad, 'r')).toThrow(RangeError); expect(() => recoverySourceKey('K', bad)).toThrow(RangeError);
    }
    for (const n of [-1, 1.5, Number.NaN]) { expect(() => recoveryPostingKey('c', 's', n)).toThrow(RangeError); expect(() => holdPostingKey('h', 'e', n)).toThrow(RangeError); }
  });
});
