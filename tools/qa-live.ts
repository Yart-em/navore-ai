/**
 * tools/qa-live.ts — REAL-TASK QA against the live environment.
 * Not a test suite: it drives the same code the product runs, against the
 * live Supabase project and the live OpenRouter account, and prints a
 * verdict per task. Run: npx tsx tools/qa-live.ts
 *
 * Tasks (the desk's actual asks):
 *   1. schema readiness — are the migrations the code needs actually applied?
 *   2. route estimate (routing engine, beachhead lanes incl. river + canal-avoid)
 *   3. run_estimate capability (voyage economics, live AP/insurance reads)
 *   4. tonnage_search capability (find vessels in a region, live ledger)
 *   5. laytime calculation (engine, realistic SoF)
 *   6. model lanes (X15 slugs serve structured outputs, live)
 *   7. vessel_ownership capability (stored-record path; live refresh needs
 *      DATALASTIC_API_KEY which is Vercel-only — absence must degrade honestly)
 */

import { loadEnvFile } from "node:process";
try { loadEnvFile(".env.local"); } catch { /* keys may come from the shell env */ }

import { routeBetween } from "@/lib/engine/routing";
import { computeLaytime } from "@/lib/engine/laytime";
import { chatJson } from "@/lib/openrouter";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { CapabilityContext } from "@/lib/copilot/registry";

let pass = 0, fail = 0, skipped = 0;
const ok = (name: string, detail: string) => { pass++; console.log(`  ✔ ${name} — ${detail}`); };
const bad = (name: string, detail: string) => { fail++; console.log(`  ✖ ${name} — ${detail}`); };
const skip = (name: string, why: string) => { skipped++; console.log(`  ○ ${name} — SKIPPED: ${why}`); };

async function main() {
  // The deterministic engines and the model lanes need no database; the
  // capability tasks do. A missing service key is a SKIP, never a crash —
  // the harness reports what it could not check rather than dying silent.
  let db: SupabaseClient | null = null;
  let ctx: CapabilityContext | null = null;
  if (process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY) {
    const { supabaseAdmin } = await import("@/lib/supabase-admin");
    db = supabaseAdmin();
  }

  /* ── 1. schema readiness ─────────────────────────────────────────── */
  console.log("\n[1] schema readiness (migrations the new code writes to)");
  let tenantId: string | null = null;
  if (!db) {
    skip("schema readiness", "no SUPABASE_SERVICE_ROLE_KEY locally (Vercel env is encrypted) — run with the key or via the deployed workers");
  } else {
    for (const [table, cols] of [
      ["vessel_ownership", "imo,commercial_manager,confirmation_tier,pi_club"],
      ["port_calls", "imo,port,backfilled"],
      ["outreach_log", "id,wave"],
      ["risk_notes", "area_key,kind,published_at"],
      ["regulatory_bans", "imo"],
    ] as const) {
      const { error } = await db.from(table).select(cols).limit(1);
      if (error) bad(table, error.message);
      else ok(table, "present with the columns the code selects");
    }
    const { data: tenants } = await db.from("tenants").select("id").limit(1);
    tenantId = tenants?.[0]?.id as string | undefined ?? null;
    if (!tenantId) bad("tenant", "no tenant row — cannot drive capabilities");
    else ok("tenant", `id ${tenantId}`);
    ctx = { db, tenantId: tenantId!, deskId: null, now: new Date(), threadIsPrivate: false };
  }

  /* ── 2. route estimate (routing engine) ──────────────────────────── */
  console.log("\n[2] route estimate (routing engine, beachhead lanes)");
  try {
    const cndRtm = routeBetween("ROCND", "NLRTM");
    ok("Constanța → Rotterdam", `${cndRtm.distance_nm} nm via ${cndRtm.via.join(" + ")}`);
    if (!(cndRtm.distance_nm > 3000 && cndRtm.distance_nm < 6000)) bad("sanity", `Constanța→Rotterdam ${cndRtm.distance_nm} nm outside 3000–6000`);
  } catch (e) { bad("Constanța → Rotterdam", (e as Error).message); }
  try {
    const izmMer = routeBetween("UAIZM", "TRISK"); // Mersin is not a routing port — Iskenderun is the artifact's East-Med Turkish gateway
    ok("Izmail → Iskenderun (river segment)", `${izmMer.distance_nm} nm`);
  } catch (e) { bad("Izmail → Iskenderun", (e as Error).message); }
  try {
    const base = routeBetween("BRSSZ", "INMUN");
    const avoid = routeBetween("BRSSZ", "INMUN", { avoid_canals: ["suez"] });
    ok("Santos → Mundra default vs avoid-suez", `${base.distance_nm} vs ${avoid.distance_nm} nm`);
    if (avoid.distance_nm === base.distance_nm && base.via.some((v) => /suez/i.test(v))) {
      bad("canal avoidance", "avoid_canals:['suez'] returned the SAME distance on a Suez-transiting route — the reroute is dead");
    }
  } catch (e) { bad("Santos → Mundra", (e as Error).message); }
  try {
    routeBetween({ lat: 55.75, lon: 37.62 } as never, "NLRTM");
    bad("landlocked snap", "Moscow routed WITHOUT throwing — the unbounded-snap defect is back");
  } catch (e) {
    /snap|water|exceeds|too far|max/i.test((e as Error).message)
      ? ok("landlocked snap", `Moscow throws honestly: ${(e as Error).message.slice(0, 90)}`)
      : bad("landlocked snap", `Moscow threw the WRONG error: ${(e as Error).message.slice(0, 120)}`);
  }

  /* ── 3. run_estimate (voyage economics, live DB reads) ───────────── */
  console.log("\n[3] run_estimate capability (supramax, Constanța → Mersin, 30 000 mt)");
  if (!ctx) {
    skip("run_estimate", "no DB context");
  } else try {
    const { getCapability } = await import("@/lib/copilot/registry");
    const r = await getCapability("run_estimate")!.handler(
      { vessel_class: "supramax", load_port: "Constanta", disch_port: "Mersin", qty_mt: 30000 },
      ctx,
    );
    ok("run_estimate", r.summary.slice(0, 140));
    const est = (r.payload as { estimate?: { tce_usd_day?: number; distance_nm?: number } }).estimate;
    if (!est?.tce_usd_day) bad("estimate payload", "no TCE in the estimate — the card would render empty");
    else ok("estimate TCE", `$${Math.round(est.tce_usd_day).toLocaleString()}/day over ${est.distance_nm} nm`);
    if (r.gaps.length) console.log(`    gaps (named, honest): ${r.gaps.slice(0, 3).join(" | ").slice(0, 200)}`);
  } catch (e) { bad("run_estimate", (e as Error).message); }

  /* ── 4. tonnage_search (find vessels in a region, live ledger) ───── */
  console.log("\n[4] tonnage_search capability (area 'continent', destination_class UA)");
  if (!ctx) {
    skip("tonnage_search", "no DB context");
  } else try {
    const { getCapability } = await import("@/lib/copilot/registry");
    const r = await getCapability("tonnage_search")!.handler({ area: "continent", destination_class: "UA", limit: 10 }, ctx);
    ok("tonnage_search", r.summary.slice(0, 140));
    const vessels = ((r.payload as { vessels?: Record<string, unknown>[] }).vessels ?? []);
    const rings = vessels.map((v) => `${v.vessel ?? v.imo}:ring${v.ring}${v.risk_gate ? ` gate=${v.risk_gate}` : ""}${v.commercial_manager ? ` mgr=${v.commercial_manager}` : ""}`);
    if (rings.length) console.log(`    cascade: ${rings.slice(0, 5).join(" | ").slice(0, 220)}`);
    for (const g of r.gaps.slice(0, 3)) console.log(`    gap: ${g.slice(0, 160)}`);
  } catch (e) { bad("tonnage_search", (e as Error).message); }

  /* ── 5. laytime calculation ──────────────────────────────────────── */
  console.log("\n[5] laytime calculation (Gencon, SHINC, 10 000 mt @ 5 000 mt/day, weather WWD)");
  try {
    const res = computeLaytime({
      terms: {
        form: "gencon", basis: "shinc", rate_mt_day: 5000, turn_time_hours: 12,
        nor_tendered_at: "2026-07-20T08:00:00Z", wwd: true,
        demurrage_per_day: 13500, despatch_per_day: 6750,
      },
      cargo_qty_mt: 10000,
      events: [
        { at: "2026-07-20T08:00:00Z", type: "nor_tendered" },
        { at: "2026-07-20T14:00:00Z", type: "berthed" },
        { at: "2026-07-20T20:00:00Z", type: "commenced" },
        { at: "2026-07-21T10:00:00Z", type: "interruption_start", note: "rain stop" },
        { at: "2026-07-21T18:00:00Z", type: "interruption_end" },
        { at: "2026-07-23T14:00:00Z", type: "completed" },
      ],
    } as never);
    // allowed = 10 000 / 5 000 = 2 days = 48 h. used = NOR+12 h → completed
    // (66 h gross) minus 8 h weather (wwd) = 58 h → demurrage 10 h
    ok("laytime", `allowed ${res.allowed_hours} h, used ${res.used_hours} h, balance ${res.balance_hours} h, demurrage $${res.demurrage_usd ?? 0}, despatch $${res.despatch_usd ?? 0}`);
    if (res.allowed_hours !== 48) bad("laytime allowed", `allowed ${res.allowed_hours} ≠ 48 h for 10 000 mt @ 5 000/day`);
    if (Math.abs(res.used_hours - 58) > 0.01) bad("laytime weather deduction", `used ${res.used_hours} ≠ 58 h — the 8 h rain stop was not deducted under wwd`);
  } catch (e) { bad("laytime", (e as Error).message); }

  /* ── 6. model lanes (X15 slugs, live structured outputs) ─────────── */
  console.log("\n[6] model lanes (X15 slugs serve structured outputs, LIVE)");
  const tinySchema = { name: "ping", schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"], additionalProperties: false } };
  for (const [lane, model] of [
    ["planner", process.env.MODEL_PLANNER ?? "moonshotai/kimi-k3"],
    ["composer", process.env.MODEL_COPILOT ?? "z-ai/glm-5.2"],
    ["extractionBulk", process.env.MODEL_EXTRACTION_BULK ?? "deepseek/deepseek-v4-flash"],
  ] as const) {
    try {
      const r = await chatJson<{ ok: boolean }>({
        model, system: "Reply with the JSON {\"ok\": true} and nothing else.", user: "ping",
        jsonSchema: tinySchema, timeoutMs: 60_000,
        ...(lane === "extractionBulk" ? { provider: { order: (process.env.EXTRACTION_PROVIDER_ORDER ?? "fireworks,alibaba").split(","), allow_fallbacks: false } } : {}),
      });
      ok(`${lane} (${model})`, `structured output ok=${r.data.ok}, served by ${r.modelId}`);
    } catch (e) { bad(`${lane} (${model})`, (e as Error).message.slice(0, 160)); }
  }

  /* ── 7. vessel_ownership (stored path; refresh degrades honestly) ── */
  console.log("\n[7] vessel_ownership capability (refresh needs DATALASTIC_API_KEY)");
  if (!ctx) {
    skip("vessel_ownership", "no DB context");
  } else try {
    const { getCapability } = await import("@/lib/copilot/registry");
    const r = await getCapability("vessel_ownership")!.handler({ imo: 9558050 }, ctx);
    ok("vessel_ownership", r.summary.slice(0, 130));
    for (const g of r.gaps.slice(0, 2)) console.log(`    gap: ${g.slice(0, 150)}`);
  } catch (e) { bad("vessel_ownership", (e as Error).message); }

  console.log(`\n═══ QA verdict: ${pass} pass, ${fail} fail, ${skipped} skipped ═══`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error("QA harness itself failed:", e); process.exit(2); });
