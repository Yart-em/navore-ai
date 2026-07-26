/**
 * What a failed estimates request tells the caller.
 *
 * Handlers returned `(e as Error).message` verbatim, so a Postgres error reached
 * the desk as-is — including trigger text that interpolates identifiers, e.g.
 * `estimate … does not belong to tenant <uuid>`. That is a tenant id in a 500
 * body, handed to whoever provoked the error.
 *
 * It also flattened real conflicts into server faults: the parent-scope trigger
 * raises `check_violation` for "this is not the immediate successor" and "the
 * parent belongs to another estimate", both of which are the caller's request
 * losing a race or being wrong — a 409, not a 500.
 */

export interface SurfacedError {
  status: number;
  error: string;
  retryable?: boolean;
}

/** Postgres text that must never be echoed: it interpolates identifiers. */
const LEAKS_IDENTIFIERS = [
  /does not belong to tenant/i,
  /belongs to a different estimate or tenant/i,
  /parent revision .* not found/i,
];

const CONFLICTS: [RegExp, string, boolean][] = [
  [/must be the immediate successor/i,
    "this revision is no longer the immediate successor of its parent — reload and re-apply",
    true],
  [/only revision 0 may be parentless/i,
    "a revision without a parent must be revision 0 — reload and re-apply",
    true],
  // NOT retryable: an immutable row does not become mutable on the second
  // attempt, and telling a client to retry is telling it to loop.
  [/append-only/i,
    "this revision cannot be modified; a misclassification is retracted, never rewritten",
    false],
];

export function surfaceEstimateError(e: unknown): SurfacedError {
  const raw = e instanceof Error ? e.message : String(e);

  for (const [pattern, message, retryable] of CONFLICTS) {
    if (pattern.test(raw)) return { status: 409, error: message, retryable };
  }
  if (LEAKS_IDENTIFIERS.some((p) => p.test(raw))) {
    // Deliberately says nothing about which tenant or which row: the caller
    // already knows what they asked for, and anything more is an oracle.
    return { status: 404, error: "estimate or revision not found for this tenant" };
  }
  // The detail is dropped from the RESPONSE, not from the record: an operator
  // still needs to tell a statement timeout from a TypeError, and the caller
  // must not be the one who learns it.
  console.error("[estimates] unclassified failure:", raw);
  return { status: 500, error: "estimate revision request failed" };
}
