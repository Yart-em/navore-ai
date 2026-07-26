/**
 * The estimate revision chain — persistence for the Estimate Card's edits.
 *
 * `ui` renders the card and the diff ribbon; this owns the chain underneath it.
 * The engine is `kimi`'s and is read-only here: a revision records what the desk
 * changed and what the engine then produced, it never recomputes.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { classifyEdit, diffInputs, teachableEdits, type ClassifiedEdit, type ClassifyOptions } from "./classify";

export const REVISIONS_VERSION = "estimate-revisions-v1.0";

export interface RevisionRow {
  id: string;
  estimate_id: string;
  parent_revision_id: string | null;
  revision_no: number;
  inputs: Record<string, unknown>;
  outputs: Record<string, unknown>;
  edited_fields: ClassifiedEdit[];
  edit_classes: Record<string, string>;
  engine_version: string | null;
  graph_version: string | null;
  source: string;
  created_at: string;
}

export class RevisionConflictError extends Error {
  constructor(estimateId: string) {
    super(`estimate ${estimateId} gained a revision since this one was based — reload and re-apply`);
    this.name = "RevisionConflictError";
  }
}

/** The chain for one estimate, oldest first. Tenant-filtered. */
export async function loadChain(
  db: SupabaseClient,
  tenantId: string,
  estimateId: string,
): Promise<RevisionRow[]> {
  const { data, error } = await db
    .from("estimate_revisions")
    .select("*")
    .eq("tenant_id", tenantId)
    .eq("estimate_id", estimateId)
    .order("revision_no", { ascending: true });
  if (error) throw new Error(`loadChain failed: ${error.message}`);
  return (data ?? []) as RevisionRow[];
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
  /** The revision this edit was made against — the optimistic-concurrency key. */
  based_on_revision_no?: number | null;
  classify?: ClassifyOptions;
}

/**
 * Append a revision.
 *
 * The parent is whatever the chain currently ends with, and `based_on_revision_no`
 * must match it. Two desks editing the same card would otherwise each append off
 * the same parent and the "chain" would fork — after which the diff ribbon shows
 * one branch and the other desk's edit is invisible without ever having failed.
 */
export async function appendRevision(
  db: SupabaseClient,
  input: AppendInput,
): Promise<{ revision: RevisionRow; classified: ClassifiedEdit[]; teachable: ClassifiedEdit[] }> {
  const chain = await loadChain(db, input.tenant_id, input.estimate_id);
  const parent = chain.length > 0 ? chain[chain.length - 1] : null;

  if (
    input.based_on_revision_no !== undefined &&
    input.based_on_revision_no !== null &&
    parent !== null &&
    input.based_on_revision_no !== parent.revision_no
  ) {
    throw new RevisionConflictError(input.estimate_id);
  }

  // Revision 0 is the AI original and has nothing to diff against.
  const classified = parent
    ? diffInputs(parent.inputs ?? {}, input.inputs).map((e) => classifyEdit(e, input.classify ?? {}))
    : [];

  const edit_classes: Record<string, string> = {};
  for (const e of classified) edit_classes[e.field] = e.edit_class;

  const { data, error } = await db
    .from("estimate_revisions")
    .insert({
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
    })
    .select("*")
    .single();

  if (error) {
    // The unique (estimate_id, revision_no) lost a race — someone appended
    // between our read and our write. Same conflict, different detector.
    if (error.code === "23505") throw new RevisionConflictError(input.estimate_id);
    throw new Error(`appendRevision failed: ${error.message}`);
  }

  return {
    revision: data as RevisionRow,
    classified,
    // Nothing is teachable until the desk confirms; the API exposes the
    // confirmation separately so an unreviewed guess never reaches calibration.
    teachable: teachableEdits(classified, false),
  };
}
