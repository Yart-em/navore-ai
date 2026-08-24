import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { z } from "zod";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";
import { withHeartbeat } from "@/lib/ops/heartbeat";
import { pool } from "@/lib/concurrency";
import { resolveOperatorLadder } from "@/lib/discovery/operator-ladder";
import { laneForCandidate } from "@/lib/engine/matching/lanes";

/** X42.33(g): the error count that earns a run headline — below it the
 *  per-row reasons suffice; at it the ladder's failure mode is systemic. */
const LADDER_ERROR_HEADLINE_THRESHOLD = 5;
import { attachCompany, bookFirstLookup } from "@/lib/discovery/book-first";

export const runtime = "nodejs";
export const maxDuration = 300;

const Body = z.object({
  tenant_id: z.string().uuid(),
  hulls: z.array(z.object({
    imo: z.number().int().positive().nullable(),
    vessel_name: z.string().min(1),
    registry_hint: z.string().nullable().optional(),
  })).min(1).max(50),
  /** X42.20(e): the commissioning matching run — results flow BACK to its
   *  candidate rows (lane_status + the ladder's outcome per hull). */
  run_id: z.string().uuid().optional(),
});

/** X38: pooled, never serial — each hull is a search + verify round-trip. */
const LADDER_POOL = 8;

/**
 * POST /api/workers/operator-ladder — rung 0 = THE LEDGER (X55.8): a fresh
 * vessel_ownership row (X50.3's TTL) answers with zero vendor spend, then
 * X40.12 stages 0a/0b/0c: registry add-on on every hull the ledger has not
 * answered; a vessel-keyed web query where the registry is silent (re-ask
 * with a second prompt shape before dark); the SPV shape pierced to its
 * manager. Every resolution writes BACK to vessel_ownership with X39.2
 * provenance (source_tier web_resolution, as_of) — an operator resolved
 * today is free tomorrow. Aggregator domains are rejected in code.
 */
export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid input", issues: parsed.error.issues.slice(0, 8) }, { status: 400 });
  }
  const db = supabaseAdmin();

  try {
    let result: { outcomes: unknown[]; writebacks: number; book_first_links: number; model_calls: number; errors: string[] } | null = null;
    return await withHeartbeat("operator-ladder", async () => {
      const errors: string[] = [];
      let writebacks = 0;
      let modelCalls = 0;
      let bookFirstLinks = 0;
      let ledgerHits = 0;

      const outcome = await pool(parsed.data.hulls, LADDER_POOL, async (hull) => {
        const o = await resolveOperatorLadder(
          { imo: hull.imo, vesselName: hull.vessel_name, registryHint: hull.registry_hint ?? null, tenantId: parsed.data.tenant_id },
        );
        modelCalls += o.model_calls;
        // X55.8 rung 0: a LEDGER answer is already in the book — writing it
        // back would refresh fetched_at and make the TTL self-perpetuating
        // (the row would never go stale, the vendor never re-asked). The
        // outcome rides to the candidates below; the write-back is skipped.
        if (o.status === "ledger") {
          ledgerHits++;
          return { imo: hull.imo, vessel_name: hull.vessel_name, ...o };
        }
        // the write-back: an operator resolved today is free tomorrow (X39.2
        // provenance — tier + as_of, never a bare name). Three rules:
        //   - a WEB resolution never wears the registry's tier (0061 reserves
        //     registry_confirmed for the vendor add-on by construction)
        //   - an un-pierced SPV shell is never written as the manager (the
        //     manager field is where the humans are — a shell there poisons
        //     every downstream stage)
        //   - the FK needs the vessel stub first (an unseen hull's paid
        //     resolution must not die on the constraint)
        if (o.operator && hull.imo != null) {
          const isShell = o.spv != null && o.status !== "spv_pierced";
          if (isShell) {
            errors.push(`${hull.vessel_name}: SPV shell (${o.operator.name}) NOT written as manager — pierce unresolved`);
          } else {
            const { data: exists } = await db.from("vessels").select("imo").eq("imo", hull.imo).maybeSingle();
            if (!exists) {
              await db.from("vessels").upsert({ imo: hull.imo, name: hull.vessel_name }, { onConflict: "imo", ignoreDuplicates: true });
            }
            // X42.15(c): role-partitioned write-back. A REGISTRY answer fills
            // the commercial_manager slot (plus the vendor's other slots);
            // a WEB answer fills ONLY web_listed_operator — never the
            // registry's slot (HIGHLAND-A: both parties are real, one job each).
            const isRegistry = o.status === "registry";
            const { error } = await db.from("vessel_ownership").upsert({
              imo: hull.imo,
              ...(isRegistry
                ? {
                    commercial_manager: o.operator.name,
                    ...(o.operator.company_imo != null ? { commercial_manager_imo: o.operator.company_imo } : {}),
                    ...(o.slots?.registered_owner ? { registered_owner: o.slots.registered_owner } : {}),
                    ...(o.slots?.registered_owner_imo != null ? { registered_owner_imo: o.slots.registered_owner_imo } : {}),
                    ...(o.slots?.registered_owner_country ? { registered_owner_country: o.slots.registered_owner_country } : {}),
                    ...(o.slots?.ism_manager ? { ism_manager: o.slots.ism_manager } : {}),
                    ...(o.slots?.ism_manager_imo != null ? { ism_manager_imo: o.slots.ism_manager_imo } : {}),
                    ...(o.slots?.ism_manager_country ? { ism_manager_country: o.slots.ism_manager_country } : {}),
                  }
                : {
                    web_listed_operator: o.operator.name,
                    ...(o.operator.company_imo != null ? { web_listed_operator_imo: o.operator.company_imo } : {}),
                    ...(o.operator.domain ? { web_listed_operator_domain: o.operator.domain } : {}),
                  }),
              source: isRegistry ? "datalastic_ownership_addon" : "operator_ladder",
              source_tier: isRegistry ? "registry" : "web_resolution",
              // the registry's tier belongs to the vendor add-on; a web
              // resolution wears its own name and never the registry's
              confirmation_tier: isRegistry ? "registry_confirmed" : "web_resolved",
              as_of: new Date().toISOString(),
              fetched_at: new Date().toISOString(),
            }, { onConflict: "imo" });
            if (error) errors.push(`writeback ${hull.imo}: ${error.message}`);
            else writebacks++;

            // X42.15(a): the 0b-lite domain is PERSISTED where the
            // enrich-contacts gate reads it — the company row, fill-in only
            if (o.operator.domain) {
              try {
                await attachCompany(db, parsed.data.tenant_id, {
                  name: o.operator.name,
                  company_imo: o.operator.company_imo,
                  domain: o.operator.domain,
                  domain_source: "ladder_0b_lite",
                });
              } catch (e) {
                errors.push(`domain persist ${hull.vessel_name}: ${(e as Error).message}`);
              }
            }

            // X42.15(d): book-first reconciliation — BEFORE any discovery
            // spend, match the resolved company across the three surfaces
            // (hard IMO / alias+prefix name / channels+campaign recipients).
            // A channel-bearing hit OR a campaign_send stub means the
            // contact EXISTS: link, stamp enriched_at, enrichment not-needed.
            try {
              const hit = await bookFirstLookup(db, parsed.data.tenant_id, { name: o.operator.name, company_imo: o.operator.company_imo });
              if (hit && (hit.channelContacts > 0 || hit.stubContactIds.length > 0)) {
                let companyId = hit.companyId;
                if (hit.stubContactIds.length > 0) {
                  // the stub gets its company — real company-linked contacts,
                  // never another bare stub (the upstream prevention)
                  const attached = await attachCompany(db, parsed.data.tenant_id, {
                    name: o.operator.name,
                    company_imo: o.operator.company_imo,
                    domain: o.operator.domain,
                    domain_source: "ladder_0b_lite",
                  });
                  companyId = attached.companyId;
                  for (const cid of hit.stubContactIds) {
                    await db.from("contacts").update({ company_id: companyId }).eq("id", cid).is("company_id", null);
                  }
                }
                await db.from("companies").update({ enriched_at: new Date().toISOString() }).eq("id", companyId);
                await appendAuditLog(db, "operator_ladder.book_first", {
                  tenant_id: parsed.data.tenant_id,
                  imo: hull.imo,
                  company_id: companyId,
                  matched_by: hit.matchedBy,
                  channel_contacts: hit.channelContacts,
                  stubs_linked: hit.stubContactIds.length,
                  note: "existing contact linked — enrichment not needed (X42.15d)",
                });
                bookFirstLinks++;
              }
            } catch (e) {
              errors.push(`book-first ${hull.vessel_name}: ${(e as Error).message}`);
            }
          }
        }
        return { imo: hull.imo, vessel_name: hull.vessel_name, ...o };
      });
      const outcomes = outcome.results.map((r, i) =>
        r.status === "fulfilled" ? r.value : { imo: parsed.data.hulls[i].imo, vessel_name: parsed.data.hulls[i].vessel_name, status: "error", error: String(r.reason).slice(0, 200) });

      // X42.20(e): the run's candidate rows learn what the ladder found —
      // lane_status re-read per hull at the X42.33(e) SENDABLE standard
      // (laneForCandidate, never a bare edge count), and the ladder's outcome
      // carries its REASON (X42.33g: "error" alone discarded why — 25/140
      // failed silently on the Mundra run)
      let candidatesUpdated = 0;
      if (parsed.data.run_id) {
        for (const o of outcomes as { imo: number | null; vessel_name: string; status?: string; error?: string }[]) {
          try {
            const lane = await laneForCandidate(db, parsed.data.tenant_id, { imo: o.imo ?? null, name: o.vessel_name });
            const laneStatus = lane.status !== "enrichment-queued"
              ? lane.status
              : o.status === "error" || o.status === "unresolved" ? "enrichment-queued" : "resolved-pending-contact";
            const matchCol = o.imo != null ? "imo" : "name";
            const matchVal = o.imo != null ? o.imo : o.vessel_name;
            const { data: rows } = await db.from("matching_candidates")
              .select("id, enrichment")
              .eq("run_id", parsed.data.run_id)
              .eq(matchCol, matchVal)
              .limit(3);
            for (const row of rows ?? []) {
              const merged = {
                ...((row.enrichment ?? {}) as Record<string, unknown>),
                lane_status: laneStatus,
                ...(lane.contact_ids.length
                  ? { lanes: { contact_ids: lane.contact_ids, company_ids: lane.company_ids, pivot: lane.pivot ?? null, note: `${lane.note ?? "resolved"} (X42.20e writeback)` } }
                  : {}),
                // X42.33(g): {status, reason} — the reason survives the write
                ladder_outcome: { status: o.status ?? "unknown", reason: o.error ?? null },
              };
              const { error: upErr } = await db.from("matching_candidates").update({ enrichment: merged }).eq("id", row.id);
              if (upErr) errors.push(`candidate writeback ${row.id}: ${upErr.message}`);
              else candidatesUpdated++;
            }
          } catch (e) {
            errors.push(`candidate writeback ${o.vessel_name}: ${(e as Error).message}`);
          }
        }
      }

      // X42.33(g): the errors get a HEADLINE past the named threshold, with
      // the top reason aggregated — a failing ladder says what killed it
      const errored = (outcomes as { status?: string; error?: string }[]).filter((o) => o.status === "error");
      let ladderHeadline: string | null = null;
      if (errored.length >= LADDER_ERROR_HEADLINE_THRESHOLD) {
        const byReason = new Map<string, number>();
        for (const o of errored) {
          const key = (o.error ?? "unknown").slice(0, 80);
          byReason.set(key, (byReason.get(key) ?? 0) + 1);
        }
        const [topReason, topCount] = [...byReason.entries()].sort((a, b) => b[1] - a[1])[0];
        ladderHeadline = `ladder errors ${errored.length}/${outcomes.length} — top reason ×${topCount}: ${topReason} (X42.33g)`;
        errors.push(ladderHeadline);
      }

      const out = { outcomes, writebacks, ledger_hits: ledgerHits, book_first_links: bookFirstLinks, model_calls: modelCalls, errors, ...(ladderHeadline ? { headline: ladderHeadline } : {}), ...(parsed.data.run_id ? { run_id: parsed.data.run_id, candidates_updated: candidatesUpdated } : {}) };
      result = out;
      await appendAuditLog(db, "worker:operator-ladder", {
        tenant_id: parsed.data.tenant_id,
        hulls: parsed.data.hulls.length,
        resolved: outcomes.filter((o) => (o as { status?: string }).status !== "unresolved" && (o as { status?: string }).status !== "error").length,
        writebacks, ledger_hits: ledgerHits, model_calls: modelCalls,
        ...(parsed.data.run_id ? { run_id: parsed.data.run_id, candidates_updated: candidatesUpdated } : {}),
      });
      return NextResponse.json(out);
    }, () => ({
      claimed: parsed.data.hulls.length,
      processed: result?.writebacks ?? 0,
      errors: result?.errors ?? [],
    }));
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
