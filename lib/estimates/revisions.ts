/**
 * The estimate revision chain — persistence for the Estimate Card's edits.
 *
 * `ui` renders the card and the diff ribbon; this owns the chain underneath it.
 * The engine is `kimi`'s and is read-only here: a revision records what the desk
 * changed and what the engine then produced, it never recomputes.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import {
  classifyEdit, diffInputs, teachableEdits,
  type ClassifiedEdit, type ClassifyOptions, type EditClass,
} from "./classify";

export const REVISIONS_VERSION = "estimate-revisions-v1.0";

export interface RevisionRow {
  id: string;
  estimate_id: string;
  parent_revision_id: string | null;
  revision_no: number;
  inputs: Record<string, unknown>;
  outputs: Record<string, unknown>;
  edited_fields: ClassifiedEdit[];
  /**
   * `{field: {class, confident}}`. Declared as `Record<string,string>` while the
   * writer stored objects, so a card checking `edit_classes[f] === "scenario"`
   * compiled clean and was always false.
   */
  edit_classes: Record<string, { class: EditClass; confident: boolean }>;
  /** Returned by `select("*")`; a ribbon cannot tell live from retracted without them. */
  tenant_id?: string;
  confirmed?: boolean;
  retracted_at?: string | null;
  retracted_by?: string | null;
  retraction_reason?: string | null;
  engine_version: string | null;
  graph_version: string | null;
  source: string;
  created_at: string;
}

export type RevisionAction = "confirm" | "retract";

/**
 * Which of the two acts a PATCH body asks for, or `null` if it does not say.
 *
 * Extracted from the route and given a name because the previous form was
 * `body.action === "confirm" ? "confirm" : "retract"` — a DESTRUCTIVE DEFAULT.
 * `"Confirm"`, `"confirm "`, `1`, a client that omits the field on the confirm
 * button: every one of them retracted. And retraction is the irreversible half
 * (a second attempt 409s) and the half that deletes this revision's
 * corrections, so a typo did the opposite of what the desk pressed, for good.
 *
 * A destructive act is asked for by name. The one inference kept is the shape
 * the endpoint documents — a `retraction_reason` on its own — because naming a
 * reason for retracting is not ambiguous about what is wanted.
 */
export function parseRevisionAction(rawAction: unknown, reason: string): RevisionAction | null {
  if (rawAction === undefined || rawAction === null) {
    return reason.trim().length > 0 ? "retract" : null;
  }
  return rawAction === "confirm" || rawAction === "retract" ? rawAction : null;
}

export class RevisionConflictError extends Error {
  constructor(estimateId: string, detail?: string) {
    super(detail ?? `estimate ${estimateId} gained a revision since this one was based — reload and re-apply`);
    this.name = "RevisionConflictError";
  }
}

/** The chain for one estimate, oldest first. Tenant-filtered. */
export async function loadChain(
  db: SupabaseClient,
  tenantId: string,
  estimateId: string,
  opts: { last?: number } = {},
): Promise<RevisionRow[]> {
  // Bounded IN THE QUERY when asked. Slicing in JS after fetching everything
  // left the read unbounded — the page got quietly slower as the chain grew,
  // which is the thing the bound was introduced to prevent — and would have
  // silently lied about the total if PostgREST's own row cap ever engaged.
  const q = db
    .from("estimate_revisions")
    .select("*")
    .eq("tenant_id", tenantId)
    .eq("estimate_id", estimateId);

  if (opts.last !== undefined) {
    const { data, error } = await q
      .order("revision_no", { ascending: false })
      .limit(Math.max(1, Math.floor(opts.last)));
    if (error) throw new Error(`loadChain failed: ${error.message}`);
    return ((data ?? []) as RevisionRow[]).slice().reverse();
  }

  const { data, error } = await q.order("revision_no", { ascending: true });
  if (error) throw new Error(`loadChain failed: ${error.message}`);
  return (data ?? []) as RevisionRow[];
}

/** One revision by number — used to keep revision 0 when the tail is truncated. */
export async function loadRevisionNo(
  db: SupabaseClient,
  tenantId: string,
  estimateId: string,
  revisionNo: number,
): Promise<RevisionRow | null> {
  const { data, error } = await db
    .from("estimate_revisions")
    .select("*")
    .eq("tenant_id", tenantId)
    .eq("estimate_id", estimateId)
    .eq("revision_no", revisionNo)
    .maybeSingle();
  if (error) throw new Error(`loadRevisionNo failed: ${error.message}`);
  return (data as RevisionRow | null) ?? null;
}

/** How many revisions the chain count is measured over before it is estimated. */
export async function countChain(
  db: SupabaseClient,
  tenantId: string,
  estimateId: string,
): Promise<number> {
  const { count, error } = await db
    .from("estimate_revisions")
    .select("id", { count: "exact", head: true })
    .eq("tenant_id", tenantId)
    .eq("estimate_id", estimateId);
  if (error) throw new Error(`countChain failed: ${error.message}`);
  return count ?? 0;
}

export interface AppendInput {
  tenant_id: string;
  estimate_id: string;
  inputs: Record<string, unknown>;
  outputs: Record<string, unknown>;
  engine_version?: string | null;
  graph_version?: string | null;
  created_by?: string | null;
  source?: string;
  /**
   * The revision this edit was made against — the optimistic-concurrency key.
   *
   * REQUIRED for any append onto a non-empty chain. It was optional, and the
   * route defaulted it to null, so the guard below short-circuited and the
   * append silently re-parented onto whatever the head had become. See the note
   * on `appendRevision`.
   */
  based_on_revision_no?: number | null;
  /**
   * The desk asserts these edits are real. Only then do they reach calibration.
   */
  confirmed?: boolean;
  classify?: ClassifyOptions;
}

/**
 * Append a revision.
 *
 * The parent is whatever the chain currently ends with, and `based_on_revision_no`
 * must match it. Two desks editing the same card would otherwise each append off
 * the same parent and the "chain" would fork — after which the diff ribbon shows
 * one branch and the other desk's edit is invisible without ever having failed.
 *
 * THE CHECK IS NOW MANDATORY, not opt-in. While it was optional an omitted key
 * did not merely skip the check, it FABRICATED EVIDENCE: desk A corrects bunkers
 * 620 → 700, desk B (still looking at the pre-A card) fixes only a port and
 * posts, and the diff runs against A's head. The result is a `market_correction`
 * from 700 back to 620 that no human made — `confident: true`, therefore
 * teachable the moment anyone confirms, and by design it moves a cell that
 * prices other desks' deals. A's edit is reverted in the same breath.
 */
export async function appendRevision(
  db: SupabaseClient,
  input: AppendInput,
): Promise<{ revision: RevisionRow; classified: ClassifiedEdit[]; teachable: ClassifiedEdit[] }> {
  // The append only needs the HEAD, so it reads one row rather than the whole
  // history — an append to a 500-revision chain cost 500 rows of inputs and
  // outputs to look at the last one.
  let chain = await loadChain(db, input.tenant_id, input.estimate_id, { last: 1 });
  let justSeeded = false;

  // SEED REVISION 0 FROM THE ESTIMATE ITSELF.
  //
  // Nothing else writes to this table, and neither engine route creates a
  // revision — so the first POST from the card was creating revision 0 out of
  // the desk's ALREADY-EDITED inputs, with `edited_fields: []`. The AI's
  // original never entered the chain, which means the AI-vs-desk delta, the
  // single most valuable correction signal the feature exists to capture, was
  // discarded on every estimate at exactly the moment it was made.
  if (chain.length === 0) {
    const { data: original, error: origErr } = await db
      .from("estimates")
      // Exactly the columns `estimates` HAS (0001): there is no graph_version
      // on that table, and naming one makes PostgREST reject the whole select —
      // which would have thrown on the first POST for every estimate and killed
      // the feature outright.
      .select("inputs, outputs, engine_version")
      .eq("id", input.estimate_id)
      .eq("tenant_id", input.tenant_id)
      .maybeSingle();
    if (origErr) throw new Error(`appendRevision could not read the estimate: ${origErr.message}`);

    if (original) {
      const seeded = await insertRevision(db, {
        tenant_id: input.tenant_id,
        estimate_id: input.estimate_id,
        parent_revision_id: null,
        revision_no: 0,
        inputs: (original.inputs as Record<string, unknown>) ?? {},
        outputs: (original.outputs as Record<string, unknown>) ?? {},
        edited_fields: [],
        edit_classes: Object.create(null) as Record<string, unknown>,
        engine_version: (original.engine_version as string | null) ?? null,
        // The estimate row does not record one; the desk's own revision does.
        graph_version: null,
        created_by: null,
        // Revision 0 is what the engine produced, not what a desk typed.
        source: "api",
        confirmed: false,
      });
      chain = [seeded];
      justSeeded = true;
    }
  }

  const parent = chain.length > 0 ? chain[chain.length - 1] : null;

  // The basis check does not apply to the revision we just seeded: the caller
  // could not have named a revision that did not exist when they loaded the
  // card. Anything they DID name must still match.
  // Tracked explicitly rather than inferred from the row: a real chain whose
  // only revision happens to have come from the API would otherwise look
  // identical to one seeded a microsecond ago, and would skip the check.
  const skipBasisCheck = justSeeded &&
    (input.based_on_revision_no === undefined || input.based_on_revision_no === null);

  if (parent !== null && !skipBasisCheck) {
    const basis = input.based_on_revision_no;
    if (typeof basis !== "number" || !Number.isInteger(basis)) {
      throw new RevisionConflictError(
        input.estimate_id,
        `this estimate is at revision ${parent.revision_no}; say which revision you edited ` +
        `(based_on_revision_no) so an edit made against an older card cannot silently ` +
        `overwrite a newer one`,
      );
    }
    if (basis !== parent.revision_no) throw new RevisionConflictError(input.estimate_id);
  } else if (
    input.based_on_revision_no !== undefined &&
    input.based_on_revision_no !== null &&
    input.based_on_revision_no !== 0
  ) {
    // An empty chain and a caller who thinks they edited revision 7 disagree
    // about which estimate this is. Ignoring that wrote revision 0 for a request
    // that believed it was appending to a history.
    throw new RevisionConflictError(
      input.estimate_id,
      `no revisions exist for this estimate, but the edit claims to be based on ` +
      `revision ${input.based_on_revision_no}`,
    );
  }

  // Revision 0 is the AI original and has nothing to diff against.
  const classified = parent
    ? diffInputs(parent.inputs ?? {}, input.inputs).map((e) => classifyEdit(e, input.classify ?? {}))
    : [];

  // Object.create(null): a field literally named `__proto__` hits
  // Object.prototype's setter on a normal object literal, so it was classified
  // into `edited_fields` and then vanished from `edit_classes` without a word.
  //
  // The value carries `confident` too. `edit_classes` is the column whose
  // comment IS the taxonomy, so it is what a downstream consumer reads — and it
  // recorded a low-confidence guess in exactly the same shape as an asserted
  // correction, which is the difference `teachableEdits` turns on.
  const edit_classes = Object.create(null) as Record<string, unknown>;
  for (const e of classified) {
    edit_classes[e.field] = { class: e.edit_class, confident: e.confident };
  }

  const revision = await insertRevision(db, {
    tenant_id: input.tenant_id,
    estimate_id: input.estimate_id,
    parent_revision_id: parent?.id ?? null,
    revision_no: parent ? parent.revision_no + 1 : 0,
    inputs: input.inputs,
    outputs: input.outputs,
    edited_fields: classified,
    edit_classes,
    engine_version: input.engine_version ?? null,
    graph_version: input.graph_version ?? null,
    created_by: input.created_by ?? null,
    source: input.source ?? "ui_card",
    confirmed: input.confirmed === true,
  });

  return {
    revision,
    classified,
    // `false` was hardcoded, so this was always `[]` — the route then recomputed
    // it from the request body and returned it in JSON only. The confirmation
    // now travels with the row it applies to, and the value returned is the
    // value stored.
    teachable: teachableEdits(classified, input.confirmed === true),
  };
}

/**
 * The one insert path, so revision 0 and every later revision agree on shape.
 *
 * THE CONFIRMATION TRIO IS DERIVED HERE, not passed in. It was assembled at the
 * call site, and the two call sites disagreed: the seed wrote `confirmed: false`
 * and simply omitted the other two, while the desk's append wrote a stamp but no
 * confirmer. That second gap was permanent — `0025`'s CHECK ties `confirmed` to
 * `confirmed_at` and says nothing about `confirmed_by`, so a confirmed revision
 * with no confirmer inserted cleanly, and nothing could fill it afterwards: the
 * immutability trigger's confirm branch requires `old.confirmed = false`, so no
 * UPDATE reaches the column, and `PATCH {action:"confirm"}` short-circuits on
 * `already_confirmed` without touching the row.
 *
 * A comment claiming one insert path while two callers built different column
 * sets is the shape this codebase keeps finding. So the three columns move to
 * where the claim is made, and the claim becomes true.
 *
 * The poster of a confirmed revision IS the confirmer — one act, one request —
 * so the confirmer is the same ROSTER id `created_by` carries, for the same FK
 * reason: these columns reference `users(id)`, and a raw auth id raises 23503.
 */
async function insertRevision(
  db: SupabaseClient,
  row: Record<string, unknown>,
): Promise<RevisionRow> {
  const confirmed = row.confirmed === true;
  const { data, error } = await db
    .from("estimate_revisions")
    .insert({
      ...row,
      confirmed,
      confirmed_at: confirmed ? new Date().toISOString() : null,
      confirmed_by: confirmed ? ((row.created_by as string | null) ?? null) : null,
    })
    .select("*").single();
  if (error) {
    // The unique (estimate_id, revision_no) lost a race — someone appended
    // between our read and our write. Same conflict, different detector.
    if (error.code === "23505") throw new RevisionConflictError(row.estimate_id as string);
    throw new Error(`appendRevision failed: ${error.message}`);
  }
  return data as RevisionRow;
}
