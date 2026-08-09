import type { SupabaseClient } from "@supabase/supabase-js";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";
import { chatJson, MODELS } from "@/lib/openrouter";
import { z } from "zod";
import { spreadSample } from "@/lib/mining/cascade";
import { getRawObject } from "@/lib/r2";
import { extractText } from "@/lib/pipeline/extract";
import { pool, type PoolMetrics } from "@/lib/concurrency";

/**
 * X29 — counterparty resolution: what they ARE, and what that permits.
 * Every surviving counterparty is resolved against its OWN messages (the
 * desk's inbound from them = "their own outbound") into the role set, with
 * the capability flag alongside: can_supply_tonnage. A cargo broker who
 * names forty ships can supply none (X29.1) — the flag is the point.
 *
 * The three attribution fields (X29.2) are structural here: the sample is
 * only the counterparty's OWN messages (speaker), the verdict distinguishes
 * tonnage circulars from cargo orders (artifact_kind), and the judgment
 * reads the whole sampled history, never one line (role_evidence). Vessel
 * extraction is LLM-only (X29.4): nothing here pattern-matches a ship name.
 */

export const COUNTERPARTY_ROLES = [
  "shipowner", "operator", "owners_broker", "charterer",
  "cargo_broker", "trader", "agent", "snp_broker", "not_maritime",
] as const;
export type CounterpartyRole = (typeof COUNTERPARTY_ROLES)[number];

const Verdict = z.object({
  role: z.enum(COUNTERPARTY_ROLES),
  can_supply_tonnage: z.boolean(),
  evidence: z.string(),
  artifact_note: z.string(),
});

export interface ResolveStats {
  tenant_id: string;
  candidates: number;
  resolved: number;
  no_history: number;
  suppliers: number;
  roles: Record<string, number>;
  model_calls: number;
  errors: string[];
}

const SAMPLE = 16;

async function resolveOne(
  sample: string[],
  companyName: string,
  tenantId: string,
): Promise<z.infer<typeof Verdict>> {
  const raw = await chatJson<unknown>({
    model: MODELS.extractionBulk,
    system:
      "You resolve what a shipping counterparty IS, from a sample of THEIR OWN messages over their " +
      "whole history (never one line — the ratio across the sample decides). Roles: shipowner / " +
      "operator / owners_broker / charterer / cargo_broker / trader / agent / snp_broker / not_maritime. " +
      "Judge INTENT, not vocabulary: an owner hunting a stem writes cargo-shaped messages and is still " +
      "an owner (X29.3); a broker relaying a position list is not the tonnage source. " +
      "can_supply_tonnage is the point of the exercise (X29.1): TRUE only when the sample carries " +
      "TONNAGE CIRCULARS in their own voice — offers of ships with particulars (dwt/dwcc/blt/open " +
      "port/gear/holds). A ship named in a CARGO ORDER is a target, not inventory (X29.2); a cargo " +
      "broker who names forty ships can supply none. Never count vessel NAMES — count what they OFFER. " +
      "Quote the line that decided you in evidence; note the artifact mix in artifact_note.",
    user: `COMPANY: ${companyName}\n\nTHEIR MESSAGES (sample across the whole range):\n` +
      sample.map((t, i) => `--- ${i + 1} ---\n${t.slice(0, 700)}`).join("\n"),
    jsonSchema: {
      name: "counterparty_role",
      schema: {
        type: "object",
        properties: {
          role: { type: "string", enum: [...COUNTERPARTY_ROLES] },
          can_supply_tonnage: { type: "boolean" },
          evidence: { type: "string" },
          artifact_note: { type: "string" },
        },
        required: ["role", "can_supply_tonnage", "evidence", "artifact_note"],
      },
    },
    trace: { feature: "counterparty-resolve", tenantId },
  });
  return Verdict.parse(raw.data);
}

export interface ResolveStats {
  tenant_id: string;
  candidates: number;
  resolved: number;
  no_history: number;
  suppliers: number;
  roles: Record<string, number>;
  model_calls: number;
  /** X45.4: owner/operator verdicts that enumerated a fleet this run. */
  fleet_syncs?: number;
  /** R8: the lane's latency + observed concurrency (X38 — measurable, never a feeling). */
  latency?: PoolMetrics;
  errors: string[];
}

/** X38 R2: the lane's pool — a NAMED constant, surfaced in /ops via the
 *  heartbeat stats. 16-way per invocation: hours → minutes. */
export const RESOLVE_POOL = 16;

export async function runCounterpartyResolve(tenantId: string, limit = 25, dbOverride?: SupabaseClient): Promise<ResolveStats> {
  const db = dbOverride ?? supabaseAdmin();
  const stats: ResolveStats = {
    tenant_id: tenantId, candidates: 0, resolved: 0, no_history: 0,
    suppliers: 0, roles: {}, model_calls: 0, errors: [],
  };

  // unresolved companies: no role verdict yet (can_supply_tonnage null) — a
  // resolved company is never re-judged by the worker (a human edit stands)
  // X42.10: ROTATION, not a sticky first-25. The scan was unordered with no
  // progress marker — the same 25 companies re-read every round (30 rounds
  // of no_history while 16k rows waited). Unattempted first, then
  // oldest-attempt: every company is judged, and every verdict retries as
  // the corpus grows.
  const { data: companies, error: cErr } = await db
    .from("companies")
    .select("id, name, role, can_supply_tonnage")
    .eq("tenant_id", tenantId)
    .is("can_supply_tonnage", null)
    .order("resolve_attempted_at", { ascending: true, nullsFirst: true })
    .limit(limit);
  if (cErr) throw new Error(`company scan: ${cErr.message}`);

  // X38: one company = one item; the pool fans out 16-wide, and a single
  // company's failure settles WITHOUT stalling the rest (per-item semantics)
  const processCompany = async (co: Record<string, unknown>): Promise<void> => {
    stats.candidates++;
    // X42.10: the attempt stamp rides FIRST so every outcome (resolved,
    // no_history, even a throw) rotates the queue — an unstamped company
    // would sit nulls-first forever.
    await db.from("companies").update({ resolve_attempted_at: new Date().toISOString() }).eq("id", co.id as string);
    // the company's addresses — resolution reads only the counterparty's OWN
    // messages (X29.2 speaker: our outbound in their thread says nothing
    // about what they hold)
    const { data: contacts } = await db
      .from("contacts")
      .select("channel_ids")
      .eq("company_id", co.id)
      .limit(50);
    const addresses = new Set<string>();
    const clauses: string[] = [];
    for (const c of contacts ?? []) {
      const ids = (c.channel_ids ?? {}) as { email?: (string | { v: string })[]; wa?: (string | { v: string })[]; tg?: (string | { v: string })[] };
      for (const [kind, list] of Object.entries(ids)) {
        for (const e of list ?? []) {
          const raw = (typeof e === "string" ? e : e.v).trim();
          // Bounty #1: a garbage channel value must not become a filter —
          // cleaned values only (no PostgREST grammar chars, ≥3, an alnum) —
          // and verify NEW-1: `*` is a like-pattern alias for `%`, and `\`
          // is the ILIKE escape; both leave the gate.
          // Verify NEW-7: wa/tg phones compare as DIGITS with a trailing
          // wildcard (the vendor's sender carries the '+'), emails as
          // case-insensitive equality (ilike with no wildcards).
          if (kind === "email") {
            const clean = raw.toLowerCase().replace(/[*%_,()"\\]/g, "");
            if (clean.length >= 3 && /[a-z0-9]/.test(clean)) {
              addresses.add(clean);
              clauses.push(`sender.ilike.${clean}`);
            }
          } else {
            const digits = raw.replace(/[^\d]/g, "");
            if (digits.length >= 7) {
              addresses.add(digits);
              clauses.push(`sender.ilike.%${digits}`);
            }
          }
        }
      }
    }
    if (!addresses.size) { stats.no_history++; return; }

    // their messages: desk INBOUND from those senders (their outbound)
    const orFilter = clauses.join(",");
    const { data: msgs, error: mErr } = await db
      .from("messages")
      .select("received_at, raw_ref")
      .eq("tenant_id", tenantId)
      .eq("direction", "inbound")
      .eq("is_own_origin", false)
      .or(orFilter)
      .order("received_at", { ascending: false })
      .limit(200);
    if (mErr) { stats.errors.push(`: history read — `); return; }
    if (!(msgs ?? []).length) { stats.no_history++; return; }

    // spread sample over the WHOLE range (X27.2), text from the raw
    const texts: { at: string; text: string }[] = [];
    const sampleRows = spreadSample(
      (msgs ?? []).map((r) => ({ at: r.received_at as string, text: "", raw_ref: r.raw_ref as string | null })),
      SAMPLE,
    );
    for (const m of sampleRows) {
      if (!m.raw_ref) continue;
      try {
        texts.push({ at: m.at, text: extractText(await getRawObject(m.raw_ref)) });
      } catch { /* an unreadable raw is skipped, never fatal */ }
    }
    if (texts.length < 2) { stats.no_history++; return; }

    try {
      stats.model_calls++;
      const verdict = await resolveOne(texts.map((t) => t.text), co.name as string, tenantId);
      const { error: upErr } = await db
        .from("companies")
        .update({ role: verdict.role, can_supply_tonnage: verdict.can_supply_tonnage })
        .eq("id", co.id)
        .is("can_supply_tonnage", null); // a concurrent resolve (or human edit) wins
      if (upErr) { stats.errors.push(`: write — `); return; }

      // the evidence is quotable — relationship_notes.derivation (X29)
      const derivation = {
        role: verdict.role,
        can_supply_tonnage: verdict.can_supply_tonnage,
        evidence: verdict.evidence,
        artifact_note: verdict.artifact_note,
        sample_size: texts.length,
        model_id: MODELS.extractionBulk,
        decided_at: new Date().toISOString(),
      };
      const { data: existing } = await db
        .from("relationship_notes")
        .select("id")
        .eq("tenant_id", tenantId)
        .eq("counterparty_id", co.id)
        .maybeSingle();
      if (existing) {
        // verify #7: the note write's error is checked like every other —
        // the verdict's evidence is the quotable record, and losing it
        // silently is the failure X29 exists to prevent
        const { error: nErr } = await db.from("relationship_notes")
          .update({ derivation, recomputed_at: new Date().toISOString() })
          .eq("id", existing.id);
        if (nErr) stats.errors.push(`${co.name}: relationship_notes update — ${nErr.message}`);
      } else {
        const { error: nErr } = await db.from("relationship_notes")
          .insert({ tenant_id: tenantId, counterparty_id: co.id, derivation, recomputed_at: new Date().toISOString() });
        if (nErr) stats.errors.push(`${co.name}: relationship_notes insert — ${nErr.message}`);
      }

      stats.resolved++;
      stats.roles[verdict.role] = (stats.roles[verdict.role] ?? 0) + 1;
      if (verdict.can_supply_tonnage) stats.suppliers++;

      // X45.4 trigger 1: an owner/operator verdict IS the fleet-sync event —
      // enumerate her registry fleet from the local directory (free, local;
      // a stale/missing directory returns a note, never an error). Failures
      // are named and non-fatal: the verdict stands regardless.
      if (verdict.role === "shipowner" || verdict.role === "operator") {
        try {
          const { syncCompanyFleet } = await import("@/lib/discovery/fleet-sync");
          const fs = await syncCompanyFleet(db, tenantId, co.id as string);
          stats.fleet_syncs = (stats.fleet_syncs ?? 0) + (fs.fleet_size != null ? 1 : 0);
          if (fs.errors.length) stats.errors.push(`${co.name}: fleet-sync — ${fs.errors[0]}`);
        } catch (e) {
          stats.errors.push(`${co.name}: fleet-sync — ${(e as Error).message.slice(0, 160)}`);
        }
      }
    } catch (e) {
      stats.errors.push(`${co.name}: verdict — ${(e as Error).message}`);
    }
  };

  // X38 R2/R5: the lane fans out per company; per-item failures settle into
  // stats.errors, never stalling the lane (R4's per-item state is the
  // can_supply_tonnage guard itself)
  const pooled = await pool(companies ?? [], RESOLVE_POOL, (co) => processCompany(co as Record<string, unknown>));
  stats.latency = pooled.metrics;
  for (const r of pooled.results) {
    if (r.status === "rejected") stats.errors.push(`company: ${(r.reason as Error).message}`);
  }

  await appendAuditLog(db, "worker:counterparty-resolve", { tenant_id: tenantId, stats });
  return stats;
}

export async function runCounterpartyResolveAll(limit: number, dbOverride?: SupabaseClient): Promise<ResolveStats[]> {
  const db = dbOverride ?? supabaseAdmin();
  const { data, error } = await db.from("channel_accounts").select("tenant_id").limit(200);
  if (error) throw new Error(`tenant scan: ${error.message}`);
  const tenants = [...new Set((data ?? []).map((r) => r.tenant_id as string))];
  const out: ResolveStats[] = [];
  for (const t of tenants) {
    try {
      out.push(await runCounterpartyResolve(t, limit, db));
    } catch (e) {
      out.push({
        tenant_id: t, candidates: 0, resolved: 0, no_history: 0, suppliers: 0,
        roles: {}, model_calls: 0, errors: [(e as Error).message],
      });
    }
  }
  return out;
}
