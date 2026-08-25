import { z } from "zod";
import { matchPortCode } from "@/lib/engine/matching/candidates";
import { estimate } from "@/lib/engine/voyage-v2";
import { EstimateInputSchema } from "@/lib/engine/voyage-v2/schema";
import { FxError } from "@/lib/engine/voyage-v2/fx";
import { fetchInsurancePrelude } from "@/lib/engine/voyage-v2/ap-table";
import { ecsa, suez } from "@/lib/engine/voyage-v2/fixtures";
import { CLASS_PRESET } from "@/lib/engine/matching/cargo-funnel";
import { routeBetween } from "@/lib/engine/routing";
import { buildEstimatePdf } from "@/lib/pdf/estimate-pdf";
import { getRawObject } from "@/lib/r2";
import { extractText, extractThreadNow } from "@/lib/pipeline/extract";
import { attachCompany, bookFirstLookup } from "@/lib/discovery/book-first";
import { ensureReachRadius, portCoordsAny } from "@/lib/ais/reachability";
import { ensureReachBasins } from "@/lib/ais/isochrone";
import { deriveStemTolerance, parseOptionDirection } from "@/lib/engine/matching/stem";
import { inferLaycanFromTerms } from "@/lib/engine/matching/laycan-inference";
import { resolvePlace } from "@/lib/engine/matching/resolve-place";
import { vendorFetch } from "@/lib/ais/vendor-pool";
import { areaMatch, loadCountryPorts, geoTargetOf } from "@/lib/engine/matching/geo-match";
import { loadGazetteer } from "@/lib/engine/matching/gazetteer";
import { matchRange, rangeMembership } from "@/lib/engine/matching/ranges";
import { REVIEW_BUFFER_MINUTES, checkReintroduction, isOwnIdentity, waShadowSuggested } from "@/lib/mcp/rules";
import { evaluateGuardrails } from "@/lib/outreach/guardrails";
import { groupFamilyOf } from "@/lib/companies/groups";
import { waOutboundEnabled } from "@/lib/outreach/send";
import { loopDefaultEnabled } from "@/lib/copilot/loop/entry";
import { canonicalChannelEntry, unionChannelEntries } from "@/lib/contacts/channels";
import { declaredOpenValidity } from "@/lib/vessels/declared-opens";
import { appendAuditLog } from "@/lib/audit";
import type { supabaseAdmin } from "@/lib/supabase-admin";

/**
 * X42.17 — the Navore MCP dispatch, shared by BOTH transports: the JSON
 * POST route (app/api/mcp/route.ts, thin wrapper) and the remote MCP
 * endpoint (app/api/mcp/http/route.ts, Claude Desktop's connector UI).
 * ONE dispatch — zod per action, service-role reads with EXPLICIT tenant
 * scoping, every action on the audit ledger.
 */

/** lane name → worker path. The allowlist is the tool surface. */
const LANE_PATHS: Record<string, string> = {
  "connect-cascade": "/api/workers/connect-cascade",
  "mine-mailbox": "/api/workers/mine-mailbox",
  "extract": "/api/workers/extract",
  "graph-update": "/api/workers/graph-update",
  "counterparty-resolve": "/api/workers/counterparty-resolve",
  "vessel-find": "/api/workers/vessel-find",
  "operator-ladder": "/api/workers/operator-ladder",
  "enrich-contacts": "/api/workers/enrich-contacts",
  "tonnage-lane": "/api/workers/tonnage-lane",
  "sanctions": "/api/workers/sanctions",
  "ais": "/api/workers/ais",
  "backfill": "/api/workers/backfill",
  "email-sync": "/api/workers/email-sync",
  "email-repair": "/api/workers/email-repair",
  "extract-thread": "/api/workers/extract-thread",
  // X51.5(b): the loop is a lane like any other — one hop, self-chaining
  "loop-run": "/api/workers/loop-run",
  "loop-wake": "/api/workers/loop-wake",
};

/** Pacing (X42.17a): sequential tonnage-lane runs, a single drain loop. */
const PACE_TONNAGE_LANE_MS = 10 * 60_000;
const PACE_EXTRACT_DRAIN_MS = 5 * 60_000;
const DISPATCH_CONFIRM_MS = 5_000;

export type Ctx = { db: ReturnType<typeof supabaseAdmin>; origin: string; secret: string };

async function fireWorker(ctx: Ctx, path: string, body: Record<string, unknown>): Promise<{ dispatched: boolean; detail: string; response?: unknown }> {
  try {
    const res = await fetch(`${ctx.origin}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-ingest-secret": ctx.secret },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(DISPATCH_CONFIRM_MS),
    });
    const json = (await res.json().catch(() => null)) as unknown;
    return { dispatched: true, detail: `http ${res.status}`, response: json };
  } catch (e) {
    const timeout = /abort|timeout/i.test((e as Error).name + " " + (e as Error).message);
    if (timeout) return { dispatched: true, detail: "dispatch confirmed by timeout — the worker runs untethered" };
    return { dispatched: false, detail: (e as Error).message.slice(0, 200) };
  }
}

export async function runMcpAction(ctx: Ctx, action: string, tenantId: string | null, p: Record<string, unknown>): Promise<{ body: unknown; status: number }> {
  const { db } = ctx;
  const needTenant = () => {
    if (!tenantId) throw new Error(`${action}: tenant_id required`);
    return tenantId;
  };

  switch (action) {
    /* ── (a) LANES ── */
    case "lane_trigger": {
      const lane = String(p.lane ?? "");
      const path = LANE_PATHS[lane];
      if (!path) return { body: { error: `unknown lane ${lane}`, lanes: Object.keys(LANE_PATHS) }, status: 400 };
      // pacing rules embedded
      if (lane === "tonnage-lane" || lane === "extract") {
        const since = new Date(Date.now() - (lane === "tonnage-lane" ? PACE_TONNAGE_LANE_MS : PACE_EXTRACT_DRAIN_MS)).toISOString();
        const { data: recent } = await db.from("worker_runs").select("started_at").eq("worker", lane).gte("started_at", since).limit(1);
        if ((recent ?? []).length > 0) {
          return { body: { refused: true, reason: `${lane} ran within the pacing window — the ceiling is the provider, not the invocation count (X42.14). Wait it out.`, since }, status: 200 };
        }
      }
      // X55.4: a direct desk trigger for the tonnage lane maps to a LOOP run —
      // the one resolve path (X47.E0). The chain relay is retired, so firing
      // the worker bare would run phase "start" and stall with nobody driving
      // the follow-on phases. One trigger = one run stands: a live loop over
      // the order refuses here, and the lane's own 10-minute intent claim at
      // phase start is the durable backstop.
      if (lane === "tonnage-lane") {
        const t = needTenant();
        const laneBody = (p.body as Record<string, unknown>) ?? {};
        const orderId = typeof laneBody.cargo_order_id === "string" ? laneBody.cargo_order_id : null;
        if (!orderId) {
          return { body: { error: "lane_trigger tonnage-lane needs body.cargo_order_id — the lane is keyed on a registered order" }, status: 400 };
        }
        const { data: live } = await db.from("resolution_loops").select("id").eq("tenant_id", t).eq("cargo_order_id", orderId).in("status", ["running", "parked"]).limit(1);
        if ((live ?? []).length > 0) {
          return { body: { refused: true, reason: `a resolution loop already owns this order (${String(live![0].id).slice(0, 8)} — running or parked) — one trigger = one run (X42.33f); loop_status reads it`, loop_id: live![0].id }, status: 200 };
        }
        try {
          const { startResolutionLoop } = await import("@/lib/copilot/loop/run");
          const started = await startResolutionLoop({
            db, tenant_id: t, cargo_order_id: orderId,
            ...(typeof laneBody.goal === "string" ? { goal: laneBody.goal } : {}),
          });
          return {
            body: { lane, dispatched: started.dispatched, detail: started.detail, loop_id: started.loop_id, thread_id: started.thread_id, pattern: started.pattern, note: "X55.4: the trigger maps to a resolution loop — the loop drives the lane's phases as instrument executions (the chain relay is retired)" },
            status: 200,
          };
        } catch (e) {
          return { body: { lane, dispatched: false, detail: (e as Error).message.slice(0, 200) }, status: 502 };
        }
      }
      const fired = await fireWorker(ctx, path, (p.body as Record<string, unknown>) ?? {});
      return { body: { lane, ...fired }, status: fired.dispatched ? 200 : 502 };
    }
    /* ── X51.5(b): the resolution loop as a dispatchable thing ── */
    case "resolve_loop": {
      const t = needTenant();
      const { startResolutionLoop } = await import("@/lib/copilot/loop/run");
      const started = await startResolutionLoop({
        db,
        tenant_id: t,
        cargo_order_id: p.order_id ? String(p.order_id) : null,
        thread_id: p.thread_id ? String(p.thread_id) : null,
        goal: p.goal ? String(p.goal) : null,
        ...(p.seat === "shipowner" || p.seat === "charterer" ? { seat: p.seat as "shipowner" | "charterer" } : {}),
        ...(p.budget_vendor_calls != null || p.budget_tokens != null
          ? {
              budgets: {
                ...(p.budget_vendor_calls != null ? { vendor_calls: Number(p.budget_vendor_calls) } : {}),
                ...(p.budget_tokens != null ? { tokens: Number(p.budget_tokens) } : {}),
              },
            }
          : {}),
      });
      return {
        body: {
          ...started,
          note:
            "the loop plans, commissions, sees every outcome with the full context and decides again — watch it with " +
            "loop_status (one broker line per step). Slow work parks and wakes on its own; a budget ceiling parks for " +
            "your approval rather than failing the run.",
        },
        status: started.dispatched ? 200 : 202,
      };
    }
    case "loop_status": {
      const t = needTenant();
      const loopId = p.loop_id ? String(p.loop_id) : null;
      if (loopId) {
        const { data: loop, error } = await db.from("resolution_loops").select("*").eq("id", loopId).eq("tenant_id", t).maybeSingle();
        if (error) throw new Error(`loop_status: ${error.message}`);
        if (!loop) return { body: { error: `no loop ${loopId} for this desk` }, status: 404 };
        const { loopFeed } = await import("@/lib/copilot/loop/narration");
        const feed = await loopFeed(db, loopId);
        return { body: { loop, feed, note: "the feed IS the run — one line per step, re-runs and errors included (X51.4)" }, status: 200 };
      }
      let q = db.from("resolution_loops")
        .select("id, cargo_order_id, seat, goal, pattern, status, step_n, spent, wake_at, wake_event, parked_reason, exit, exit_note, created_at, updated_at")
        .eq("tenant_id", t).order("created_at", { ascending: false })
        .limit(Math.min(Number(p.limit) || 20, 100));
      if (p.status) q = q.eq("status", String(p.status));
      if (p.order_id) q = q.eq("cargo_order_id", String(p.order_id));
      const { data, error } = await q;
      if (error) throw new Error(`loop_status: ${error.message}`);
      return { body: { loops: data ?? [] }, status: 200 };
    }
    case "loop_wake": {
      needTenant();
      const fired = await fireWorker(ctx, "/api/workers/loop-wake", {
        ...(p.event ? { event: String(p.event) } : {}),
        ...(p.ref ? { ref: String(p.ref) } : {}),
      });
      return { body: { ...fired, note: "wakes every parked loop waiting on this event (or every due timer when no event is named)" }, status: fired.dispatched ? 200 : 502 };
    }
    case "lane_status": {
      let q = db.from("worker_runs").select("worker, started_at, finished_at, ok, rows_claimed, rows_processed, errors").order("started_at", { ascending: false }).limit(30);
      if (p.worker) q = q.eq("worker", String(p.worker));
      const { data, error } = await q;
      if (error) throw new Error(`worker_runs: ${error.message}`);
      return { body: { runs: data ?? [] }, status: 200 };
    }

    /* ── (b) READS ── */
    case "orders": {
      const t = needTenant();
      let q = db.from("cargo_orders").select("id, stem_qty, tolerance, sf, laycan_from, laycan_to, load_port, disch_port, terms, status").eq("tenant_id", t).order("laycan_from", { ascending: false, nullsFirst: false }).limit(Math.min(Number(p.limit) || 50, 200));
      if (p.status) q = q.eq("status", String(p.status));
      const { data, error } = await q;
      if (error) throw new Error(`orders: ${error.message}`);
      return { body: { orders: data ?? [] }, status: 200 };
    }
    case "matching_runs": {
      const t = needTenant();
      // X42.21(f): the SUMMARY is the default — band, stage counts,
      // headlines, top-5 candidates per run. 706 KB of stage tree for
      // limit=3 was unreadable in a chat client; the full tree is one flag
      // away (full: true), never gone.
      const full = p.full === true;
      const { data: runs, error } = await db.from("matching_runs").select("*").eq("tenant_id", t).order("created_at", { ascending: false }).limit(Math.min(Number(p.limit) || 10, 50));
      if (error) throw new Error(`matching_runs: ${error.message}`);
      const runIds = (runs ?? []).map((r) => r.id);
      let candidates: unknown[] = [];
      if (runIds.length) {
        const { data: cands, error: cErr } = await db.from("matching_candidates").select("*").eq("tenant_id", t).in("run_id", runIds).limit(300);
        if (cErr) throw new Error(`matching_candidates: ${cErr.message}`);
        candidates = cands ?? [];
      }
      if (full) return { body: { runs: runs ?? [], candidates }, status: 200 };
      const candsByRun = new Map<string, Record<string, unknown>[]>();
      for (const c of candidates as Record<string, unknown>[]) {
        const k = c.run_id as string;
        (candsByRun.get(k) ?? candsByRun.set(k, []).get(k)!).push(c);
      }
      const summaries = (runs ?? []).map((r) => {
        const stages = ((r as Record<string, unknown>).stages ?? {}) as Record<string, unknown>;
        const countOf = (k: string) => {
          const s = stages[k] as { in?: number; out?: number } | undefined;
          return s && typeof s === "object" ? { in: s.in ?? null, out: s.out ?? null } : null;
        };
        const top = (candsByRun.get(r.id as string) ?? [])
          .sort((a, b) => (Number(b.score) || 0) - (Number(a.score) || 0))
          .slice(0, 5)
          .map((c) => {
            const en = (c.enrichment ?? {}) as Record<string, unknown>;
            return {
              id: c.id, imo: c.imo, name: c.name, score: c.score, eta_date: c.eta_date,
              lane_status: en.lane_status ?? null,
              be_freight_usd_mt: en.be_freight_usd_mt ?? null,
            };
          });
        return {
          id: r.id, created_at: r.created_at, cargo_order_id: r.cargo_order_id,
          graph_version: r.graph_version,
          band: stages.band ?? null,
          stage_counts: { spec: countOf("spec"), laycan: countOf("laycan"), intake: countOf("intake") },
          headlines: (stages.headlines as string[] | undefined) ?? [],
          unresolved_count: Array.isArray(stages.unresolved) ? (stages.unresolved as unknown[]).length : null,
          candidate_count: (candsByRun.get(r.id as string) ?? []).length,
          top_candidates: top,
        };
      });
      return { body: { runs: summaries, shape: "summary (X42.21f) — full stage tree behind full: true" }, status: 200 };
    }
    case "declared_opens": {
      const t = needTenant();
      const { data, error } = await db.from("declared_opens").select("*").eq("tenant_id", t).limit(Math.min(Number(p.limit) || 100, 300));
      if (error) throw new Error(`declared_opens: ${error.message}`);
      const rows = data ?? [];
      // X55.7: the X42.3/4 validity window is the DEFAULT on every reader of
      // this table — declared end + 3d, else heard_at + 10d decay, the ONE
      // shared rule (lib/vessels/declared-opens; match_opens' rules ported
      // per X55.6.1). Every row carries its per-row verdict; the window
      // filters by default; include_expired returns the expired history with
      // valid_now=false — named, never silently absent. valid_only stays
      // accepted: it is the default now.
      const now = Date.now();
      const verdicted = rows.map((r) => {
        const v = declaredOpenValidity(r as Record<string, unknown>, now);
        return { ...r, valid_now: v.valid, valid_basis: v.basis };
      });
      const valid = verdicted.filter((r) => r.valid_now);
      const filtered = verdicted.length - valid.length;
      if (p.include_expired) return { body: { opens: verdicted, filtered }, status: 200 };
      return { body: { opens: valid, filtered }, status: 200 };
    }
    case "vessel_graph": {
      const t = needTenant();
      let q = db.from("vessel_contacts").select("*").eq("tenant_id", t).gt("sign", 0).order("last_seen_at", { ascending: false }).limit(Math.min(Number(p.limit) || 100, 300));
      if (p.imo) q = q.eq("imo", Number(p.imo));
      if (p.name) q = q.ilike("vessel_name", String(p.name));
      const { data, error } = await q;
      if (error) throw new Error(`vessel_contacts: ${error.message}`);
      // X46.7: the read states the graph's null rate until the NOT NULL lands —
      // a link list without it silently excludes the imo-less majority
      const { vesselGraphNullNote } = await import("@/lib/engine/matching/lanes");
      const graph_note = await vesselGraphNullNote(db, t);
      return { body: { links: data ?? [], graph_note }, status: 200 };
    }
    case "contact_lookup": {
      const t = needTenant();
      const channel = String(p.channel ?? "").trim();
      if (!channel) return { body: { error: "channel required" }, status: 400 };
      const digits = channel.replace(/[^\d]/g, "");
      const lower = channel.toLowerCase();
      const { data: contacts, error } = await db.from("contacts").select("id, name, title, company_id, channel_ids, reply_status, confirmation_tier, source").eq("tenant_id", t).limit(3000);
      if (error) throw new Error(`contacts: ${error.message}`);
      const hits = (contacts ?? []).filter((c) => {
        const ids = (c.channel_ids ?? {}) as { email?: (string | { v: string })[]; wa?: (string | { v: string })[]; tg?: (string | { v: string })[] };
        for (const list of [ids.email ?? [], ids.wa ?? [], ids.tg ?? []]) {
          for (const e of list) {
            const v = String(typeof e === "string" ? e : e.v);
            if (v.trim().toLowerCase() === lower) return true;
            const d = v.replace(/[^\d]/g, "");
            if (digits.length >= 7 && (d === digits || d.endsWith(digits) || digits.endsWith(d))) return true;
          }
        }
        return false;
      });
      const companyIds = [...new Set(hits.map((h) => h.company_id).filter(Boolean))];
      let companies: Record<string, unknown>[] = [];
      if (companyIds.length) {
        const { data: cos } = await db.from("companies").select("id, name, role, company_imo, domain, country").eq("tenant_id", t).in("id", companyIds);
        companies = cos ?? [];
      }
      return { body: { contacts: hits, companies }, status: 200 };
    }
    case "reachability": {
      const t = needTenant();
      const imo = Number(p.imo);
      if (!Number.isFinite(imo)) return { body: { error: "imo required" }, status: 400 };
      const { data: links, error } = await db.from("vessel_contacts").select("*").eq("tenant_id", t).eq("imo", imo).gt("sign", 0).order("access_kind", { ascending: true });
      if (error) throw new Error(`reachability: ${error.message}`);
      const order = { direct_owner: 0, via_broker: 1, registry_only: 2 } as Record<string, number>;
      const sorted = (links ?? []).sort((a, b) => (order[String(a.access_kind)] ?? 9) - (order[String(b.access_kind)] ?? 9));
      return { body: { imo, routes: sorted, best: sorted[0] ?? null }, status: 200 };
    }
    case "worker_health": {
      const { data, error } = await db.from("worker_runs").select("worker, started_at, finished_at, ok, rows_claimed, rows_processed, rows_failed, errors").order("started_at", { ascending: false }).limit(50);
      if (error) throw new Error(`worker_runs: ${error.message}`);
      return { body: { runs: data ?? [] }, status: 200 };
    }
    case "spend_readout": {
      const t = needTenant();
      const { data: batches, error } = await db.from("adjudication_batches").select("id, state, spend, created_at").eq("tenant_id", t).order("created_at", { ascending: false }).limit(50);
      if (error) throw new Error(`spend: ${error.message}`);
      const totals = (batches ?? []).reduce((a, b) => {
        const s = (b.spend ?? {}) as Record<string, unknown>;
        a.vendor_submitted += Number(s.requests_submitted ?? 0);
        a.screened_out += Number(s.requests_screened_out ?? 0);
        return a;
      }, { vendor_submitted: 0, screened_out: 0 });
      return { body: { enrichment: totals, recent_batches: batches ?? [] }, status: 200 };
    }
    case "outbound_queue": {
      const t = needTenant();
      let q = db.from("outreach_log").select("id, counterparty_id, contact_id, imo, status, sent_at, created_at, meta").eq("tenant_id", t).order("created_at", { ascending: false }).limit(Math.min(Number(p.limit) || 50, 200));
      if (p.status) q = q.eq("status", String(p.status));
      const { data, error } = await q;
      if (error) throw new Error(`outreach_log: ${error.message}`);
      return { body: { queue: data ?? [] }, status: 200 };
    }
    default:
      return await dispatch2(ctx, action, tenantId, p);
  }
}

/** Second half — outbound, order entry, desk writes, voyage, freshness, escape hatch. */
async function dispatch2(ctx: Ctx, action: string, tenantId: string | null, p: Record<string, unknown>): Promise<{ body: unknown; status: number }> {
  const { db } = ctx;
  const needTenant = () => {
    if (!tenantId) throw new Error(`${action}: tenant_id required`);
    return tenantId;
  };

  switch (action) {
    /* ── (c) OUTBOUND ── */
    case "queue_message": {
      const t = needTenant();
      const Q = z.object({
        contact_id: z.string().uuid().optional(),
        company_id: z.string().uuid().optional(),
        imo: z.number().int().positive().optional(),
        campaign: z.string().optional(),
        cargo_order_id: z.string().uuid().optional(), // X55.11: the X48 group one-approach gate keys on the stem
        channel: z.enum(["email", "whatsapp"]),
        recipient: z.string().min(3),
        subject: z.string().optional(),
        body: z.string().min(1),
        send_after: z.string().optional(), // ISO — default the review buffer
        force_reason: z.string().optional(),
      });
      const q = Q.parse(p);
      // desk rule 1: the own-identities blocklist, hard-refused (the own-channel wall)
      if (isOwnIdentity(q.recipient)) {
        return { body: { refused: true, reason: "recipient is one of the desk's own identities (blocklist, hard rule)" }, status: 200 };
      }
      // desk rule 2: no-reintroduction — thread history by channel
      const digits = q.recipient.replace(/[^\d]/g, "");
      const { data: msgs } = await db.from("messages").select("id").eq("tenant_id", t).ilike("sender", q.recipient.includes("@") ? q.recipient : `%${digits}`).limit(5);
      const rein = checkReintroduction((msgs ?? []).length, q.force_reason ?? null);
      if (!rein.ok) return { body: { refused: true, reason: rein.reason }, status: 200 };

      const sendAfter = q.send_after ?? new Date(Date.now() + REVIEW_BUFFER_MINUTES * 60_000).toISOString();
      const baseMeta: Record<string, unknown> = {
        draft: { subject: q.subject ?? "", text: q.body },
        channel: q.channel,
        to: q.recipient,
        send_after: sendAfter,
        source: "mcp_desk",
        ...(q.campaign ? { campaign: q.campaign } : {}),
      };
      // X55.11: a gate refusal RIDES THE ROW (status "blocked", the gate and
      // its reasons in meta) — the ledger shows what we refused and why,
      // never a silent drop (the propose route's rule, applied to the desk
      // path). The human gate stands either way: blocked is terminal.
      const insertBlocked = async (gate: string, reasons: string[], cooldownUntil: string | null) => {
        const { data: blockedRow, error: bErr } = await db.from("outreach_log").insert({
          tenant_id: t,
          counterparty_id: q.company_id ?? null,
          contact_id: q.contact_id ?? null,
          imo: q.imo ?? null,
          cargo_order_id: q.cargo_order_id ?? null,
          status: "blocked",
          cooldown_until: cooldownUntil,
          meta: { ...baseMeta, blocked_gate: gate, blocked_reasons: reasons },
        }).select("id").single();
        if (bErr) throw new Error(`queue_message blocked-row insert: ${bErr.message}`);
        return blockedRow as { id: string };
      };

      // desk rule 3 (X55.11): the suppression gate — a recipient on
      // contact_suppression (the X27.3/X30.2 blacklist plane) is refused by
      // name. Keys exactly as mining builds them: the raw channel lowercased,
      // plus the digit form for phones.
      const suppressionKeys = [q.recipient.trim().toLowerCase()];
      if (digits.length >= 7) suppressionKeys.push(digits);
      const { data: suppressed, error: supErr } = await db.from("contact_suppression")
        .select("channel_id, reason").eq("tenant_id", t).in("channel_id", suppressionKeys).is("cleared_at", null).limit(5);
      if (supErr) throw new Error(`queue_message suppression read: ${supErr.message}`);
      if ((suppressed ?? []).length > 0) {
        const reason = `recipient is on the suppression list (${((suppressed ?? [])[0] as { reason?: string }).reason ?? "no reason recorded"})`;
        const row = await insertBlocked("suppression", [reason], null);
        return { body: { queued: false, refused: true, id: row.id, status: "blocked", gate: "suppression", reasons: [reason] }, status: 200 };
      }

      // desk rule 4 (X55.11): the SAME guardrails as /api/outreach/propose —
      // cooldown, duplicate, the X48 group one-approach per stem, the
      // active-thread and unconfirmed-contact walls, the X39.4 compose gate
      // when a vessel is named. Sanctions stays PARKED (the X55 standing
      // note: the propose-time cached-column check is the only sanctions
      // surface until Artem reopens it). The counterparty is the company
      // given, else the contact's company; with neither there is no subject
      // for the counterparty-scoped gates and they cannot run — named.
      let contactRow: { id: string; company_id: string | null; confirmed_by_user: boolean | null } | null = null;
      if (q.contact_id) {
        const { data: c, error: cErr } = await db.from("contacts").select("id, company_id, confirmed_by_user").eq("id", q.contact_id).eq("tenant_id", t).maybeSingle();
        if (cErr) throw new Error(`queue_message contact read: ${cErr.message}`);
        contactRow = (c as { id: string; company_id: string | null; confirmed_by_user: boolean | null } | null) ?? null;
      }
      const counterpartyId = q.company_id ?? contactRow?.company_id ?? null;
      let guardrailFlags: string[] = [];
      if (counterpartyId) {
        const [outreach, negotiations, vesselLink, ownership] = await Promise.all([
          db.from("outreach_log")
            // EXACTLY the propose route's read and its created_at ← sent_at
            // mapping: the cooldown measures CONTACTS (sends), never drafts
            // sitting in the review buffer.
            .select("status, sent_at, imo, cargo_order_id")
            .eq("tenant_id", t)
            .eq("counterparty_id", counterpartyId)
            .order("sent_at", { ascending: false, nullsFirst: false })
            .limit(50),
          db.from("negotiations")
            .select("id, imo, cargo_order_id, state")
            .eq("tenant_id", t)
            .limit(200),
          q.imo != null
            ? db.from("vessel_contacts")
                .select("relation, access_kind, source_tier, as_of, sign, disputed")
                .eq("tenant_id", t)
                .eq("imo", q.imo)
                .eq("company_id", counterpartyId)
                .order("as_of", { ascending: false, nullsFirst: false })
                .limit(1)
                .maybeSingle()
            : Promise.resolve({ data: null }),
          q.imo != null
            ? db.from("vessel_ownership").select("fetched_at").eq("imo", q.imo).maybeSingle()
            : Promise.resolve({ data: null }),
        ]);
        // X48 — the group one-approach rule needs the OTHER members' live
        // approaches on THIS stem; solo companies and stem-less drafts skip
        // the read (the rule has no subject without a cargo_order_id).
        const family = q.cargo_order_id != null ? await groupFamilyOf(db, t, counterpartyId) : null;
        const sisterIds = (family?.companyIds ?? []).filter((id) => id !== counterpartyId);
        const groupRecentOutreach =
          family?.headId != null && sisterIds.length > 0 && q.cargo_order_id != null
            ? await db.from("outreach_log")
                .select("counterparty_id, status, sent_at, cargo_order_id")
                .eq("tenant_id", t)
                .in("counterparty_id", sisterIds)
                .eq("cargo_order_id", q.cargo_order_id)
                .limit(50)
                .then((r) => {
                  if (r.error) throw new Error(`group outreach read: ${r.error.message}`);
                  return r.data ?? [];
                })
            : [];
        const verdict = evaluateGuardrails(
          { counterparty_id: counterpartyId, contact_id: q.contact_id, imo: q.imo, cargo_order_id: q.cargo_order_id },
          {
            contact: contactRow,
            vesselLink: q.imo != null ? (vesselLink.data ?? null) : undefined,
            registryRecheck: ownership.data ?? null,
            recentOutreach: (outreach.data ?? []).map((o) => ({ ...o, created_at: o.sent_at })),
            group: family?.headId != null ? { head_id: family.headId, member_ids: family.memberIds } : null,
            groupRecentOutreach,
            activeNegotiations: negotiations.data ?? [],
            sanctionsParked: true,
          },
        );
        if (verdict.verdict === "block") {
          const row = await insertBlocked("guardrails", verdict.reasons, verdict.cooldown_until);
          return { body: { queued: false, refused: true, id: row.id, status: "blocked", gate: "guardrails", reasons: verdict.reasons, flags: verdict.flags, cooldown_until: verdict.cooldown_until }, status: 200 };
        }
        guardrailFlags = verdict.flags;
      }
      // desk rule 5: the WA shadow suggestion when the contact holds a number
      let shadow = false;
      if (q.channel === "email") {
        const { data: contacts } = await db.from("contacts").select("channel_ids").eq("tenant_id", t).limit(3000);
        const lower = q.recipient.toLowerCase();
        const hit = (contacts ?? []).find((c) => {
          const ids = (c.channel_ids ?? {}) as { email?: (string | { v: string })[] };
          return (ids.email ?? []).some((e) => String(typeof e === "string" ? e : e.v).trim().toLowerCase() === lower);
        });
        shadow = waShadowSuggested((hit?.channel_ids ?? null) as { wa?: unknown[] } | null);
      }
      const { data: created, error } = await db.from("outreach_log").insert({
        tenant_id: t,
        counterparty_id: q.company_id ?? null,
        contact_id: q.contact_id ?? null,
        imo: q.imo ?? null,
        cargo_order_id: q.cargo_order_id ?? null,
        // X55.11: ONE status vocabulary — the row enters at "proposed", the
        // state /api/outreach/approve accepts (the pre-fix insert was
        // 'pending_approval', a state NOTHING transitioned: every MCP-queued
        // draft was a dead row until this fix).
        status: "proposed",
        meta: {
          ...baseMeta,
          wa_shadow_suggested: shadow,
        },
      }).select("id").single();
      if (error) throw new Error(`queue_message: ${error.message}`);
      return { body: {
        queued: true, id: created.id, send_after: sendAfter, status: "proposed",
        wa_shadow_suggested: shadow,
        ...(guardrailFlags.length > 0 ? { flags: guardrailFlags } : {}),
        // X55.11/X55.3: the channel is HONORED at send time or REFUSED loudly,
        // never silently substituted. The X55.3 default is ON — a WA-queued
        // draft sends via the WA account path; only with the env override off
        // is it refused at the send worker (named) — it NEVER goes out by
        // email either way.
        ...(q.channel === "whatsapp" && !waOutboundEnabled()
          ? { channel_note: "queued for WhatsApp, but outbound WA is disabled (WHATSAPP_OUTBOUND_ENABLED=false — the X55.3 default is ON): at send time this draft is REFUSED, never substituted to email" }
          : {}),
        note: "nothing sends that is not approved by a human (F5) — the review buffer is on the row",
      }, status: 200 };
    }
    case "cancel_message": {
      const t = needTenant();
      const id = String(p.id ?? "");
      // X55.11: the vocabulary is ONE (proposed → approved → sending);
      // "pending_approval" is the pre-fix stranded state, kept cancellable
      // until the outreach-queue-repair pass drains it — then drop the entry.
      const { data, error } = await db.from("outreach_log").update({ status: "cancelled" }).eq("id", id).eq("tenant_id", t).in("status", ["proposed", "approved", "expired", "pending_approval"]).select("id");
      if (error) throw new Error(`cancel_message: ${error.message}`);
      return { body: { cancelled: (data ?? []).length > 0 }, status: 200 };
    }
    case "cancel_campaign": {
      const t = needTenant();
      const campaign = String(p.campaign ?? "");
      if (!campaign) return { body: { error: "campaign required" }, status: 400 };
      const { data, error } = await db.from("outreach_log").update({ status: "cancelled" }).eq("tenant_id", t).in("status", ["proposed", "approved", "pending_approval"]).eq("meta->>campaign", campaign).select("id");
      if (error) throw new Error(`cancel_campaign: ${error.message}`);
      return { body: { cancelled: (data ?? []).length }, status: 200 };
    }
    /* X42.9-family — order lifecycle. Trigger: the desk's explicit MCP call
     * (a broker cancels a stem, or a registration error strands one — the
     * 2026-08-14 Khomeini fuzzy-miss left bb7f187d active with disch_port
     * null and NO product path to retire it). Cancelling closes the order's
     * open lane intents (the watchdog stops resurrecting a dead chain) and
     * drops it out of the sweep lifecycle (dueResweeps reads status='active'
     * only); bought AIS stays bought — the data is an asset, never undone. */
    case "cancel_order": {
      const t = needTenant();
      const Q = z.object({ order_id: z.string().uuid(), reason: z.string().min(3) });
      const q = Q.parse(p);
      const { data: order, error: rErr } = await db
        .from("cargo_orders").select("id, status, terms").eq("id", q.order_id).eq("tenant_id", t).maybeSingle();
      if (rErr) throw new Error(`cancel_order read: ${rErr.message}`);
      if (!order) return { body: { cancelled: false, error: "no such order for this tenant" }, status: 404 };
      const cur = String((order as { status?: string }).status ?? "");
      if (cur === "cancelled") {
        return { body: { cancelled: true, order_id: q.order_id, previous_status: "cancelled", note: "already cancelled — idempotent, nothing moved" }, status: 200 };
      }
      if (cur !== "active" && cur !== "heard") {
        return { body: { cancelled: false, order_id: q.order_id, error: `order is "${cur}" — only active/heard orders cancel; a fixed stem is a commercial fact, talk to the desk` }, status: 409 };
      }
      const terms = ((order as { terms?: Record<string, unknown> }).terms ?? {}) as Record<string, unknown>;
      const { error: uErr } = await db.from("cargo_orders")
        .update({ status: "cancelled", terms: { ...terms, cancelled: { reason: q.reason, at: new Date().toISOString(), by: "mcp_desk" } } })
        .eq("id", q.order_id).eq("tenant_id", t);
      if (uErr) throw new Error(`cancel_order: ${uErr.message}`);
      // close the chain: open intents resolve to done — the watchdog's
      // never-confirmed/stall refires stop resurrecting a cancelled order.
      // By id list, never a blanket filtered update (the X46.5 repoint rule).
      const { data: openIntents, error: oErr } = await db.from("lane_run_intents")
        .select("id").eq("tenant_id", t).eq("cargo_order_id", q.order_id).neq("next_phase", "done");
      if (oErr) throw new Error(`cancel_order intent read: ${oErr.message}`);
      const intentIds = (openIntents ?? []).map((r) => (r as { id: string }).id);
      if (intentIds.length > 0) {
        const { error: iErr } = await db.from("lane_run_intents")
          .update({ next_phase: "done" }).in("id", intentIds);
        if (iErr) throw new Error(`cancel_order intent close: ${iErr.message}`);
      }
      await appendAuditLog(db, "mcp.cancel_order", { order_id: q.order_id, previous_status: cur, reason: q.reason, intents_closed: intentIds.length, tenant_id: t }).catch(() => {});
      return { body: {
        cancelled: true, order_id: q.order_id, previous_status: cur,
        intents_closed: intentIds.length,
        note: "out of the sweep lifecycle (dueResweeps reads active only); bought AIS stays bought — the data is an asset. A same-stem re-registration is a fresh row (the heard-dedup index guards 'heard' only)",
      }, status: 200 };
    }
    case "list_queue": {
      const t = needTenant();
      // X55.11: ONE vocabulary is proposed → approved → sending;
      // "pending_approval" is the pre-fix stranded state, still listed until
      // the outreach-queue-repair pass drains it — then drop the entry.
      const { data, error } = await db.from("outreach_log").select("id, status, imo, counterparty_id, created_at, meta").eq("tenant_id", t).in("status", ["proposed", "approved", "sending", "pending_approval"]).order("created_at", { ascending: false }).limit(100);
      if (error) throw new Error(`list_queue: ${error.message}`);
      return { body: { queue: data ?? [] }, status: 200 };
    }

    /* ── (e) ORDER ENTRY ── */
    case "register_order": {
      const t = needTenant();
      const Q = z.object({
        terms_text: z.string().min(3),
        cargo: z.string().optional(),
        qty_mt: z.number().positive().optional(),
        qty_max_mt: z.number().positive().optional(),
        load_text: z.string().optional(),
        disch_text: z.string().optional(),
        laycan_from: z.string().optional(),
        laycan_to: z.string().optional(),
        comm_total_pct: z.number().optional(),
        vessel_class: z.string().optional(), // X42.20(a): the circle's service speed basis
        // X42.21(a): a VESSEL-SIZE order ("38,000-45,000 DWT") is registerable
        // as one — the band rides terms verbatim and WINS over stem derivation
        // in the lane. X42.9 fields alongside.
        dwt_min: z.number().positive().optional(),
        dwt_max: z.number().positive().optional(),
        gear_required: z.boolean().optional(),
        max_age_years: z.number().int().positive().optional(),
        sender_role: z.string().optional(),
        comm_adcom_pct: z.number().optional(),
        // X42.33(a)/(m)(i): the tolerance producer + the SF ladder's top rung
        option_direction: z.enum(["owners", "charterers"]).optional(),
        sf_cft: z.number().positive().optional(),
      });
      const q = Q.parse(p);
      // X42.33(a)(i): a ranged stem registers as midpoint + tolerance, the
      // conversion NAMED on the response; option direction from the explicit
      // param, else parsed from the terms text ("in OO"/MOLOO → owners,
      // MOLCHOPT → charterers, else UNCONFIRMED null)
      const range = q.qty_mt != null && q.qty_max_mt != null && q.qty_max_mt > q.qty_mt
        ? deriveStemTolerance(q.qty_mt, q.qty_max_mt) : null;
      const optionDirection = q.option_direction ?? parseOptionDirection(q.terms_text);
      // X42.33(o): no stated laycan → the doctrine inference (SPOT/PROMPT/
      // early-mid-end month), LABELLED on the row and the response — an
      // inferred window never looks stated
      const inferredLaycan = q.laycan_from == null && q.laycan_to == null
        ? await inferLaycanFromTerms(db, q.terms_text)
        : null;
      // port resolution BUILT IN: free text → UN/LOCODE, validated against
      // BOTH the routing artifact (matchPortCode) and the ports table (the
      // FK). An unresolved text stays null + named, never a guessed code.
      const resolvePort = async (text: string | undefined) => {
        if (!text) return { code: null as string | null, note: null as string | null, candidates: undefined as { code: string; name: string | null }[] | undefined };
        // X42.33(n) applied AT REGISTRATION, which is where it was missing.
        // This resolved ports with `matchPortCode` alone — the routing
        // artifact's 178-name index — while the shared gazetteer-first
        // resolver (17,525 ports) was wired only into the lane. So every
        // order the desk registered lost any port outside those 178:
        // Bizerte, Rosario, Latakia and Orlivka all came back "did not
        // resolve to a routable port", which killed the reachability circle
        // and left the order unworkable. Found running three real orders
        // end to end (2026-08-09).
        const r = await resolvePlace(db, text);
        if (!r.code) return { code: null, note: r.note ?? `"${text}" did not resolve to a routable port — carried as free text, never a guess`, candidates: r.candidates };
        // the FK still binds: a code the ports table does not hold stays text
        const { data: portRow } = await db.from("ports").select("unlocode").eq("unlocode", r.code).maybeSingle();
        if (!portRow) return { code: null, note: `"${text}" → ${r.code} via ${r.via} but ABSENT from the ports table — carried as free text, the FK stays clean`, candidates: undefined };
        return { code: r.code, note: r.via && r.via !== "artifact_code" ? `"${text}" → ${r.code} via ${r.via}` : null, candidates: undefined };
      };
      const load = await resolvePort(q.load_text);
      const disch = await resolvePort(q.disch_text);
      // X42.33(i): a port RANGE (WCI/CVB/ARAG…) registers as its X2.6 member
      // set — never a hand-picked member moving the ballast math. The anchor
      // member grounds the laden leg and the FK; the member set drives each
      // candidate's ballast (her NEAREST member prices the leg, named).
      // X55.10: the set is the GAZETTEER's (coordinates ride for the snap);
      // the anchor is the first member — they are all ports-table rows by
      // construction, the FK check is no longer a question.
      const rangeMatch = matchRange(q.load_text ?? "");
      let loadRangeMembers: string[] | null = null;
      let loadRangeMemberCoords: Record<string, { lat: number; lon: number }> | null = null;
      if (rangeMatch) {
        const membership = await rangeMembership(db, rangeMatch);
        const members = membership.codes;
        if (members.length > 0) {
          loadRangeMembers = members;
          loadRangeMemberCoords = membership.memberCoords;
          if (load.code == null) {
            // the range term itself didn't resolve as one port — the anchor is
            // the first member (sorted, deterministic — arithmetic's, never
            // the desk's choice); the set rides terms
            load.code = members[0];
            load.note =
              `load range "${q.load_text}" → ${members.length} member ports (X2.6, gazetteer-decided — X55.10); anchor ${load.code} grounds the laden leg — every candidate prices her NEAREST member (X42.33i), never a hand-pick` +
              (membership.note ? ` · ${membership.note}` : "");
          }
        } else if (load.code == null) {
          load.note = `load range "${q.load_text}" → the gazetteer holds NO member with coordinates for ${rangeMatch.key}${membership.note ? ` (${membership.note})` : ""} — carried as free text, never a guess`;
        }
      }
      // X42.27(c): coordinates ON the row — gazetteer/artifact geo at
      // registration, so the reachability circle has a centre for any port
      // on earth and in-radius reads as one haversine
      const loadGeo = load.code ? await portCoordsAny(db, load.code) : null;
      const dischGeo = disch.code ? await portCoordsAny(db, disch.code) : null;
      const { data: created, error } = await db.from("cargo_orders").insert({
        tenant_id: t,
        stem_qty: range ? range.stem : q.qty_mt != null ? Math.round(q.qty_mt) : null,
        tolerance: range?.tolerance ?? null, // X42.33(a): the producer the band always lacked
        option_direction: optionDirection,
        sf: q.sf_cft ?? null, // X42.33(m)(i): a stated SF wins verbatim (cft convention)
        laycan_from: q.laycan_from ?? inferredLaycan?.from ?? null,
        laycan_to: q.laycan_to ?? inferredLaycan?.to ?? null,
        load_port: load.code,
        disch_port: disch.code,
        load_lat: loadGeo?.lat ?? null,
        load_lon: loadGeo?.lon ?? null,
        disch_lat: dischGeo?.lat ?? null,
        disch_lon: dischGeo?.lon ?? null,
        terms: {
          source: "mcp_desk",
          raw: q.terms_text,
          cargo: q.cargo ?? null,
          qty_max_mt: q.qty_max_mt ?? null,
          load_text: q.load_text ?? null,
          disch_text: q.disch_text ?? null,
          // X42.33(i): the range's member set on the row — the lane prices
          // each candidate's ballast to her nearest member; X55.10: gazetteer
          // codes, coordinates riding for the coordinate-snap
          load_range: loadRangeMembers ? { term: q.load_text, key: rangeMatch!.key, members: loadRangeMembers, member_coords: loadRangeMemberCoords } : null,
          // X42.33(o): an inferred laycan carries its rule — never looks stated
          laycan_inferred: inferredLaycan ? { rule: inferredLaycan.rule, from: inferredLaycan.from, to: inferredLaycan.to } : null,
          comm_total_pct: q.comm_total_pct ?? null,
          vessel_class: q.vessel_class ?? null,
          dwt_min: q.dwt_min ?? null,
          dwt_max: q.dwt_max ?? null,
          needs_geared: q.gear_required ?? null,
          max_age_years: q.max_age_years ?? null,
          sender_role: q.sender_role ?? null,
          comm_adcom_pct: q.comm_adcom_pct ?? null,
        },
        status: "active",
      }).select("id").single();
      if (error) throw new Error(`register_order: ${error.message}`);

      // X42.20(a)+(b): the order OWNS its reachability circle from this
      // moment — computed here (recomputes on date change), and the order
      // commissions its own sweep at registration: AIS eyes inside the
      // circle, then the lane re-runs (the ais-sweep worker's order mode).
      // Never blocks registration: a commissioning failure is a named note.
      const notes = [load.note, disch.note].filter(Boolean);
      if (range) notes.push(range.note);
      if (range && optionDirection == null) notes.push("option direction UNCONFIRMED (no MOLOO/MOLCHOPT in the terms) — the band spans the full declarable window either way (X42.33a)");
      if (q.sf_cft != null) notes.push(`SF ${q.sf_cft} cft stated — the band's cubic edge uses it verbatim (X42.33m-i)`);
      if (inferredLaycan) notes.push(inferredLaycan.note);
      let radius: number | null = null;
      let basinsN: number | null = null;
      let sweep: { dispatched: boolean; detail: string } | null = null;
      try {
        const reach = await ensureReachRadius(db, {
          // X42.33(o)×X42.20(a): the circle reads the ROW's laycan — stated
          // OR inferred. Passing only the desk-stated value skipped the
          // circle on every SPOT order ("the circle needs both" while both
          // sat on the row) — caught live on the Novo/Bizerte registration.
          id: created.id, laycan_to: q.laycan_to ?? inferredLaycan?.to ?? null, load_port: load.code,
          terms: { vessel_class: q.vessel_class ?? null },
        });
        radius = reach.radius_nm;
        notes.push(...reach.notes);
        // X52.9.4(a) (the X49 follow-through): EVERY new order's basin set is
        // computed AT REGISTRATION, not only when a commissioned sweep happens
        // to reach it. The graph's corridor legs ride the permanent
        // sea_route_cache (bought once ever — the buy belongs to this path);
        // a dark vendor degrades to the legacy radial circle, NAMED by
        // ensureReachBasins itself. Never blocks registration.
        const basins = await ensureReachBasins(db, {
          id: created.id, laycan_to: q.laycan_to ?? inferredLaycan?.to ?? null, load_port: load.code,
          terms: { vessel_class: q.vessel_class ?? null },
        });
        notes.push(...basins.notes);
        basinsN = basins.basins?.length ?? null;
        if (radius != null) {
          sweep = await fireWorker(ctx, "/api/workers/ais-sweep", { order_id: created.id, kind: "register" });
          if (!sweep.dispatched) notes.push(`commissioned sweep failed to dispatch: ${sweep.detail} — the order row carries its circle; the cron's due-scan picks the sweep up`);
        }
      } catch (e) {
        notes.push(`reach/sweep commissioning failed (${(e as Error).message.slice(0, 120)}) — the order is registered regardless; named, never silent`);
      }
      // Artem's re-ask doctrine (2026-08-11): ports come in thousands of
      // variations — when one doesn't resolve, the response says so
      // STRUCTURALLY with the candidates, so the seat re-asks the desk
      // ("did you mean Novorossiysk?") instead of proceeding on a null.
      const needsClarification = [
        ...(load.code == null && q.load_text ? [{ field: "load_port", text: q.load_text, candidates: load.candidates ?? [] }] : []),
        ...(disch.code == null && q.disch_text ? [{ field: "disch_port", text: q.disch_text, candidates: disch.candidates ?? [] }] : []),
      ];
      if (needsClarification.length) {
        notes.push("port(s) unresolved — the desk should be re-asked with the candidate list (needs_clarification); the order registered with free text, never a guess");
      }
      // ── X51.5(b): registration dispatches a LOOP RUN ──
      // Default ON since 2026-08-16 (Artem: the loop is the desk's resolution
      // path). `X51_LOOP_DEFAULT=0` reverts registration and the UI alike to
      // the X44 chain without a deploy. X47.E1 stays the prerequisite: a
      // registration that did not parse has nothing to resolve, which is
      // exactly the needs_clarification case above.
      let loopRun: { loop_id: string; dispatched: boolean; detail: string } | null = null;
      if (loopDefaultEnabled() && needsClarification.length === 0) {
        try {
          const { startResolutionLoop } = await import("@/lib/copilot/loop/run");
          const started = await startResolutionLoop({ db, tenant_id: t, cargo_order_id: created.id });
          loopRun = { loop_id: started.loop_id, dispatched: started.dispatched, detail: started.detail };
          notes.push(`resolution loop ${started.loop_id.slice(0, 8)} dispatched (X51.5b) — watch it with loop_status`);
        } catch (e) {
          notes.push(`resolution loop NOT dispatched (${(e as Error).message.slice(0, 140)}) — the order is registered regardless; resolve_loop starts one by hand`);
        }
      }
      return { body: { id: created.id, status: "active", load_port: load.code, disch_port: disch.code, reach_radius_nm: radius, reach_basins: basinsN, sweep_commissioned: sweep?.dispatched ?? false, notes, ...(loopRun ? { loop: loopRun } : {}), ...(needsClarification.length ? { needs_clarification: needsClarification } : {}) }, status: 200 };
    }
    case "match_opens": {
      const t = needTenant();
      const dwt = Number(p.dwt) || null;
      const loadText = String(p.load_text ?? "").trim();
      // X55.6 (X47.E0/E4 — ONE lane per job): this action is no longer a
      // matching lane of its own. It is a THIN READ composing the same two
      // planes the real read instrument (registry tonnage_search) reads:
      // the desk's declared opens under the ONE shared validity rule
      // (lib/vessels/declared-opens, X55.7) ∪ the RELEASED market tonnage
      // plane (the release lane's is_released IS that plane's gate, X47.E3 —
      // the same treatment tonnage_search gives it). What stays own here is
      // ONLY the desk-screening contract the instrument does not cover: the
      // dwt band ±15% around a point and the GEOGRAPHIC open-area gate below
      // (tonnage_search takes absolute dwt_min/max and range-grammar areas
      // only). No validity arithmetic and no data plane of its own survives.
      const { data: opens, error } = await db.from("declared_opens").select("*").eq("tenant_id", t).limit(300);
      if (error) throw new Error(`match_opens: ${error.message}`);
      const { data: market, error: mktErr } = await db.from("market_tonnage")
        .select("imo, vessel_name, vessel_class, dwt, open_port, open_date, last_cargo, corroboration_n, released_at")
        .eq("is_released", true)
        .order("open_date", { ascending: true, nullsFirst: false })
        .limit(300);
      if (mktErr) throw new Error(`match_opens market plane: ${mktErr.message}`);
      // X42.21(c): the area gate is GEOGRAPHIC now — artifact codes, the X2.6
      // range grammar, country sets from the ports table, a 250 nm coastal
      // rule. A null position FAILS the gate named (it used to PASS — the
      // inversion that matched EMED/Brazil hulls and excluded the Moroccan ones)
      // the gazetteer is 17,525 rows (X42.27b) — a .limit(2000) here meant
      // the country gate silently saw an eighth of the world, and a country
      // that resolved to nothing looked exactly like a country with no ports
      const { map: countryPorts } = await loadCountryPorts(db);
      // X55.10: the range rung's membership is the gazetteer's — warmed here
      // so geoTargetOf never falls back to the demoted artifact
      const gaz = await loadGazetteer(db);
      const loadTarget = loadText ? geoTargetOf(loadText, countryPorts, gaz) : null;
      if (loadText && !loadTarget) {
        return { body: { error: `load_text "${loadText}" resolves to no port/range/country — the gate refuses to guess (name a port, a range in the grammar, or a country)` }, status: 400 };
      }
      const now = Date.now();
      const screen = (row: Record<string, unknown>, source: "declared" | "market") => {
        const oDwt = Number(row.dwt) || null;
        const band = dwt && oDwt ? Math.abs(oDwt - dwt) / dwt <= 0.15 : null;
        // X42.21(d): parseable end → X42.4 (last date + 3d); unparseable or
        // absent → heard_at + the X42.5 10-day actionable decay — never
        // default-valid ("END JUNE" heard in June is dead by August).
        // X55.7: the ladder itself lives in ONE shared module
        // (lib/vessels/declared-opens) — this action was its reference
        // implementation and is now a consumer, so the rule cannot fork.
        // X55.6: the ONE rule rides BOTH planes — a market row's open_date is
        // its window end, its released_at the heard stamp.
        const { valid, basis: validBasis } = declaredOpenValidity(row, now);
        const openText = `${row.open_port ?? ""} ${row.open_area ?? ""}`.trim();
        const openTarget = openText ? geoTargetOf(openText, countryPorts, gaz) : null;
        const area = loadTarget ? areaMatch(loadTarget, openTarget) : (openTarget ? { match: true, basis: "no load side given — area not gated" } : { match: false, basis: "no position — area unverifiable, excluded (X42.21c)" });
        return { ...row, source, band_ok: band, valid_now: valid, valid_basis: validBasis, area_match: loadTarget ? area.match : null, area_basis: area.basis };
      };
      const scored = [
        ...(opens ?? []).map((r) => screen(r as Record<string, unknown>, "declared")),
        ...(market ?? []).map((r) => {
          const m = r as Record<string, unknown>;
          return screen({ ...m, open_date_to: m.open_date ?? null, heard_at: m.released_at ?? null }, "market");
        }),
      ].filter((r) => r.valid_now && [r.band_ok, r.area_match].every((v) => v !== false));
      return { body: { matches: scored, basis: "THIN READ (X55.6): declared_opens ∪ released market_tonnage — the tonnage_search planes — screened by band ±15% + GEOGRAPHIC area gate (artifact/range/country/250nm; null position fails named) + the ONE shared validity rule (X42.4 end+3d, else heard/released+10d decay)" }, status: 200 };
    }

    /* ── (f) DESK WRITES ── */
    case "upsert_contact": {
      const t = needTenant();
      const Q = z.object({
        name: z.string().optional(),
        title: z.string().optional(),
        company: z.string().optional(),
        company_imo: z.number().int().positive().optional(),
        email: z.string().optional(),
        phone: z.string().optional(),
      });
      const q = Q.parse(p);
      if (q.email && isOwnIdentity(q.email)) return { body: { refused: true, reason: "own identity — blocklist" }, status: 200 };
      if (q.phone && isOwnIdentity(q.phone)) return { body: { refused: true, reason: "own identity — blocklist" }, status: 200 };
      let companyId: string | null = null;
      if (q.company) {
        const attached = await attachCompany(db, t, { name: q.company, company_imo: q.company_imo ?? null });
        companyId = attached.companyId;
      }
      const digits = q.phone ? q.phone.replace(/[^\d]/g, "") : null;
      const email = q.email?.trim().toLowerCase() ?? null;
      // X47.D.29 — the own-channel wall: a connected desk identity is never
      // a counterparty contact, even hand-entered (the wall is absolute)
      {
        const { loadOwnChannelWall, isOwnChannel } = await import("@/lib/contacts/own-channels");
        const wall = await loadOwnChannelWall(db, t);
        for (const v of [q.email, q.phone]) {
          if (v && isOwnChannel(wall, v)) throw new Error(`upsert_contact: ${v} is a DESK-OWN channel (connected account) — the own-channel wall refuses it (X47.D.29)`);
        }
      }
      // book-first by channel — an existing contact merges, never duplicates
      const { data: contacts } = await db.from("contacts").select("id, channel_ids").eq("tenant_id", t).limit(3000);
      const existing = (contacts ?? []).find((c) => {
        const ids = (c.channel_ids ?? {}) as { email?: (string | { v: string })[]; wa?: (string | { v: string })[] };
        return (email && (ids.email ?? []).some((e) => String(typeof e === "string" ? e : e.v).trim().toLowerCase() === email)) ||
          (digits && digits.length >= 7 && (ids.wa ?? []).some((e) => String(typeof e === "string" ? e : e.v).replace(/[^\d]/g, "") === digits));
      });
      if (existing) {
        // X48 species 4: the ONE union writer — canonical entries, deduped on
        // the digits/lowercase key; a held channel is never duplicated
        const u = unionChannelEntries(existing.channel_ids as never, {
          email: email ? [canonicalChannelEntry(email, "mcp_desk")] : [],
          wa: digits && digits.length >= 7 && q.phone ? [canonicalChannelEntry(q.phone, "mcp_desk")] : [],
        });
        const fill: Record<string, unknown> = {};
        if (u.added > 0) fill.channel_ids = u.ids;
        if (q.title) fill.title = q.title;
        if (q.name) fill.name = q.name;
        if (companyId) fill.company_id = companyId;
        if (Object.keys(fill).length > 0) await db.from("contacts").update(fill).eq("id", existing.id as string);
        return { body: { contact_id: existing.id, merged: true, company_id: companyId }, status: 200 };
      }
      const { data: created, error } = await db.from("contacts").insert({
        tenant_id: t,
        name: q.name ?? null,
        title: q.title ?? null,
        company_id: companyId,
        channel_ids: {
          email: email ? [canonicalChannelEntry(email, "mcp_desk")] : [],
          wa: digits && digits.length >= 7 && q.phone ? [canonicalChannelEntry(q.phone, "mcp_desk")] : [],
          tg: [],
        },
        sanctions_status: "unknown",
        source: "mcp_desk",
        confirmed_by_user: true, // the DESK entered it — the human IS the confirmation
      }).select("id").single();
      if (error) throw new Error(`upsert_contact: ${error.message}`);
      return { body: { contact_id: created.id, merged: false, company_id: companyId }, status: 200 };
    }
    case "upsert_company": {
      const t = needTenant();
      const Q = z.object({ name: z.string().min(2), company_imo: z.number().int().positive().optional(), country: z.string().optional(), domain: z.string().optional(), role: z.string().optional() });
      const q = Q.parse(p);
      const attached = await attachCompany(db, t, { name: q.name, company_imo: q.company_imo ?? null, country: q.country ?? null, domain: q.domain ?? null, domain_source: "mcp_desk" });
      if (q.role) await db.from("companies").update({ role: q.role }).eq("id", attached.companyId);
      return { body: attached, status: 200 };
    }
    case "record_declared_open": {
      const t = needTenant();
      const Q = z.object({
        vessel_name: z.string().min(2),
        dwt: z.number().positive().optional(),
        open_text: z.string().optional(),
        open_date_from: z.string().optional(),
        open_date_to: z.string().optional(),
        heard_at: z.string().optional(),
      });
      const q = Q.parse(p);
      const heardAt = q.heard_at ?? new Date().toISOString();
      // X42.1 last-write-wins per (vessel_name, dwt): an older hearing never
      // overwrites a newer one
      const { data: existing } = await db.from("declared_opens").select("*").eq("tenant_id", t).ilike("vessel_name", q.vessel_name.trim()).limit(5);
      const same = (existing ?? []).find((r) => Number((r as Record<string, unknown>).dwt) === Number(q.dwt ?? 0) || !q.dwt);
      if (same) {
        const inc = Date.parse(String((same as Record<string, unknown>).heard_at ?? ""));
        if (Number.isFinite(inc) && inc >= Date.parse(heardAt)) {
          return { body: { skipped: true, reason: "an equal-or-newer hearing stands (X42.1)" }, status: 200 };
        }
        const { error: upErr } = await db.from("declared_opens").update({
          open_port: q.open_text ?? (same as Record<string, unknown>).open_port,
          open_date_from: q.open_date_from ?? (same as Record<string, unknown>).open_date_from,
          open_date_to: q.open_date_to ?? (same as Record<string, unknown>).open_date_to,
          heard_at: heardAt,
          source: "mcp_desk",
        }).eq("id", (same as Record<string, unknown>).id);
        if (upErr) throw new Error(`record_declared_open update: ${upErr.message}`);
        return { body: { updated: (same as Record<string, unknown>).id, newest_wins: true }, status: 200 };
      }
      const { data: created, error } = await db.from("declared_opens").insert({
        tenant_id: t, vessel_name: q.vessel_name.trim(), dwt: q.dwt ?? null,
        open_port: q.open_text ?? null, open_date_from: q.open_date_from ?? null, open_date_to: q.open_date_to ?? null,
        heard_at: heardAt, source: "mcp_desk",
      }).select("id").single();
      if (error) throw new Error(`record_declared_open: ${error.message}`);
      return { body: { id: created.id }, status: 200 };
    }
    case "set_candidate_outcome": {
      const t = needTenant();
      const Q = z.object({ candidate_id: z.string().min(1), outcome: z.enum(["proposed", "pursued", "fixed", "ignored"]) });
      const q = Q.parse(p);
      const { data, error } = await db.from("matching_candidates").update({ status: q.outcome }).eq("id", q.candidate_id).eq("tenant_id", t).select("id");
      if (error) throw new Error(`set_candidate_outcome: ${error.message}`);
      return { body: { updated: (data ?? []).length > 0, outcome: q.outcome }, status: 200 };
    }
    case "attach_note": {
      const t = needTenant();
      const Q = z.object({ company_id: z.string().uuid().optional(), contact_id: z.string().uuid().optional(), text: z.string().min(1) });
      const q = Q.parse(p);
      const { error } = await db.from("relationship_notes").insert({
        tenant_id: t,
        company_id: q.company_id ?? null,
        contact_id: q.contact_id ?? null,
        note: q.text,
        derivation: "mcp_desk_session",
      });
      if (error) throw new Error(`attach_note: ${error.message}`);
      return { body: { noted: true }, status: 200 };
    }
    default:
      return await dispatch3(ctx, action, tenantId, p);
  }
}

/* ── (g) voyage estimate + server-side PDF ── */

const FxRateSchema = z.object({
  from_ccy: z.string().length(3),
  to_ccy: z.string().length(3),
  rate: z.number().positive(),
  date: z.string(),
  source: z.string(),
});

/** Two input forms: a full EstimateInput (`p.input`, optional dated `p.fx`),
 *  or the simple ports/qty/rate form mirroring the copilot's run_estimate —
 *  same presets, same routeBetween, x/e ZERO-FILLED (the NaN trap), so an MCP
 *  estimate reads identical to an in-chat one. */
async function runEstimateFromParams(p: Record<string, unknown>, db?: Ctx["db"]): Promise<{ out: ReturnType<typeof estimate>; assumed: string[] }> {
  if (p.input != null) {
    const input = EstimateInputSchema.parse(p.input);
    const fx = p.fx != null ? FxRateSchema.parse(p.fx) : undefined;
    const insurance = await fetchInsurancePrelude(input.v.dwt);
    return { out: estimate(input, { fx, insurance }), assumed: [] };
  }
  const Q = z.object({
    vessel_class: z.string().nullish(),
    dwt: z.number().positive().nullish(),
    load_port: z.string().min(2),
    disch_port: z.string().min(2),
    qty_mt: z.number().positive(),
    open_port: z.string().nullish(),
    rate_value: z.number().positive().nullish(),
  });
  const a = Q.parse(p);
  const cls = (a.vessel_class ?? "supramax").toLowerCase();
  const preset = (CLASS_PRESET[cls] ?? ecsa)();
  const assumed: string[] = [];
  if (!CLASS_PRESET[cls]) assumed.push(`no preset for class "${cls}" — supramax particulars (assumed)`);
  // the suez preset stands in for ultramax; anything else mapped onto it is a
  // substitution and is NAMED (the funnel's own convention)
  if (CLASS_PRESET[cls] && CLASS_PRESET[cls] === suez && cls !== "ultramax") {
    assumed.push(`class "${cls}" priced on ultramax particulars (assumed)`);
  }
  const load = matchPortCode(a.load_port) ?? a.load_port.toUpperCase();
  const disch = matchPortCode(a.disch_port) ?? a.disch_port.toUpperCase();
  const open = a.open_port ? (matchPortCode(a.open_port) ?? a.open_port.toUpperCase()) : load;
  const [ballast, laden] = [routeBetween(open, load), routeBetween(load, disch)];
  const st: Parameters<typeof estimate>[0] = {
    ...preset,
    meta: { ...preset.meta, name: `mcp estimate · ${load}→${disch}`, dely: "dop" },
    v: { ...preset.v, dwt: a.dwt ?? preset.v.dwt },
    rows: [
      { port: open, unlocode: open, purpose: "dely", eu: false, ecaPort: false, nm: 0, eca: 0, wf: 0, qty: 0, rate: 0, terms: 1.0, turn: 0, extra: 0, da: 0 },
      { port: load, unlocode: load, purpose: "load", eu: false, ecaPort: false, nm: ballast.distance_nm, eca: 0, wf: 0, qty: a.qty_mt, rate: 10000, terms: 1.0, turn: 12, extra: 0, da: 50000 },
      { port: disch, unlocode: disch, purpose: "disch", eu: false, ecaPort: false, nm: laden.distance_nm, eca: 0, wf: 0, qty: a.qty_mt, rate: 10000, terms: 1.0, turn: 12, extra: 0, da: 50000 },
    ],
    c: { ...preset.c, qty: a.qty_mt, basis: "per_mt", freight: a.rate_value ?? 0, lumpsum: 0 },
    t: { ...preset.t, hire: preset.t.altTce, bonus: 0 },
    x: { canal: 0, warAp: 0, crewWar: 0, guards: 0, otherSec: 0 },
  };
  if (a.rate_value == null) assumed.push("no rate given — output is the BREAKEVEN, not a TCE");
  assumed.push("port DAs $50k flat, no war AP, handling 10k mt/d (assumed — the estimate card names these)");
  // X46.4: the same bunkerQuote read path as the copilot's run_estimate and
  // the matching env — an MCP estimate never diverges from them on fuel.
  if (db) {
    const { bunkerQuote } = await import("@/lib/engine/bunker");
    const bqFo = await bunkerQuote(db, { load, disch, grade: "vlsfo" });
    const bqMgo = await bunkerQuote(db, { load, disch, grade: "mgo" });
    st.b = { pFo: bqFo.usd, pMgo: bqMgo.usd };
    for (const q of [bqFo, bqMgo]) if (q.source !== "bulugo") assumed.push(q.basis);
    assumed.push(`fuel basis: ${bqFo.basis} · ${bqMgo.basis}`);
  }
  const insurance = await fetchInsurancePrelude(st.v.dwt);
  return { out: estimate(st, { insurance }), assumed };
}

/** Third half — voyage + PDF, thread freshness, source sync, escape hatch. */
async function dispatch3(ctx: Ctx, action: string, tenantId: string | null, p: Record<string, unknown>): Promise<{ body: unknown; status: number }> {
  const { db } = ctx;
  const needTenant = () => {
    if (!tenantId) throw new Error(`${action}: tenant_id required`);
    return tenantId;
  };
  const estimateOr400 = async (render: boolean) => {
    try {
      const { out, assumed } = await runEstimateFromParams(p, ctx.db);
      if (!render) {
        const best = out.modes[out.modes.best];
        return { body: { estimate: out, headline: { tce: best.tce, breakeven_per_mt: best.beFreight, days: best.days }, assumed }, status: 200 };
      }
      const pdf = buildEstimatePdf(out, { revision: typeof p.revision === "string" ? p.revision : undefined });
      return { body: { pdf_base64: Buffer.from(pdf).toString("base64"), bytes: pdf.byteLength, assumed, note: "server-side render — kills the desk's headless-Chrome hand step" }, status: 200 };
    } catch (e) {
      if (e instanceof FxError) return { body: { error: e.message, type: "FxError" }, status: 400 };
      if (e instanceof z.ZodError) return { body: { error: "invalid estimate input", issues: e.issues.slice(0, 8) }, status: 400 };
      throw e;
    }
  };

  switch (action) {
    case "estimate_voyage":
      return await estimateOr400(false);
    case "render_calc":
      return await estimateOr400(true);

    /* ── (h) source freshness — the reply-sweep half of desk work ── */
    case "list_recent_inbound": {
      const t = needTenant();
      const { data, error } = await db
        .from("messages")
        .select("id, received_at, channel, sender, thread_ref, contact_id, processed_at, triage_labels, is_own_origin")
        .eq("tenant_id", t)
        .eq("direction", "inbound")
        .order("received_at", { ascending: false })
        .limit(Math.min(Number(p.limit) || 50, 200));
      if (error) throw new Error(`list_recent_inbound: ${error.message}`);
      return { body: { messages: data ?? [], note: "metadata only — bodies live in R2; read_thread fetches them" }, status: 200 };
    }
    case "read_thread": {
      const t = needTenant();
      const threadRef = String(p.thread_ref ?? "").trim();
      if (!threadRef) return { body: { error: "thread_ref required" }, status: 400 };
      const { data, error } = await db
        .from("messages")
        .select("id, received_at, direction, sender, raw_ref, channel")
        .eq("tenant_id", t)
        .eq("thread_ref", threadRef)
        .order("received_at", { ascending: true })
        .limit(20);
      if (error) throw new Error(`read_thread: ${error.message}`);
      const out = [];
      for (const m of data ?? []) {
        let body: string | null = null;
        if (m.raw_ref) {
          try {
            body = extractText(await getRawObject(m.raw_ref)).slice(0, 3000);
          } catch (e) {
            body = `(raw read failed: ${(e as Error).message.slice(0, 80)})`;
          }
        }
        out.push({ id: m.id, received_at: m.received_at, direction: m.direction, sender: m.sender, channel: m.channel, body });
      }
      return { body: { thread_ref: threadRef, count: out.length, bounded: 20, messages: out }, status: 200 };
    }
    case "search_messages": {
      const t = needTenant();
      let q = db
        .from("messages")
        .select("id, received_at, direction, channel, sender, thread_ref, processed_at")
        .eq("tenant_id", t)
        .order("received_at", { ascending: false })
        .limit(Math.min(Number(p.limit) || 50, 200));
      if (p.sender) q = q.ilike("sender", `%${String(p.sender)}%`);
      if (p.thread_ref) q = q.ilike("thread_ref", `%${String(p.thread_ref)}%`);
      const { data, error } = await q;
      if (error) throw new Error(`search_messages: ${error.message}`);
      return {
        body: {
          messages: data ?? [],
          scope: "v1 searches sender + thread_ref only — message-CONTENT search needs an fts index, which is NOT built (needing this is the signal to build it)",
        },
        status: 200,
      };
    }
    case "sync_source": {
      const accountId = String(p.account_id ?? "").trim();
      if (!accountId) return { body: { error: "account_id required" }, status: 400 };
      const fired = await fireWorker(ctx, "/api/workers/backfill", {
        account_id: accountId,
        ...(p.since_days ? { since_days: Number(p.since_days) } : {}),
        ...(p.max_pages ? { max_pages: Number(p.max_pages) } : {}),
      });
      return { body: { account_id: accountId, ...fired, note: "the backfill fires its own connect cascade (mine → extract → graph → resolve)" }, status: fired.dispatched ? 200 : 502 };
    }
    case "resolve_thread": {
      const t = needTenant();
      const threadRef = String(p.thread_ref ?? "").trim();
      if (!threadRef) return { body: { error: "thread_ref required" }, status: 400 };
      const stats = await extractThreadNow(db, t, threadRef, Math.min(Number(p.limit) || 25, 50));
      return { body: { thread_ref: threadRef, stats, note: "desk-explicit targeted resolve — bypasses the X28.5 sender gate BY DESIGN (the human named the thread)" }, status: 200 };
    }

    /* ── X42.22 addendum: "where is she NOW" — DB first, live probe on
       stale/missing, the probe written BACK so the tracker can watch her ── */
    case "vessel_position": {
      const Q = z.object({
        imo: z.number().int().positive().optional(),
        imos: z.array(z.number().int().positive()).max(10).optional(),
        live: z.boolean().optional(), // force the probe even over a fresh DB row
      });
      const q = Q.parse(p);
      const imos = [...new Set([...(q.imo ? [q.imo] : []), ...(q.imos ?? [])])].slice(0, 10);
      if (!imos.length) return { body: { error: "imo or imos (≤10) required" }, status: 400 };
      const apiKey = process.env.DATALASTIC_API_KEY;
      const out: Record<string, unknown>[] = [];
      for (const imo of imos) {
        const { data: rows, error } = await db.from("vessel_positions")
          .select("imo, lat, lon, draught_m, destination_text, observed_at, source")
          .eq("imo", imo)
          .order("observed_at", { ascending: false })
          .limit(1);
        if (error) throw new Error(`vessel_positions: ${error.message}`);
        const dbRow = (rows ?? [])[0] as Record<string, unknown> | undefined;
        const ageH = dbRow ? (Date.now() - Date.parse(String(dbRow.observed_at))) / 3600_000 : Infinity;
        const stale = ageH > 24;
        if (dbRow && !stale && !q.live) {
          out.push({ imo, position: dbRow, source: "db", age_hours: Math.round(ageH * 10) / 10 });
          continue;
        }
        // live probe (desk-explicit — 1 vendor credit per vessel): a missing
        // or >24h position is bought fresh and WRITTEN BACK, or the tracker
        // never learns her (the X42.22 starvation loop, closed at the verb)
        if (!apiKey) {
          out.push({ imo, position: dbRow ?? null, source: dbRow ? "db_stale" : "none", age_hours: Number.isFinite(ageH) ? Math.round(ageH * 10) / 10 : null, note: "DATALASTIC_API_KEY not configured — no live probe possible" });
          continue;
        }
        try {
          const res = await vendorFetch(`https://api.datalastic.com/api/v0/vessel_pro?api-key=${apiKey}&imo=${imo}`, { signal: AbortSignal.timeout(30_000) });
          const payload = JSON.parse(await res.text()) as Record<string, unknown>;
          const d = (payload.data ?? payload) as Record<string, unknown>;
          const num = (x: unknown) => { const n = Number(x); return Number.isFinite(n) ? n : null; };
          const str = (x: unknown) => (typeof x === "string" && x.trim() ? x.trim() : null);
          const lat = num(d.lat ?? d.latitude);
          const lon = num(d.lon ?? d.longitude);
          const observedAt = str(d.last_position_UTC) ?? (num(d.last_position_epoch) ? new Date(num(d.last_position_epoch)! * 1000).toISOString() : null) ?? new Date().toISOString();
          if (lat == null || lon == null) {
            out.push({ imo, position: dbRow ?? null, source: dbRow ? "db_stale" : "none", note: `live probe returned no fix (${res.status})` });
            continue;
          }
          const fix = { imo, lat, lon, draught_m: num(d.draught ?? d.draught_m), destination_text: str(d.destination), speed_kn: num(d.speed ?? d.sog), nav_status: str(d.nav_status), observed_at: observedAt };
          // the write-back: stub first (the FK), then the position — exactly
          // the sweep's own order
          const { data: exists } = await db.from("vessels").select("imo").eq("imo", imo).maybeSingle();
          if (!exists) {
            await db.from("vessels").insert({ imo, name: str(d.name) ?? `imo ${imo}`, vessel_class: null, dwt: num(d.deadweight), identity_kind: "imo", identity_confidence: "ais_discovered", updated_at: new Date().toISOString() });
          }
          await db.from("vessel_positions").upsert({ imo, ts: observedAt, geo: `(${lon},${lat})`, lat, lon, observed_at: observedAt, source: "ais_probed:mcp", ...(fix.draught_m != null ? { draught_m: fix.draught_m } : {}), ...(fix.destination_text != null ? { destination_text: fix.destination_text } : {}) }, { onConflict: "imo,ts" });
          out.push({ imo, position: fix, source: "live_probe", wrote_back: true, ...(dbRow ? { prior_db_age_hours: Math.round(ageH * 10) / 10 } : {}) });
        } catch (e) {
          out.push({ imo, position: dbRow ?? null, source: dbRow ? "db_stale" : "none", note: `live probe failed: ${(e as Error).message.slice(0, 120)}` });
        }
      }
      return { body: { positions: out, basis: "DB fresh (≤24h) wins; stale/missing → live vessel_pro probe, written back so the tracker can watch (1 vendor credit per probed hull, desk-explicit)" }, status: 200 };
    }

    /* ── the logged escape hatch ── */    case "query_readonly": {
      const table = String(p.table ?? "");
      if (!/^[a-z_][a-z0-9_]*$/i.test(table)) return { body: { error: "table must be a plain identifier" }, status: 400 };
      const Filter = z.object({
        op: z.enum(["eq", "neq", "gt", "gte", "lt", "lte", "is", "in", "like", "ilike"]),
        column: z.string().regex(/^[a-z_][a-z0-9_.]*$/i),
        value: z.unknown(),
      });
      const filters = z.array(Filter).max(12).parse(p.filters ?? []);
      const limit = Math.min(Number(p.limit) || 50, 100);
      const columns = typeof p.columns === "string" && /^[a-z0-9_,.*\s]+$/i.test(p.columns) ? p.columns : "*";
      await appendAuditLog(db, "mcp.query_readonly", {
        table,
        filters: filters.map((f) => `${f.op} ${f.column}`),
        limit,
        tenant_id: tenantId ?? null,
      }).catch(() => {});
      let q = db.from(table).select(columns).limit(limit);
      if (tenantId) q = q.eq("tenant_id", tenantId);
      for (const f of filters) {
        const v = f.value;
        switch (f.op) {
          case "eq": q = q.eq(f.column, v as string | number | boolean); break;
          case "neq": q = q.neq(f.column, v as string | number | boolean); break;
          case "gt": q = q.gt(f.column, v as string | number); break;
          case "gte": q = q.gte(f.column, v as string | number); break;
          case "lt": q = q.lt(f.column, v as string | number); break;
          case "lte": q = q.lte(f.column, v as string | number); break;
          case "is": q = q.is(f.column, v as boolean | null); break;
          case "in": q = q.in(f.column, (Array.isArray(v) ? v : String(v).split(",")) as (string | number)[]); break;
          case "like": q = q.like(f.column, String(v)); break;
          case "ilike": q = q.ilike(f.column, String(v)); break;
        }
      }
      const { data, error } = await q;
      if (error) return { body: { error: error.message, table, note: "PostgREST error verbatim" }, status: 400 };
      return { body: { rows: data ?? [], count: (data ?? []).length, limit, note: "logged escape hatch — every use flags a missing typed read" }, status: 200 };
    }
    default:
      return {
        body: {
          error: `unknown action ${action}`,
          actions: [
            "lane_trigger", "lane_status", "orders", "matching_runs", "declared_opens", "vessel_graph", "contact_lookup",
            "reachability", "worker_health", "spend_readout", "outbound_queue", "queue_message", "cancel_message",
            "cancel_campaign", "cancel_order", "list_queue", "register_order", "match_opens", "upsert_contact", "upsert_company",
            "record_declared_open", "set_candidate_outcome", "attach_note", "estimate_voyage", "render_calc",
            "list_recent_inbound", "read_thread", "search_messages", "sync_source", "resolve_thread", "query_readonly",
            "vessel_position", "resolve_loop", "loop_status", "loop_wake",
          ],
        },
        status: 400,
      };
  }
}
