import { describe, expect, it } from 'vitest';
import {
  computePayoutExclusion, computeReleasable, decideSuspensionPayoutRace, emptyPolicy, evaluateHoldClock, evaluateHoldProposal, holdProviderView, holdRemainder, HOLD_CLASSES, HOLD_CLASS_RULES,
  type HoldProposal, type LockEvent,
} from '@kiorly/pay-contract/holds';
import { aed, daysAgo, daysAhead, egp, hold, NOW, OPT, policy, sar } from './_recovery-helpers';

const proposal = (o: Partial<HoldProposal> = {}): HoldProposal => ({ holdId: 'h1', providerId: 'p1', holdClass: 'ADMIN_SUSPENSION', scope: { kind: 'PROVIDER_FULL' }, reason: 'licence check', reviewDueAt: daysAhead(10), makerId: 'maker', placer: 'OPS', automated: false, now: NOW, ...o });

describe('hold placement (R082-2)', () => {
  it('protective human placement is ALWAYS available, even with an empty policy: reason, human review date, allowed placer and scope', () => {
    const d = evaluateHoldProposal(proposal(), emptyPolicy('p', 'm', 'd'), 'EG', OPT);
    expect(d).toEqual({ valid: true, errors: [], activation: 'CHECKER' });
  });
  it('requires a maker, a reason and a human-set review date in the future (no default is supplied)', () => {
    const e = (o: Partial<HoldProposal>) => evaluateHoldProposal(proposal(o), policy(), 'EG', OPT).errors;
    expect(e({ makerId: '' })).toEqual(['MAKER_REQUIRED']);
    expect(e({ reason: '' })).toEqual(['REASON_REQUIRED']);
    expect(e({ reason: '   ' })).toEqual(['REASON_REQUIRED']);
    expect(e({ reviewDueAt: '' })).toEqual(['REVIEW_DATE_REQUIRED']);
    expect(e({ reviewDueAt: 'garbage' })).toEqual(['REVIEW_DATE_REQUIRED']);
    expect(e({ reviewDueAt: NOW })).toEqual(['REVIEW_DATE_NOT_FUTURE']);
    expect(e({ reviewDueAt: daysAgo(1) })).toEqual(['REVIEW_DATE_NOT_FUTURE']);
    expect(e({ now: 'garbage' })).toEqual(['REVIEW_DATE_NOT_FUTURE']);
    expect(e({ reviewDueAt: daysAhead(1) })).toEqual([]);
  });
  it('the validated maximum review interval caps the date (inclusive); an unvalidated maximum does not', () => {
    const e = (days: number, pol = policy()) => evaluateHoldProposal(proposal({ reviewDueAt: daysAhead(days) }), pol, 'EG', OPT).errors;
    expect(e(30)).toEqual([]); expect(e(31)).toEqual(['REVIEW_DATE_BEYOND_MAX']); expect(e(400, policy({ unvalidated: ['hold.reviewIntervalMax'] }))).toEqual([]);
    expect(evaluateHoldProposal(proposal({ reviewDueAt: daysAhead(400) }), policy(), 'XX', OPT).errors).toEqual([]); // unknown country: nothing to cap with
  });
  it('class rules: placer and scope must be allowed for the class', () => {
    expect(evaluateHoldProposal(proposal({ placer: 'RISK' }), policy(), 'EG', OPT).errors).toEqual(['PLACER_NOT_ALLOWED']);
    expect(evaluateHoldProposal(proposal({ holdClass: 'CONFIRMED_FRAUD', placer: 'RISK' }), policy(), 'EG', OPT).valid).toBe(true);
    expect(evaluateHoldProposal(proposal({ holdClass: 'COMPLIANCE_INVESTIGATION', placer: 'OPS' }), policy(), 'EG', OPT).errors).toEqual(['PLACER_NOT_ALLOWED']);
    expect(evaluateHoldProposal(proposal({ holdClass: 'FINANCIAL_DISPUTE', placer: 'SYSTEM', scope: { kind: 'PROVIDER_FULL' } }), policy(), 'EG', OPT).errors).toEqual(['SCOPE_NOT_ALLOWED_FOR_CLASS']);
    expect(evaluateHoldProposal(proposal({ holdClass: 'FINANCIAL_DISPUTE', placer: 'OPS', scope: { kind: 'DISPUTED_AMOUNT', disputeId: 'd1', amount: egp(100) } }), policy(), 'EG', OPT).valid).toBe(true);
    expect(evaluateHoldProposal(proposal({ holdClass: 'PERMANENT_TERMINATION', scope: { kind: 'PROVIDER_PARTIAL', amount: egp(5) } }), policy(), 'EG', OPT).errors).toEqual(['SCOPE_NOT_ALLOWED_FOR_CLASS']);
  });
  it('scope validity: positive amounts, a dispute id, unique non-empty payment ids', () => {
    const e = (scope: HoldProposal['scope'], holdClass: HoldProposal['holdClass'] = 'ADMIN_SUSPENSION') => evaluateHoldProposal(proposal({ scope, holdClass }), policy(), 'EG', OPT).errors;
    expect(e({ kind: 'PROVIDER_PARTIAL', amount: egp(0) })).toEqual(['SCOPE_INVALID']);
    expect(e({ kind: 'PROVIDER_PARTIAL', amount: egp(1.5) })).toEqual(['SCOPE_INVALID']);
    expect(e({ kind: 'PROVIDER_PARTIAL', amount: egp(1) })).toEqual([]);
    expect(e({ kind: 'TRANSACTION', paymentIds: [] })).toEqual(['SCOPE_INVALID']);
    expect(e({ kind: 'TRANSACTION', paymentIds: ['a', 'a'] })).toEqual(['SCOPE_INVALID']);
    expect(e({ kind: 'TRANSACTION', paymentIds: ['a', ''] })).toEqual(['SCOPE_INVALID']);
    expect(e({ kind: 'TRANSACTION', paymentIds: ['a', 'b'] })).toEqual([]);
    expect(e({ kind: 'DISPUTED_AMOUNT', disputeId: '', amount: egp(1) })).toEqual(['SCOPE_INVALID']);
    expect(e({ kind: 'DISPUTED_AMOUNT', disputeId: 'd', amount: egp(0) })).toEqual(['SCOPE_INVALID']);
    expect(e({ kind: 'NOPE' } as never)).toEqual(['SCOPE_NOT_ALLOWED_FOR_CLASS', 'SCOPE_INVALID']);
  });
  it('automated placement needs: a SYSTEM placer, a class that can auto-place, the AUTO_PLACE_HOLD gate, and the class in the validated list', () => {
    const auto = (o: Partial<HoldProposal> = {}, pol = policy()) => evaluateHoldProposal(proposal({ automated: true, placer: 'SYSTEM', holdClass: 'LICENCE_EXPIRY', ...o }), pol, 'EG', OPT);
    expect(auto()).toMatchObject({ valid: true, errors: [], activation: 'AUTOMATED_RULE', gate: { status: 'ACTIVE' } });
    expect(auto({ placer: 'OPS' }).errors).toEqual(['SYSTEM_PLACER_REQUIRED_FOR_AUTO']);
    expect(auto({ holdClass: 'ADMIN_SUSPENSION', placer: 'SYSTEM' }).errors).toEqual(expect.arrayContaining(['AUTO_NOT_ALLOWED_FOR_CLASS', 'PLACER_NOT_ALLOWED']));
    expect(auto({ holdClass: 'CONFIRMED_FRAUD' }).errors).toContain('AUTO_NOT_ALLOWED_FOR_CLASS');
    expect(auto({}, policy({ unvalidated: ['hold.partialReleaseRule'] }))).toMatchObject({ valid: false, errors: ['AUTO_GATE_INACTIVE'], gate: { status: 'INACTIVE_UNVALIDATED' } });
    expect(auto({}, emptyPolicy('p', 'm', 'd')).errors).toEqual(['AUTO_GATE_INACTIVE']);
    expect(auto({}, policy({ values: { 'hold.autoPlaceClasses': ['SUSPECTED_FRAUD'] } })).errors).toEqual(['AUTO_CLASS_NOT_VALIDATED']);
    expect(evaluateHoldProposal(proposal({ automated: true, placer: 'SYSTEM', holdClass: 'LICENCE_EXPIRY' }), policy(), 'EG').errors).toEqual(['AUTO_GATE_INACTIVE']); // no TEST-ONLY opt-in
  });
  it('a human placement carries no gate in its result; every class has at least one placer that is valid for a full or allowed scope', () => {
    expect(evaluateHoldProposal(proposal(), policy(), 'EG', OPT).gate).toBeUndefined();
    for (const c of HOLD_CLASSES) {
      const r = HOLD_CLASS_RULES[c]; const kind = r.allowedScopes[0]!;
      const scope = kind === 'PROVIDER_FULL' ? { kind } : kind === 'PROVIDER_PARTIAL' ? { kind, amount: egp(1) } : kind === 'TRANSACTION' ? { kind, paymentIds: ['a'] } : { kind, disputeId: 'd', amount: egp(1) };
      for (const placer of r.placers) expect(evaluateHoldProposal(proposal({ holdClass: c, placer, scope: scope as never }), policy(), 'EG', OPT).valid).toBe(true);
    }
  });
});

describe('review clock: expiry only forces a review, it never releases and never forfeits', () => {
  it('reports overdue always; moves to REVIEW_DUE automatically only with the validated AUTO_EXPIRE_HOLD gate', () => {
    const h = hold({ reviewDueAt: daysAgo(1) });
    expect(evaluateHoldClock(h, NOW, policy(), 'EG', OPT)).toMatchObject({ overdue: true, autoTransition: true, target: 'REVIEW_DUE', gate: { status: 'ACTIVE' } });
    expect(evaluateHoldClock(h, NOW, emptyPolicy('p', 'm', 'd'), 'EG', OPT)).toMatchObject({ overdue: true, autoTransition: false, target: null });
    expect(evaluateHoldClock(h, NOW, policy(), 'EG')).toMatchObject({ overdue: true, autoTransition: false });
  });
  it('the due instant counts (inclusive); not yet due is not overdue; bad dates are not overdue', () => {
    expect(evaluateHoldClock(hold({ reviewDueAt: NOW }), NOW, policy(), 'EG', OPT).overdue).toBe(true);
    expect(evaluateHoldClock(hold({ reviewDueAt: daysAhead(1) }), NOW, policy(), 'EG', OPT)).toMatchObject({ overdue: false, autoTransition: false, target: null });
    expect(evaluateHoldClock(hold({ reviewDueAt: 'x' }), NOW, policy(), 'EG', OPT).overdue).toBe(false);
    expect(evaluateHoldClock(hold({ reviewDueAt: daysAgo(1) }), 'x', policy(), 'EG', OPT).overdue).toBe(false);
  });
  it('only states with a REVIEW_DUE edge move; REVIEW_DUE stays overdue but is not moved again; others never', () => {
    for (const state of ['ACTIVE', 'PARTIALLY_RELEASED'] as const) expect(evaluateHoldClock(hold({ state, reviewDueAt: daysAgo(1) }), NOW, policy(), 'EG', OPT)).toMatchObject({ overdue: true, autoTransition: true });
    expect(evaluateHoldClock(hold({ state: 'REVIEW_DUE', reviewDueAt: daysAgo(1) }), NOW, policy(), 'EG', OPT)).toMatchObject({ overdue: true, autoTransition: false, target: null });
    for (const state of ['PROPOSED', 'APPEALED', 'RELEASED', 'CONVERTED', 'ORDER_PENDING', 'CLOSED'] as const) expect(evaluateHoldClock(hold({ state, reviewDueAt: daysAgo(1) }), NOW, policy(), 'EG', OPT)).toMatchObject({ overdue: false, autoTransition: false, target: null });
  });
});

describe('what the provider sees (neutral until counsel validates wording)', () => {
  it('neutral under review while the notification gate is inactive or the class is not marked disclose', () => {
    expect(holdProviderView({ holdClass: 'SUSPECTED_FRAUD' }, emptyPolicy('p', 'm', 'd'), 'EG', OPT)).toEqual({ status: 'UNDER_REVIEW', disclosed: false });
    expect(holdProviderView({ holdClass: 'ADMIN_SUSPENSION' }, policy(), 'EG')).toEqual({ status: 'UNDER_REVIEW', disclosed: false });
    expect(holdProviderView({ holdClass: 'SUSPECTED_FRAUD' }, policy(), 'EG', OPT)).toEqual({ status: 'UNDER_REVIEW', disclosed: false }); // validated map has no entry for this class
    const off = policy({ values: { 'hold.notificationByClass': { ADMIN_SUSPENSION: { disclose: false, templateRef: 't' } } } });
    expect(holdProviderView({ holdClass: 'ADMIN_SUSPENSION' }, off, 'EG', OPT)).toEqual({ status: 'UNDER_REVIEW', disclosed: false });
  });
  it('discloses class and template only for a validated class entry marked disclose', () => {
    expect(holdProviderView({ holdClass: 'ADMIN_SUSPENSION' }, policy(), 'EG', OPT)).toEqual({ status: 'ON_HOLD', disclosed: true, holdClass: 'ADMIN_SUSPENSION', templateRef: 'TEST-ONLY-template' });
  });
});

describe('hold amounts', () => {
  it('remainder is placed minus released, converted and disposed, never negative', () => {
    expect(holdRemainder(hold({ released: egp(1000), converted: egp(500), disposed: egp(250) }))).toEqual(egp(3250));
    expect(holdRemainder(hold({ released: egp(6000) }))).toEqual(egp(0));
    expect(holdRemainder(hold({ placed: sar(70) }).placed.currency === 'SAR' ? hold({ placed: sar(70), released: sar(10), converted: sar(0), disposed: sar(0) }) : hold())).toEqual(sar(60));
  });
  it('A-13 releasable: the undisputed part of the remainder; for a dispute hold the scope amount is the disputed amount', () => {
    expect(computeReleasable(hold({ placed: egp(10000), scope: { kind: 'PROVIDER_FULL' } }), egp(3000))).toEqual(egp(7000));
    expect(computeReleasable(hold({ placed: egp(10000), scope: { kind: 'PROVIDER_FULL' } }))).toEqual(egp(10000));
    expect(computeReleasable(hold({ placed: egp(10000), released: egp(2000), scope: { kind: 'PROVIDER_FULL' } }), egp(3000))).toEqual(egp(5000));
    expect(computeReleasable(hold({ placed: egp(10000), scope: { kind: 'PROVIDER_FULL' } }), egp(12000))).toEqual(egp(0));
    expect(computeReleasable(hold({ placed: egp(5000), scope: { kind: 'DISPUTED_AMOUNT', disputeId: 'd', amount: egp(5000) } }))).toEqual(egp(0));
    expect(computeReleasable(hold({ placed: egp(5000), scope: { kind: 'DISPUTED_AMOUNT', disputeId: 'd', amount: egp(2000) } }))).toEqual(egp(3000));
    expect(computeReleasable(hold({ placed: egp(5000), scope: { kind: 'DISPUTED_AMOUNT', disputeId: 'd', amount: egp(2000) } }), egp(0))).toEqual(egp(5000));
    expect(computeReleasable(hold({ placed: egp(5000), scope: { kind: 'PROVIDER_FULL' } }), sar(1))).toEqual(egp(0)); // another currency never reduces or releases
  });
});

describe('payout exclusion (A-12, A-13)', () => {
  const full = hold({ holdId: 'F', scope: { kind: 'PROVIDER_FULL' }, placed: egp(0), ledgerMoved: false });
  it('a full hold excludes the whole payable; no hold excludes nothing', () => {
    expect(computePayoutExclusion([full], egp(8000), 'prov1')).toEqual({ excluded: egp(8000), payable: egp(0), blockedBy: ['F'] });
    expect(computePayoutExclusion([], egp(8000), 'prov1')).toEqual({ excluded: egp(0), payable: egp(8000), blockedBy: [] });
  });
  it('partial and disputed-amount holds exclude their remainder when the money is still in payable; ledger-moved money is not excluded twice', () => {
    const partial = hold({ holdId: 'P', ledgerMoved: false, placed: egp(3000) });
    const disputed = hold({ holdId: 'D', ledgerMoved: false, scope: { kind: 'DISPUTED_AMOUNT', disputeId: 'd', amount: egp(1000) }, placed: egp(1000), released: egp(400) });
    expect(computePayoutExclusion([partial, disputed], egp(8000), 'prov1')).toEqual({ excluded: egp(3600), payable: egp(4400), blockedBy: ['P', 'D'] });
    expect(computePayoutExclusion([hold({ holdId: 'M', ledgerMoved: true })], egp(8000), 'prov1')).toEqual({ excluded: egp(0), payable: egp(8000), blockedBy: [] });
    expect(computePayoutExclusion([partial], egp(2000), 'prov1')).toEqual({ excluded: egp(2000), payable: egp(0), blockedBy: ['P'] }); // never more than the payable
  });
  it('transaction holds exclude the named payments once, even when two holds name the same payment', () => {
    const t1 = hold({ holdId: 'T1', ledgerMoved: false, scope: { kind: 'TRANSACTION', paymentIds: ['a', 'b'] } });
    const t2 = hold({ holdId: 'T2', ledgerMoved: false, scope: { kind: 'TRANSACTION', paymentIds: ['b', 'c'] } });
    const amounts = { a: egp(100), b: egp(200), c: egp(400), z: egp(800) };
    expect(computePayoutExclusion([t1, t2], egp(10000), 'prov1', amounts)).toEqual({ excluded: egp(700), payable: egp(9300), blockedBy: ['T1', 'T2'] });
    expect(computePayoutExclusion([t1], egp(10000), 'prov1', { a: egp(100), b: sar(50) })).toMatchObject({ excluded: egp(100) }); // other-currency payment ignored
    expect(computePayoutExclusion([t1], egp(10000), 'prov1', { a: egp(0), b: egp(-5) })).toMatchObject({ excluded: egp(0), blockedBy: [] });
    expect(computePayoutExclusion([t1], egp(10000), 'prov1')).toMatchObject({ excluded: egp(0) });
  });
  it('only blocking states count; PROPOSED, RELEASED, CONVERTED and CLOSED do not', () => {
    for (const state of ['PROPOSED', 'RELEASED', 'CONVERTED', 'CLOSED'] as const) expect(computePayoutExclusion([{ ...full, state }], egp(8000), 'prov1').excluded).toEqual(egp(0));
    for (const state of ['ACTIVE', 'REVIEW_DUE', 'APPEALED', 'PARTIALLY_RELEASED', 'ORDER_PENDING'] as const) expect(computePayoutExclusion([{ ...full, state }], egp(8000), 'prov1').excluded).toEqual(egp(8000));
  });
  it('isolation: another provider and another currency never block (A-19)', () => {
    expect(computePayoutExclusion([{ ...full, providerId: 'other' }], egp(8000), 'prov1').excluded).toEqual(egp(0));
    expect(computePayoutExclusion([{ ...full, placed: sar(0) }], egp(8000), 'prov1').excluded).toEqual(egp(0));
    expect(computePayoutExclusion([full], aed(8000), 'prov1').payable).toEqual(aed(8000));
  });
  it('a negative payable is treated as nothing to pay', () => {
    expect(computePayoutExclusion([full], egp(-5), 'prov1')).toEqual({ excluded: egp(0), payable: egp(0), blockedBy: ['F'] });
    expect(computePayoutExclusion([], egp(-5), 'prov1')).toEqual({ excluded: egp(0), payable: egp(0), blockedBy: [] });
  });
});

describe('A-9 suspension versus payout race: deterministic, never paid and held on the same money', () => {
  const hp = (amount: number, holdId = 'h1'): LockEvent => ({ kind: 'HOLD_PLACED', holdId, amount: egp(amount) });
  const claim: LockEvent = { kind: 'PAYOUT_CLAIMED', payoutId: 'po1' };
  const ret = (amount: number): LockEvent => ({ kind: 'PAYOUT_RETURNED', payoutId: 'po1', amount: egp(amount) });
  it('hold first: the held amount is excluded and the payout takes only the rest', () => {
    const r = decideSuspensionPayoutRace({ payable: egp(10000), events: [hp(4000), claim] });
    expect(r).toMatchObject({ status: 'OK', paid: egp(6000), held: egp(4000), pendingHold: egp(0), payable: egp(0) });
  });
  it('payout first: the submitted money is untouchable, the hold is pending until a return', () => {
    const r = decideSuspensionPayoutRace({ payable: egp(10000), events: [claim, hp(4000)] });
    expect(r).toMatchObject({ paid: egp(10000), held: egp(0), pendingHold: egp(4000), payable: egp(0) });
    const back = decideSuspensionPayoutRace({ payable: egp(10000), events: [claim, hp(4000), ret(10000)] });
    expect(back).toMatchObject({ paid: egp(0), held: egp(4000), pendingHold: egp(0), payable: egp(6000) });
    const partialBack = decideSuspensionPayoutRace({ payable: egp(10000), events: [claim, hp(4000), ret(1500)] });
    expect(partialBack).toMatchObject({ paid: egp(8500), held: egp(1500), pendingHold: egp(2500), payable: egp(0) });
  });
  it('a full hold on everything leaves nothing to pay; a hold larger than payable is partly pending; a return beyond what was paid is capped', () => {
    expect(decideSuspensionPayoutRace({ payable: egp(5000), events: [hp(5000), claim] })).toMatchObject({ paid: egp(0), held: egp(5000), payable: egp(0) });
    expect(decideSuspensionPayoutRace({ payable: egp(5000), events: [hp(9000), claim] })).toMatchObject({ paid: egp(0), held: egp(5000), pendingHold: egp(4000) });
    expect(decideSuspensionPayoutRace({ payable: egp(5000), events: [claim, ret(99999)] })).toMatchObject({ paid: egp(0), payable: egp(5000) });
    expect(decideSuspensionPayoutRace({ payable: egp(5000), events: [claim, claim] })).toMatchObject({ paid: egp(5000), payable: egp(0) });
  });
  it('exposes every step and has no events means everything stays payable', () => {
    const r = decideSuspensionPayoutRace({ payable: egp(100), events: [hp(30), claim] });
    expect(r.steps).toHaveLength(2); expect(r.steps[0]).toMatchObject({ heldAfter: egp(30), payableAfter: egp(70), paidAfter: egp(0), pendingAfter: egp(0) }); expect(r.steps[1]).toMatchObject({ paidAfter: egp(70), payableAfter: egp(0) });
    expect(decideSuspensionPayoutRace({ payable: egp(100), events: [] })).toMatchObject({ paid: egp(0), held: egp(0), payable: egp(100), steps: [] });
  });
  it('rejects mixed currencies, negative or fractional amounts and a negative starting payable', () => {
    expect(decideSuspensionPayoutRace({ payable: egp(100), events: [{ kind: 'HOLD_PLACED', holdId: 'h', amount: sar(1) }] })).toMatchObject({ status: 'INVALID_INPUT', invalidReason: 'CURRENCY_MISMATCH', payable: egp(100), paid: egp(0) });
    expect(decideSuspensionPayoutRace({ payable: egp(100), events: [ret(-1)] })).toMatchObject({ status: 'INVALID_INPUT', invalidReason: 'AMOUNT_INVALID' });
    expect(decideSuspensionPayoutRace({ payable: egp(100), events: [hp(1.5)] })).toMatchObject({ status: 'INVALID_INPUT', invalidReason: 'AMOUNT_INVALID' });
    expect(decideSuspensionPayoutRace({ payable: egp(-1), events: [] })).toMatchObject({ status: 'INVALID_INPUT', invalidReason: 'AMOUNT_INVALID' });
    expect(decideSuspensionPayoutRace({ payable: egp(1.5), events: [] }).status).toBe('INVALID_INPUT');
  });
  it('property over every ordering of hold, payout and return events: conservation, no unit both paid and held, deterministic', () => {
    const events: LockEvent[] = [hp(3000, 'h1'), hp(2500, 'h2'), claim, ret(4000)];
    const perms = (xs: LockEvent[]): LockEvent[][] => (xs.length <= 1 ? [xs] : xs.flatMap((x, i) => perms([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p])));
    const all = perms(events); expect(all).toHaveLength(24);
    for (const total of [0, 1, 2500, 7000, 10000]) for (const order of all) {
      const r = decideSuspensionPayoutRace({ payable: egp(total), events: order });
      expect(r.status).toBe('OK');
      expect(r.paid.amountMinor + r.held.amountMinor + r.payable.amountMinor).toBe(total); // conservation
      for (const m of [r.paid, r.held, r.payable, r.pendingHold]) expect(m.amountMinor).toBeGreaterThanOrEqual(0);
      for (const s of r.steps) expect(s.paidAfter.amountMinor + s.heldAfter.amountMinor + s.payableAfter.amountMinor).toBe(total);
      expect(r.held.amountMinor + r.pendingHold.amountMinor).toBeLessThanOrEqual(5500);
      expect(decideSuspensionPayoutRace({ payable: egp(total), events: order })).toEqual(r);
      const at = (pred: (e: LockEvent) => boolean) => order.findIndex(pred);
      const claimAt = at((e) => e.kind === 'PAYOUT_CLAIMED'); const lastHold = Math.max(at((e) => e.kind === 'HOLD_PLACED' && e.holdId === 'h1'), at((e) => e.kind === 'HOLD_PLACED' && e.holdId === 'h2')); const retAt = at((e) => e.kind === 'PAYOUT_RETURNED');
      if (lastHold < claimAt && retAt > claimAt) { expect(r.held.amountMinor).toBe(Math.min(5500, total)); expect(r.paid.amountMinor + r.payable.amountMinor).toBe(total - Math.min(5500, total)); } // holds first: the payout only ever sees the rest
      if (claimAt < at((e) => e.kind === 'HOLD_PLACED') && retAt > claimAt) expect(r.paid.amountMinor + r.held.amountMinor + r.payable.amountMinor).toBe(total);
    }
  });
});
