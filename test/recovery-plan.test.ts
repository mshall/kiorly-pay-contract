import { describe, expect, it } from 'vitest';
import {
  capAmount, emptyPolicy, evaluateCollections, evaluateWriteOffProposal, planRecovery, planTerminationApplication, providerNetPosition, reserveReleasable, reserveRequirement,
  type ClaimBalance, type RecoveryPlanInput,
} from '@kiorly/pay-contract/recovery';
import { aed, daysAgo, egp, NOW, OPT, policy, sar } from './_recovery-helpers';

const claim = (o: Partial<ClaimBalance> & { claimId: string }): ClaimBalance => ({ state: 'RECOVERY_OPEN', original: egp(4000), outstanding: egp(4000), openedAt: daysAgo(20), ...o });
const input = (o: Partial<RecoveryPlanInput> = {}): RecoveryPlanInput => ({ country: 'EG', available: egp(10000), claims: [claim({ claimId: 'A' })], recoveredInPeriod: egp(0), periodBase: egp(20000), ...o });
const one = policy({ values: { 'recovery.instalmentSchedule': { instalments: 1 } } });

describe('capAmount', () => {
  it('takes the smaller of the percentage and the absolute cap; the percentage rounds DOWN', () => {
    expect(capAmount({ maxBps: 5000 }, egp(1001), 'EGP')).toEqual(egp(500));
    expect(capAmount({ maxMinorByCurrency: { EGP: 700 } }, egp(10000), 'EGP')).toEqual(egp(700));
    expect(capAmount({ maxBps: 5000, maxMinorByCurrency: { EGP: 700 } }, egp(10000), 'EGP')).toEqual(egp(700));
    expect(capAmount({ maxBps: 5000, maxMinorByCurrency: { EGP: 7000 } }, egp(10000), 'EGP')).toEqual(egp(5000));
  });
  it('fails closed to zero: no base for a percentage, a base in another currency, no cap for this currency, or an empty spec', () => {
    expect(capAmount({ maxBps: 5000 }, undefined, 'EGP')).toEqual(egp(0));
    expect(capAmount({ maxBps: 5000 }, sar(10000), 'EGP')).toEqual(egp(0));
    expect(capAmount({ maxMinorByCurrency: { SAR: 5 } }, egp(10000), 'EGP')).toEqual(egp(0));
    expect(capAmount({}, egp(10000), 'EGP')).toEqual(egp(0));
    expect(capAmount({ maxBps: 5000, maxMinorByCurrency: { SAR: 5 } }, undefined, 'EGP')).toEqual(egp(0));
  });
});

describe('planRecovery (A-3, A-7, A-8)', () => {
  it('allocates one instalment per claim, oldest first, within the run cap', () => {
    const p = planRecovery(input({ claims: [claim({ claimId: 'B', original: egp(2000), outstanding: egp(2000), openedAt: daysAgo(10) }), claim({ claimId: 'A' })] }), policy(), OPT);
    expect(p.status).toBe('PLANNED');
    expect(p.allocations).toEqual([
      { claimId: 'A', amount: egp(1000), remainingAfter: egp(3000), completes: false },
      { claimId: 'B', amount: egp(500), remainingAfter: egp(1500), completes: false },
    ]);
    expect(p).toMatchObject({ totalAllocated: egp(1500), availableAfter: egp(8500), receivableAfter: egp(4500), budget: egp(5000) });
  });
  it('instalment rounds UP so the schedule always finishes', () => {
    const p = planRecovery(input({ claims: [claim({ claimId: 'A', original: egp(1001), outstanding: egp(1001) })] }), policy(), OPT);
    expect(p.allocations[0]!.amount).toEqual(egp(251));
  });
  it('a claim never receives more than it owes, and completes when cleared', () => {
    const p = planRecovery(input({ claims: [claim({ claimId: 'A', original: egp(4000), outstanding: egp(200) })] }), one, OPT);
    expect(p.allocations).toEqual([{ claimId: 'A', amount: egp(200), remainingAfter: egp(0), completes: true }]);
    expect(p.receivableAfter).toEqual(egp(0));
  });
  it('A-8: the per-run cap bounds the total and the remainder stays outstanding for the next run', () => {
    const p = planRecovery(input({ claims: [claim({ claimId: 'A' }), claim({ claimId: 'B', openedAt: daysAgo(5), original: egp(2000), outstanding: egp(2000) })] }), one, OPT);
    expect(p.budget).toEqual(egp(5000));
    expect(p.allocations).toEqual([
      { claimId: 'A', amount: egp(4000), remainingAfter: egp(0), completes: true },
      { claimId: 'B', amount: egp(1000), remainingAfter: egp(1000), completes: false },
    ]);
    expect(p).toMatchObject({ totalAllocated: egp(5000), availableAfter: egp(5000), receivableAfter: egp(1000) });
  });
  it('A-3: insufficient balance: the payable never goes below zero, the debt stays as receivable', () => {
    const p = planRecovery(input({ available: egp(300) }), one, OPT);
    expect(p.allocations[0]!.amount).toEqual(egp(150)); expect(p.availableAfter).toEqual(egp(150)); expect(p.receivableAfter).toEqual(egp(3850));
    const none = planRecovery(input({ available: egp(0) }), one, OPT);
    expect(none.allocations).toEqual([]); expect(none.skipped).toEqual([{ claimId: 'A', reason: 'NO_BUDGET' }]); expect(none.availableAfter).toEqual(egp(0)); expect(none.receivableAfter).toEqual(egp(4000));
    const neg = planRecovery(input({ available: egp(-500) }), one, OPT);
    expect(neg.availableAfter).toEqual(egp(0)); expect(neg.allocations).toEqual([]); expect(neg.status).toBe('PLANNED');
  });
  it('the period cap subtracts what was already taken this period', () => {
    const left100 = planRecovery(input({ periodBase: egp(10000), recoveredInPeriod: egp(7900) }), one, OPT);
    expect(left100.budget).toEqual(egp(100)); expect(left100.allocations[0]!.amount).toEqual(egp(100));
    for (const taken of [8000, 9000]) { const p = planRecovery(input({ periodBase: egp(10000), recoveredInPeriod: egp(taken) }), one, OPT); expect(p.budget).toEqual(egp(0)); expect(p.allocations).toEqual([]); expect(p.skipped[0]!.reason).toBe('NO_BUDGET'); }
  });
  it('a percentage period cap with no period base fails closed to zero', () => {
    const p = planRecovery(input({ periodBase: undefined }), one, OPT);
    expect(p.budget).toEqual(egp(0)); expect(p.allocations).toEqual([]);
  });
  it('an absolute run cap and an absolute period cap both bind', () => {
    const p = planRecovery(input(), policy({ values: { 'recovery.instalmentSchedule': { instalments: 1 }, 'recovery.offsetCapPerRun': { maxMinorByCurrency: { EGP: 700 } }, 'recovery.offsetCapPerPeriod': { maxMinorByCurrency: { EGP: 1000 }, periodDays: 30 } } }), OPT);
    expect(p.budget).toEqual(egp(700));
    const q = planRecovery(input({ recoveredInPeriod: egp(600) }), policy({ values: { 'recovery.instalmentSchedule': { instalments: 1 }, 'recovery.offsetCapPerRun': { maxMinorByCurrency: { EGP: 700 } }, 'recovery.offsetCapPerPeriod': { maxMinorByCurrency: { EGP: 1000 }, periodDays: 30 } } }), OPT);
    expect(q.budget).toEqual(egp(400));
  });
  it('priority order: oldest first by default, newest first and largest first when validated, ties by claim id', () => {
    const claims = [claim({ claimId: 'C', openedAt: daysAgo(5), original: egp(900), outstanding: egp(900) }), claim({ claimId: 'A', openedAt: daysAgo(30), original: egp(300), outstanding: egp(300) }), claim({ claimId: 'B', openedAt: daysAgo(30), original: egp(700), outstanding: egp(700) })];
    const ids = (pr?: 'OLDEST_FIRST' | 'NEWEST_FIRST' | 'LARGEST_FIRST') => planRecovery(input({ claims, available: egp(100000) }), policy({ unvalidated: pr ? [] : ['recovery.priorityOrder'], values: { 'recovery.instalmentSchedule': { instalments: 1 }, ...(pr ? { 'recovery.priorityOrder': pr } : {}) } }), OPT).allocations.map((a) => a.claimId);
    expect(ids()).toEqual(['A', 'B', 'C']);
    expect(ids('OLDEST_FIRST')).toEqual(['A', 'B', 'C']);
    expect(ids('NEWEST_FIRST')).toEqual(['C', 'A', 'B']);
    expect(ids('LARGEST_FIRST')).toEqual(['C', 'B', 'A']);
    const tie = [claim({ claimId: 'Z', openedAt: daysAgo(3) }), claim({ claimId: 'Y', openedAt: daysAgo(3) })];
    expect(planRecovery(input({ claims: tie, available: egp(100000) }), one, OPT).allocations.map((a) => a.claimId)).toEqual(['Y', 'Z']);
    const tieL = [claim({ claimId: 'Z', openedAt: daysAgo(3) }), claim({ claimId: 'Y', openedAt: daysAgo(4) })];
    expect(planRecovery(input({ claims: tieL, available: egp(100000) }), policy({ values: { 'recovery.priorityOrder': 'LARGEST_FIRST', 'recovery.instalmentSchedule': { instalments: 1 } } }), OPT).allocations.map((a) => a.claimId)).toEqual(['Y', 'Z']);
  });
  it('an unreadable openedAt sorts last (deterministic), never first', () => {
    const p = planRecovery(input({ claims: [claim({ claimId: 'A', openedAt: 'garbage' }), claim({ claimId: 'B', openedAt: daysAgo(1) })], available: egp(100000) }), one, OPT);
    expect(p.allocations.map((a) => a.claimId)).toEqual(['B', 'A']);
  });
  it('claims that may not be allocated against are skipped with their reason: paused, collections, terminal, nothing outstanding, other currency', () => {
    const claims = [claim({ claimId: 'P', state: 'PAUSED_DISPUTED' }), claim({ claimId: 'C', state: 'COLLECTIONS' }), claim({ claimId: 'R', state: 'RECOVERED' }), claim({ claimId: 'Z', outstanding: egp(0) }), claim({ claimId: 'S', original: sar(4000), outstanding: sar(4000) }), claim({ claimId: 'S2', outstanding: sar(100) }), claim({ claimId: 'OK', state: 'RECOVERING' })];
    const p = planRecovery(input({ claims }), one, OPT);
    expect(p.allocations.map((a) => a.claimId)).toEqual(['OK']);
    expect(p.skipped).toEqual(expect.arrayContaining([{ claimId: 'P', reason: 'STATE_NOT_ALLOCATABLE' }, { claimId: 'C', reason: 'STATE_NOT_ALLOCATABLE' }, { claimId: 'R', reason: 'STATE_NOT_ALLOCATABLE' }, { claimId: 'Z', reason: 'NOTHING_OUTSTANDING' }, { claimId: 'S', reason: 'CURRENCY_MISMATCH' }, { claimId: 'S2', reason: 'CURRENCY_MISMATCH' }]));
    expect(p.skipped).toHaveLength(6);
    // receivable: P 4000 + C 4000 + R 4000 + Z 0 + S2 (SAR, ignored) + OK 4000 - 4000 allocated = 12000 EGP... S and S2 are SAR
    expect(p.receivableAfter).toEqual(egp(12000));
  });
  it('the receivable counts only the plan currency (no cross-currency sum)', () => {
    const p = planRecovery(input({ claims: [claim({ claimId: 'A', original: egp(1000), outstanding: egp(1000) }), claim({ claimId: 'S', original: sar(9000), outstanding: sar(9000) })] }), one, OPT);
    expect(p.receivableAfter).toEqual(egp(0)); expect(p.totalAllocated).toEqual(egp(1000));
  });
  it('INACTIVE_UNVALIDATED: an unvalidated policy moves nothing but still reports the debt', () => {
    for (const pol of [emptyPolicy('p', 'm', 'd'), policy({ unvalidated: ['offsetAuthorisation.contractClause'] }), policy({ unvalidated: ['recovery.offsetCapPerPeriod'] })]) {
      const p = planRecovery(input(), pol, OPT);
      expect(p).toMatchObject({ status: 'INACTIVE_UNVALIDATED', allocations: [], totalAllocated: egp(0), availableAfter: egp(10000), receivableAfter: egp(4000), budget: egp(0) });
      expect(p.gate.status).toBe('INACTIVE_UNVALIDATED');
    }
    expect(planRecovery(input(), policy()).status).toBe('INACTIVE_UNVALIDATED'); // no TEST-ONLY opt-in
    expect(planRecovery(input({ country: 'XX' }), policy(), OPT).status).toBe('INACTIVE_UNVALIDATED');
    expect(planRecovery(input({ available: egp(-50) }), emptyPolicy('p', 'm', 'd'), OPT).availableAfter).toEqual(egp(0));
  });
  it('currency isolation: a period figure in another currency is invalid input and nothing moves', () => {
    for (const bad of [input({ recoveredInPeriod: sar(0) }), input({ periodBase: aed(20000) })]) {
      const p = planRecovery(bad, policy(), OPT);
      expect(p).toMatchObject({ status: 'INVALID_INPUT', invalidReason: 'CURRENCY_MISMATCH', allocations: [], totalAllocated: egp(0) });
      expect(p.availableAfter).toEqual(egp(10000));
    }
  });
  it('invariants over many shapes: never over-allocate, payable never negative, conservation, caps respected', () => {
    for (const available of [0, 1, 99, 500, 1234, 100000]) for (const inst of [1, 3, 4, 7]) for (const out of [1, 50, 1000, 5000]) {
      const pol = policy({ values: { 'recovery.instalmentSchedule': { instalments: inst } } });
      const claims = [claim({ claimId: 'A', original: egp(out), outstanding: egp(out), openedAt: daysAgo(9) }), claim({ claimId: 'B', original: egp(out * 2), outstanding: egp(out * 2), openedAt: daysAgo(3) })];
      const p = planRecovery(input({ available: egp(available), claims }), pol, OPT);
      expect(p.totalAllocated.amountMinor).toBe(p.allocations.reduce((a, x) => a + x.amount.amountMinor, 0));
      expect(p.availableAfter.amountMinor).toBe(available - p.totalAllocated.amountMinor); expect(p.availableAfter.amountMinor).toBeGreaterThanOrEqual(0);
      expect(p.totalAllocated.amountMinor).toBeLessThanOrEqual(Math.floor(available / 2)); // run cap 50%
      expect(p.receivableAfter.amountMinor).toBe(out * 3 - p.totalAllocated.amountMinor);
      for (const a of p.allocations) { expect(a.amount.amountMinor).toBeGreaterThan(0); expect(a.remainingAfter.amountMinor).toBeGreaterThanOrEqual(0); }
    }
  });
});

describe('evaluateCollections', () => {
  const c = claim({ claimId: 'A', openedAt: daysAgo(100) });
  it('a terminated provider always moves to collections (the debt is kept, never deleted)', () => {
    expect(evaluateCollections({ claim: c, now: NOW, providerTerminated: true }, policy({ countries: [] }), 'EG', OPT)).toEqual({ move: true, reason: 'PROVIDER_TERMINATED' });
  });
  it('otherwise only after the validated period without any allocation (inclusive), measured from the last allocation or the opening', () => {
    expect(evaluateCollections({ claim: c, now: NOW, providerTerminated: false }, policy(), 'EG', OPT)).toEqual({ move: true, reason: 'NO_RECOVERY_WITHIN_PERIOD' });
    expect(evaluateCollections({ claim: c, now: NOW, providerTerminated: false, lastAllocationAt: daysAgo(60) }, policy(), 'EG', OPT).move).toBe(true);
    expect(evaluateCollections({ claim: c, now: NOW, providerTerminated: false, lastAllocationAt: daysAgo(59) }, policy(), 'EG', OPT)).toEqual({ move: false, reason: 'NOT_DUE' });
    expect(evaluateCollections({ claim: { ...c, openedAt: daysAgo(59) }, now: NOW, providerTerminated: false }, policy(), 'EG', OPT).move).toBe(false);
  });
  it('unvalidated period or unknown country: never automatic', () => {
    expect(evaluateCollections({ claim: c, now: NOW, providerTerminated: false }, policy({ unvalidated: ['recovery.collectionsStartAfter'] }), 'EG', OPT)).toEqual({ move: false, reason: 'POLICY_UNVALIDATED' });
    expect(evaluateCollections({ claim: c, now: NOW, providerTerminated: false }, policy(), 'XX', OPT)).toEqual({ move: false, reason: 'POLICY_UNVALIDATED' });
    expect(evaluateCollections({ claim: c, now: NOW, providerTerminated: false }, policy(), 'EG')).toEqual({ move: false, reason: 'POLICY_UNVALIDATED' });
  });
  it('only allocatable claims with something outstanding; bad dates are NOT_DUE', () => {
    expect(evaluateCollections({ claim: { ...c, state: 'PAUSED_DISPUTED' }, now: NOW, providerTerminated: true }, policy(), 'EG', OPT)).toEqual({ move: false, reason: 'NOT_ALLOCATABLE' });
    expect(evaluateCollections({ claim: { ...c, state: 'COLLECTIONS' }, now: NOW, providerTerminated: false }, policy(), 'EG', OPT).reason).toBe('NOT_ALLOCATABLE');
    expect(evaluateCollections({ claim: { ...c, outstanding: egp(0) }, now: NOW, providerTerminated: true }, policy(), 'EG', OPT).reason).toBe('NOT_ALLOCATABLE');
    expect(evaluateCollections({ claim: c, now: 'x', providerTerminated: false }, policy(), 'EG', OPT).reason).toBe('POLICY_UNVALIDATED'); // no instant, no value in effect
    expect(evaluateCollections({ claim: { ...c, openedAt: 'x' }, now: NOW, providerTerminated: false }, policy(), 'EG', OPT).reason).toBe('NOT_DUE');
    expect(evaluateCollections({ claim: { ...c, state: 'RECOVERING' }, now: NOW, providerTerminated: false }, policy(), 'EG', OPT).move).toBe(true);
  });
});

describe('evaluateWriteOffProposal', () => {
  const c = claim({ claimId: 'A', openedAt: daysAgo(180), state: 'COLLECTIONS' });
  it('allowed from the validated minimum age (inclusive); the gate is WRITE_OFF', () => {
    expect(evaluateWriteOffProposal(c, NOW, policy(), 'EG', OPT)).toMatchObject({ allowed: true, gate: { status: 'ACTIVE', operation: 'WRITE_OFF' } });
    expect(evaluateWriteOffProposal({ ...c, openedAt: daysAgo(179) }, NOW, policy(), 'EG', OPT)).toMatchObject({ allowed: false, reason: 'NOT_AGED' });
  });
  it('refuses on an inactive gate, nothing outstanding and bad dates', () => {
    expect(evaluateWriteOffProposal(c, NOW, emptyPolicy('p', 'm', 'd'), 'EG', OPT)).toMatchObject({ allowed: false, reason: 'GATE_INACTIVE' });
    expect(evaluateWriteOffProposal({ ...c, outstanding: egp(0) }, NOW, policy(), 'EG', OPT).reason).toBe('NOTHING_OUTSTANDING');
    expect(evaluateWriteOffProposal(c, 'x', policy(), 'EG', OPT).reason).toBe('GATE_INACTIVE');
    expect(evaluateWriteOffProposal({ ...c, openedAt: 'x' }, NOW, policy(), 'EG', OPT).reason).toBe('BAD_DATE');
  });
});

describe('planTerminationApplication (A-11): the debt persists, nothing is forfeited', () => {
  const both = policy({ values: { 'recovery.terminationTreatment': { applyReserveToReceivable: true, applyHeldFundsToReceivable: true } } });
  it('applies reserve first, then held funds, never beyond the debt; the rest stays owed to the provider', () => {
    expect(planTerminationApplication({ receivable: egp(5000), reserve: egp(3000), held: egp(4000) }, both, 'EG', OPT)).toMatchObject({ fromReserve: egp(3000), fromHeld: egp(2000), receivableAfter: egp(0), reserveStaysOwed: egp(0), heldStaysOwed: egp(2000) });
    expect(planTerminationApplication({ receivable: egp(5000), reserve: egp(8000), held: egp(4000) }, both, 'EG', OPT)).toMatchObject({ fromReserve: egp(5000), fromHeld: egp(0), receivableAfter: egp(0), reserveStaysOwed: egp(3000), heldStaysOwed: egp(4000) });
    expect(planTerminationApplication({ receivable: egp(5000), reserve: egp(1000), held: egp(1500) }, both, 'EG', OPT)).toMatchObject({ fromReserve: egp(1000), fromHeld: egp(1500), receivableAfter: egp(2500) });
  });
  it('the default treatment applies the reserve only', () => {
    expect(planTerminationApplication({ receivable: egp(5000), reserve: egp(3000), held: egp(4000) }, policy(), 'EG', OPT)).toMatchObject({ fromReserve: egp(3000), fromHeld: egp(0), receivableAfter: egp(2000), heldStaysOwed: egp(4000) });
    const none = policy({ values: { 'recovery.terminationTreatment': { applyReserveToReceivable: false, applyHeldFundsToReceivable: false } } });
    expect(planTerminationApplication({ receivable: egp(5000), reserve: egp(3000), held: egp(4000) }, none, 'EG', OPT)).toMatchObject({ fromReserve: egp(0), fromHeld: egp(0), receivableAfter: egp(5000) });
  });
  it('an unvalidated treatment applies nothing and says why; mixed currencies apply nothing', () => {
    const r = planTerminationApplication({ receivable: egp(5000), reserve: egp(3000), held: egp(4000) }, emptyPolicy('p', 'm', 'd'), 'EG', OPT);
    expect(r).toMatchObject({ fromReserve: egp(0), fromHeld: egp(0), receivableAfter: egp(5000), reserveStaysOwed: egp(3000), heldStaysOwed: egp(4000) }); expect(r.gate.status).toBe('INACTIVE_UNVALIDATED');
    expect(planTerminationApplication({ receivable: egp(5000), reserve: sar(3000), held: egp(4000) }, both, 'EG', OPT)).toMatchObject({ fromReserve: egp(0), receivableAfter: egp(5000) });
    expect(planTerminationApplication({ receivable: egp(5000), reserve: egp(3000), held: aed(4000) }, both, 'EG', OPT)).toMatchObject({ fromHeld: egp(0), receivableAfter: egp(5000) });
  });
  it('no debt means nothing is applied; invariant: applied plus remaining debt equals the debt, owed amounts plus applied equal the originals', () => {
    expect(planTerminationApplication({ receivable: egp(0), reserve: egp(3000), held: egp(4000) }, both, 'EG', OPT)).toMatchObject({ fromReserve: egp(0), fromHeld: egp(0), receivableAfter: egp(0), reserveStaysOwed: egp(3000) });
    expect(planTerminationApplication({ receivable: egp(-10), reserve: egp(3000), held: egp(4000) }, both, 'EG', OPT).fromReserve).toEqual(egp(0));
    for (const rv of [0, 1, 700, 5000, 9999]) for (const rs of [0, 400, 3000]) for (const h of [0, 100, 4000]) {
      const t = planTerminationApplication({ receivable: egp(rv), reserve: egp(rs), held: egp(h) }, both, 'EG', OPT);
      expect(t.fromReserve.amountMinor + t.fromHeld.amountMinor + t.receivableAfter.amountMinor).toBe(rv);
      expect(t.fromReserve.amountMinor + t.reserveStaysOwed.amountMinor).toBe(rs); expect(t.fromHeld.amountMinor + t.heldStaysOwed.amountMinor).toBe(h);
    }
  });
});

describe('providerNetPosition: a debt is a receivable, never a negative payable', () => {
  it('reports negative when the receivable exceeds the payable', () => {
    expect(providerNetPosition(egp(1000), egp(4000))).toEqual({ payable: egp(1000), receivable: egp(4000), net: egp(-3000), negative: true });
    expect(providerNetPosition(egp(4000), egp(4000))).toMatchObject({ net: egp(0), negative: false });
    expect(providerNetPosition(egp(5000), egp(0))).toMatchObject({ net: egp(5000), negative: false });
  });
  it('refuses to mix currencies', () => expect(() => providerNetPosition(egp(1), sar(1))).toThrow());
});

describe('reserve math', () => {
  it('requirement is the validated percentage of the release (HALF_EVEN), zero while the gate is inactive or the release is not positive', () => {
    expect(reserveRequirement(egp(10000), policy(), 'EG', OPT)).toMatchObject({ retain: egp(1000), gate: { status: 'ACTIVE' } });
    expect(reserveRequirement(egp(5), policy({ values: { 'reserve.rolling.percent': { bps: 5000 } } }), 'EG', OPT).retain).toEqual(egp(2));
    expect(reserveRequirement(egp(10000), emptyPolicy('p', 'm', 'd'), 'EG', OPT)).toMatchObject({ retain: egp(0), gate: { status: 'INACTIVE_UNVALIDATED' } });
    expect(reserveRequirement(egp(0), policy(), 'EG', OPT).retain).toEqual(egp(0));
    expect(reserveRequirement(egp(-5), policy(), 'EG', OPT).retain).toEqual(egp(0));
    expect(reserveRequirement(sar(10000), policy(), 'SA', OPT).retain).toEqual(sar(1000));
  });
  it('lots are releasable whole once old enough (inclusive); other currencies, young lots, bad dates and an inactive gate release nothing', () => {
    const lots = [{ amount: egp(100), fundedAt: daysAgo(91) }, { amount: egp(200), fundedAt: daysAgo(90) }, { amount: egp(400), fundedAt: daysAgo(89) }, { amount: sar(800), fundedAt: daysAgo(500) }, { amount: egp(0), fundedAt: daysAgo(500) }, { amount: egp(1600), fundedAt: 'x' }];
    const r = reserveReleasable(lots, NOW, 'EGP', policy(), 'EG', OPT);
    expect(r.releasable).toEqual(egp(300)); expect(r.lots).toHaveLength(2); expect(r.gate.status).toBe('ACTIVE');
    expect(reserveReleasable(lots, NOW, 'SAR', policy(), 'SA', OPT).releasable).toEqual(sar(800));
    expect(reserveReleasable(lots, 'x', 'EGP', policy(), 'EG', OPT).releasable).toEqual(egp(0));
    expect(reserveReleasable(lots, NOW, 'EGP', emptyPolicy('p', 'm', 'd'), 'EG', OPT)).toMatchObject({ releasable: egp(0), lots: [] });
  });
});
