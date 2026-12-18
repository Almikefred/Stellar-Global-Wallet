/**
 * Exact Stellar claim-predicate semantics for claimable balances (#289).
 * Pure functions — no I/O.
 */

/**
 * Evaluates a claimable balance's claimants' predicates relative to `now`
 * (defaults to the current time). Returns whether any claimant can claim now
 * and the absolute timestamps bounding the claim window (if any).
 */
export function evaluateClaimPredicate(
  record: { claimants?: Array<{ predicate?: unknown }> },
  now: Date = new Date()
): { claimableNow: boolean; claimableAfter?: string; claimableBefore?: string } {
  const nowSec = Math.floor(now.getTime() / 1000);
  let claimableNow = false;
  let claimableAfter: number | undefined;
  let claimableBefore: number | undefined;

  for (const claimant of record.claimants ?? []) {
    if (isPredicateSatisfied(claimant.predicate, nowSec)) claimableNow = true;
    const window = predicateWindow(claimant.predicate, false);
    if (window.after !== undefined) {
      claimableAfter = claimableAfter === undefined ? window.after : Math.min(claimableAfter, window.after);
    }
    if (window.before !== undefined) {
      claimableBefore = claimableBefore === undefined ? window.before : Math.max(claimableBefore, window.before);
    }
  }

  return {
    claimableNow,
    claimableAfter: claimableAfter !== undefined ? new Date(claimableAfter * 1000).toISOString() : undefined,
    claimableBefore: claimableBefore !== undefined ? new Date(claimableBefore * 1000).toISOString() : undefined,
  };
}

/** `abs_before` / `abs_before_epoch` as UNIX seconds, or undefined. */
function absBeforeSeconds(p: Record<string, unknown>): number | undefined {
  if (typeof p.abs_before_epoch === "string" && /^\d+$/.test(p.abs_before_epoch)) {
    return Number(p.abs_before_epoch);
  }
  if (typeof p.abs_before === "string") {
    const ms = Date.parse(p.abs_before);
    return Number.isNaN(ms) ? undefined : Math.floor(ms / 1000);
  }
  return undefined;
}

/** Children of an `and`/`or` node: Horizon sends a 2-element array. */
function predicateChildren(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (value && typeof value === "object") {
    const parts = value as Record<string, unknown>;
    return [parts[0] ?? parts.left, parts[1] ?? parts.right];
  }
  return [];
}

/**
 * Exact Stellar claim-predicate semantics at ledger close time `nowSec`:
 * `abs_before: t` holds iff `now < t` (strict), `not` negates its operand,
 * `and`/`or` combine every child. Unknown or malformed nodes are not
 * satisfied, so a balance is never shown as claimable by mistake.
 */
export function isPredicateSatisfied(predicate: unknown, nowSec: number): boolean {
  if (!predicate || typeof predicate !== "object") return false;
  const p = predicate as Record<string, unknown>;
  if (p.unconditional === true) return true;
  if (p.not !== undefined) return !isPredicateSatisfied(p.not, nowSec);
  if (p.and !== undefined) {
    const children = predicateChildren(p.and);
    return children.length > 0 && children.every((c) => isPredicateSatisfied(c, nowSec));
  }
  if (p.or !== undefined) return predicateChildren(p.or).some((c) => isPredicateSatisfied(c, nowSec));
  const before = absBeforeSeconds(p);
  return before !== undefined && nowSec < before;
}

/**
 * Display bounds for a predicate. A plain `abs_before: t` ends the window at
 * `t`; under `not` it instead opens the window at `t` ("claimable after t").
 */
function predicateWindow(predicate: unknown, negated: boolean): { after?: number; before?: number } {
  if (!predicate || typeof predicate !== "object") return {};
  const p = predicate as Record<string, unknown>;
  if (p.not !== undefined) return predicateWindow(p.not, !negated);
  const children =
    p.and !== undefined ? predicateChildren(p.and) : p.or !== undefined ? predicateChildren(p.or) : null;
  if (children) {
    const out: { after?: number; before?: number } = {};
    for (const child of children) {
      const w = predicateWindow(child, negated);
      if (w.after !== undefined) out.after = out.after === undefined ? w.after : Math.max(out.after, w.after);
      if (w.before !== undefined) out.before = out.before === undefined ? w.before : Math.min(out.before, w.before);
    }
    return out;
  }
  const t = absBeforeSeconds(p);
  if (t === undefined) return {};
  return negated ? { after: t } : { before: t };
}
