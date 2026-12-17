import { evaluateClaimPredicate, isPredicateSatisfied } from "../../src/services/stellar";
import {
  evaluateClaimPredicate as evaluateFeedPredicate,
  extractPredicateBounds,
} from "../../src/services/activityFeed";

// Boundary instant: 2026-01-01T00:00:00Z.
const T = 1_767_225_600;
const ISO = new Date(T * 1000).toISOString();
const at = (sec: number) => new Date(sec * 1000);

const before = (t = T) => ({ abs_before: new Date(t * 1000).toISOString() });
const beforeEpoch = (t = T) => ({ abs_before_epoch: String(t) });
const after = (t = T) => ({ not: before(t) }); // Horizon's form of "claimable after t"

describe("isPredicateSatisfied — exact time boundaries (#402)", () => {
  it("abs_before is strict: claimable one second before, not at the instant", () => {
    expect(isPredicateSatisfied(before(), T - 1)).toBe(true);
    expect(isPredicateSatisfied(before(), T)).toBe(false);
    expect(isPredicateSatisfied(before(), T + 1)).toBe(false);
  });

  it("abs_before_epoch behaves the same as abs_before", () => {
    expect(isPredicateSatisfied(beforeEpoch(), T - 1)).toBe(true);
    expect(isPredicateSatisfied(beforeEpoch(), T)).toBe(false);
  });

  it("not(abs_before) opens exactly at the instant", () => {
    expect(isPredicateSatisfied(after(), T - 1)).toBe(false);
    expect(isPredicateSatisfied(after(), T)).toBe(true);
    expect(isPredicateSatisfied(after(), T + 1)).toBe(true);
  });

  it("and(after a, before b) is a half-open window [a, b)", () => {
    const window = { and: [after(T), before(T + 60)] };
    expect(isPredicateSatisfied(window, T - 1)).toBe(false);
    expect(isPredicateSatisfied(window, T)).toBe(true);
    expect(isPredicateSatisfied(window, T + 59)).toBe(true);
    expect(isPredicateSatisfied(window, T + 60)).toBe(false);
  });

  it("or of two disjoint windows is satisfied in either and not between", () => {
    const p = { or: [before(T), after(T + 100)] };
    expect(isPredicateSatisfied(p, T - 1)).toBe(true);
    expect(isPredicateSatisfied(p, T + 50)).toBe(false);
    expect(isPredicateSatisfied(p, T + 100)).toBe(true);
  });

  it("handles nested not/and/or", () => {
    // not(and(after T, before T+60)) — claimable outside the window.
    const p = { not: { and: [after(T), before(T + 60)] } };
    expect(isPredicateSatisfied(p, T - 1)).toBe(true);
    expect(isPredicateSatisfied(p, T + 30)).toBe(false);
    expect(isPredicateSatisfied(p, T + 60)).toBe(true);
    expect(isPredicateSatisfied({ not: { not: before() } }, T - 1)).toBe(true);
  });

  it("unconditional is always satisfied; malformed predicates never are", () => {
    expect(isPredicateSatisfied({ unconditional: true }, T)).toBe(true);
    for (const bad of [null, undefined, "x", {}, { abs_before: "garbage" }, { and: [] }]) {
      expect(isPredicateSatisfied(bad, T)).toBe(false);
    }
  });
});

describe("evaluateClaimPredicate (stellar.ts) at boundaries", () => {
  it("regression: not(abs_before) is not claimable before its time", () => {
    const record = { claimants: [{ predicate: after() }] };
    expect(evaluateClaimPredicate(record, at(T - 1))).toEqual({
      claimableNow: false,
      claimableAfter: ISO,
      claimableBefore: undefined,
    });
    expect(evaluateClaimPredicate(record, at(T)).claimableNow).toBe(true);
  });

  it("reports both bounds for a window and expires at the end instant", () => {
    const record = { claimants: [{ predicate: { and: [after(T), before(T + 60)] } }] };
    const r = evaluateClaimPredicate(record, at(T + 60));
    expect(r.claimableNow).toBe(false);
    expect(r.claimableAfter).toBe(ISO);
    expect(r.claimableBefore).toBe(new Date((T + 60) * 1000).toISOString());
  });

  it("is claimable when any claimant is", () => {
    const record = { claimants: [{ predicate: before(T) }, { predicate: after(T) }] };
    expect(evaluateClaimPredicate(record, at(T - 1)).claimableNow).toBe(true);
    expect(evaluateClaimPredicate(record, at(T)).claimableNow).toBe(true);
  });
});

describe("activity feed predicate summary at boundaries", () => {
  it("treats not(abs_before) as a start bound, not an expiry", () => {
    expect(extractPredicateBounds(after())).toEqual({ after: at(T) });
    expect(evaluateFeedPredicate(after(), at(T - 1)).state).toBe("claimable_after");
    expect(evaluateFeedPredicate(after(), at(T)).state).toBe("claimable_now");
  });

  it("expires exactly at abs_before", () => {
    expect(evaluateFeedPredicate(before(), at(T - 1)).state).toBe("claimable_before");
    expect(evaluateFeedPredicate(before(), at(T)).state).toBe("expired");
  });
});
