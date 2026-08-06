import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { secretEquals } from "@/lib/secret-compare";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";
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
import { REVIEW_BUFFER_MINUTES, checkReintroduction, isOwnIdentity, waShadowSuggested } from "@/lib/mcp/rules";

export const runtime = "nodejs";
export const maxDuration = 300;

/**
 * POST /api/mcp — X42.17: the Navore MCP's typed backend. ONE dispatch route
 * (zod per action, x-ingest-secret gated, service-role reads with EXPLICIT
 * tenant scoping, every action on the audit ledger). The MCP stdio server
 * (tools/mcp/server.ts) is a thin client of this route — no raw SQL, no
 * curl. X42.8-compliant: where a read had no endpoint, this IS the minimal
 * typed read endpoint; nothing here opens a new lane.
 */

const Tenant = z.string().uuid();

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
};

/** Pacing (X42.17a): sequential tonnage-lane runs, a single drain loop. */
const PACE_TONNAGE_LANE_MS = 10 * 60_000;
const PACE_EXTRACT_DRAIN_MS = 5 * 60_000;
const DISPATCH_CONFIRM_MS = 5_000;

type Ctx = { db: ReturnType<typeof supabaseAdmin>; origin: string; secret: string };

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

export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const origin = process.env.APP_ORIGIN ?? req.nextUrl.origin;

  const Body = z.object({ action: z.string().min(1), tenant_id: Tenant.optional(), params: z.record(z.string(), z.unknown()).optional() });
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "invalid input", issues: parsed.error.issues.slice(0, 6) }, { status: 400 });
  const { action, tenant_id: tenantId } = parsed.data;
  const params = parsed.data.params ?? {};

  const db = supabaseAdmin();
  const ctx: Ctx = { db, origin, secret };
  await appendAuditLog(db, `mcp.${action}`, { tenant_id: tenantId ?? null, params_keys: Object.keys(params) }).catch(() => {});

  try {
    const out = await dispatch(ctx, action, tenantId ?? null, params);
    return NextResponse.json(out.body, { status: out.status });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message, action }, { status: 500 });
  }
}

async function dispatch(ctx: Ctx, action: string, tenantId: string | null, p: Record<string, unknown>): Promise<{ body: unknown; status: number }> {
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
      const fired = await fireWorker(ctx, path, (p.body as Record<string, unknown>) ?? {});
      return { body: { lane, ...fired }, status: fired.dispatched ? 200 : 502 };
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
      const { data: runs, error } = await db.from("matching_runs").select("*").eq("tenant_id", t).order("created_at", { ascending: false }).limit(Math.min(Number(p.limit) || 10, 50));
      if (error) throw new Error(`matching_runs: ${error.message}`);
      const runIds = (runs ?? []).map((r) => r.id);
      let candidates: unknown[] = [];
      if (runIds.length) {
        const { data: cands, error: cErr } = await db.from("matching_candidates").select("*").eq("tenant_id", t).in("run_id", runIds).limit(300);
        if (cErr) throw new Error(`matching_candidates: ${cErr.message}`);
        candidates = cands ?? [];
      }
      return { body: { runs: runs ?? [], candidates }, status: 200 };
    }
    case "declared_opens": {
      const t = needTenant();
      const { data, error } = await db.from("declared_opens").select("*").eq("tenant_id", t).limit(Math.min(Number(p.limit) || 100, 300));
      if (error) throw new Error(`declared_opens: ${error.message}`);
      const rows = data ?? [];
      if (!p.valid_only) return { body: { opens: rows }, status: 200 };
      const now = Date.now();
      const valid = rows.filter((r) => {
        const end = Date.parse(String((r as Record<string, unknown>).open_date_to ?? (r as Record<string, unknown>).open_to ?? ""));
        if (!Number.isFinite(end)) return true; // no parseable end — the volatility-decay class, never expired early
        return end + 3 * 86_400_000 > now; // X42.4: last date + 3 days
      });
      return { body: { opens: valid, filtered: rows.length - valid.length }, status: 200 };
    }
    case "vessel_graph": {
      const t = needTenant();
      let q = db.from("vessel_contacts").select("*").eq("tenant_id", t).gt("sign", 0).order("last_seen_at", { ascending: false }).limit(Math.min(Number(p.limit) || 100, 300));
      if (p.imo) q = q.eq("imo", Number(p.imo));
      if (p.name) q = q.ilike("vessel_name", String(p.name));
      const { data, error } = await q;
      if (error) throw new Error(`vessel_contacts: ${error.message}`);
      return { body: { links: data ?? [] }, status: 200 };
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
        channel: z.enum(["email", "whatsapp"]),
        recipient: z.string().min(3),
        subject: z.string().optional(),
        body: z.string().min(1),
        send_after: z.string().optional(), // ISO — default the review buffer
        force_reason: z.string().optional(),
      });
      const q = Q.parse(p);
      // desk rule 1: the own-identities blocklist, hard-refused
      if (isOwnIdentity(q.recipient)) {
        return { body: { refused: true, reason: "recipient is one of the desk's own identities (blocklist, hard rule)" }, status: 200 };
      }
      // desk rule 2: no-reintroduction — thread history by channel
      const digits = q.recipient.replace(/[^\d]/g, "");
      const { data: msgs } = await db.from("messages").select("id").eq("tenant_id", t).ilike("sender", q.recipient.includes("@") ? q.recipient : `%${digits}`).limit(5);
      const rein = checkReintroduction((msgs ?? []).length, q.force_reason ?? null);
      if (!rein.ok) return { body: { refused: true, reason: rein.reason }, status: 200 };
      // desk rule 3: the WA shadow suggestion when the contact holds a number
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
      const sendAfter = q.send_after ?? new Date(Date.now() + REVIEW_BUFFER_MINUTES * 60_000).toISOString();
      const { data: created, error } = await db.from("outreach_log").insert({
        tenant_id: t,
        counterparty_id: q.company_id ?? null,
        contact_id: q.contact_id ?? null,
        imo: q.imo ?? null,
        status: "pending_approval",
        meta: {
          draft: { subject: q.subject ?? "", text: q.body },
          channel: q.channel,
          to: q.recipient,
          send_after: sendAfter,
          source: "mcp_desk",
          ...(q.campaign ? { campaign: q.campaign } : {}),
          wa_shadow_suggested: shadow,
        },
      }).select("id").single();
      if (error) throw new Error(`queue_message: ${error.message}`);
      return { body: { queued: true, id: created.id, send_after: sendAfter, status: "pending_approval", wa_shadow_suggested: shadow, note: "nothing sends that is not approved by a human (F5) — the review buffer is on the row" }, status: 200 };
    }
    case "cancel_message": {
      const t = needTenant();
      const id = String(p.id ?? "");
      const { data, error } = await db.from("outreach_log").update({ status: "cancelled" }).eq("id", id).eq("tenant_id", t).in("status", ["pending_approval", "approved", "expired"]).select("id");
      if (error) throw new Error(`cancel_message: ${error.message}`);
      return { body: { cancelled: (data ?? []).length > 0 }, status: 200 };
    }
    case "cancel_campaign": {
      const t = needTenant();
      const campaign = String(p.campaign ?? "");
      if (!campaign) return { body: { error: "campaign required" }, status: 400 };
      const { data, error } = await db.from("outreach_log").update({ status: "cancelled" }).eq("tenant_id", t).in("status", ["pending_approval", "approved"]).eq("meta->>campaign", campaign).select("id");
      if (error) throw new Error(`cancel_campaign: ${error.message}`);
      return { body: { cancelled: (data ?? []).length }, status: 200 };
    }
    case "list_queue": {
      const t = needTenant();
      const { data, error } = await db.from("outreach_log").select("id, status, imo, counterparty_id, created_at, meta").eq("tenant_id", t).in("status", ["pending_approval", "approved", "sending"]).order("created_at", { ascending: false }).limit(100);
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
      });
      const q = Q.parse(p);
      // port resolution BUILT IN: free text → UN/LOCODE, validated against
      // BOTH the routing artifact (matchPortCode) and the ports table (the
      // FK). An unresolved text stays null + named, never a guessed code.
      const resolvePort = async (text: string | undefined) => {
        if (!text) return { code: null as string | null, note: null as string | null };
        const code = matchPortCode(text);
        if (!code) return { code: null, note: `"${text}" did not resolve to a routable port — carried as free text, never a guess` };
        const { data: portRow } = await db.from("ports").select("unlocode").eq("unlocode", code).maybeSingle();
        if (!portRow) return { code: null, note: `"${text}" → ${code} in the artifact but ABSENT from the ports table — carried as free text, the FK stays clean` };
        return { code, note: null };
      };
      const load = await resolvePort(q.load_text);
      const disch = await resolvePort(q.disch_text);
      const { data: created, error } = await db.from("cargo_orders").insert({
        tenant_id: t,
        stem_qty: q.qty_mt != null ? Math.round(q.qty_mt) : null,
        laycan_from: q.laycan_from ?? null,
        laycan_to: q.laycan_to ?? null,
        load_port: load.code,
        disch_port: disch.code,
        terms: {
          source: "mcp_desk",
          raw: q.terms_text,
          cargo: q.cargo ?? null,
          qty_max_mt: q.qty_max_mt ?? null,
          load_text: q.load_text ?? null,
          disch_text: q.disch_text ?? null,
          comm_total_pct: q.comm_total_pct ?? null,
        },
        status: "active",
      }).select("id").single();
      if (error) throw new Error(`register_order: ${error.message}`);
      return { body: { id: created.id, status: "active", load_port: load.code, disch_port: disch.code, notes: [load.note, disch.note].filter(Boolean) }, status: 200 };
    }
    case "match_opens": {
      const t = needTenant();
      const dwt = Number(p.dwt) || null;
      const loadText = String(p.load_text ?? "").toLowerCase();
      const { data: opens, error } = await db.from("declared_opens").select("*").eq("tenant_id", t).limit(300);
      if (error) throw new Error(`match_opens: ${error.message}`);
      const now = Date.now();
      const scored = (opens ?? []).map((r) => {
        const row = r as Record<string, unknown>;
        const oDwt = Number(row.dwt) || null;
        const band = dwt && oDwt ? Math.abs(oDwt - dwt) / dwt <= 0.15 : null;
        const end = Date.parse(String(row.open_date_to ?? row.open_to ?? ""));
        const valid = !Number.isFinite(end) || end + 3 * 86_400_000 > now;
        const area = `${row.open_port ?? ""} ${row.open_area ?? ""}`.toLowerCase();
        const areaMatch = loadText ? area.includes(loadText) || loadText.includes(area.trim()) : null;
        return { ...row, band_ok: band, valid_now: valid, area_match: areaMatch };
      }).filter((r) => r.valid_now && [r.band_ok, r.area_match].every((v) => v !== false));
      return { body: { matches: scored, basis: "band ±15% + area text + X42.4 validity (last date + 3d)" }, status: 200 };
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
      // book-first by channel — an existing contact merges, never duplicates
      const { data: contacts } = await db.from("contacts").select("id, channel_ids").eq("tenant_id", t).limit(3000);
      const existing = (contacts ?? []).find((c) => {
        const ids = (c.channel_ids ?? {}) as { email?: (string | { v: string })[]; wa?: (string | { v: string })[] };
        return (email && (ids.email ?? []).some((e) => String(typeof e === "string" ? e : e.v).trim().toLowerCase() === email)) ||
          (digits && digits.length >= 7 && (ids.wa ?? []).some((e) => String(typeof e === "string" ? e : e.v).replace(/[^\d]/g, "") === digits));
      });
      if (existing) {
        const ids = (existing.channel_ids ?? {}) as { email?: unknown[]; wa?: unknown[]; tg?: unknown[] };
        const wa = [...(ids.wa ?? [])];
        const em = [...(ids.email ?? [])];
        const waDigits = new Set(wa.map((e) => String(typeof e === "string" ? e : (e as { v?: unknown }).v).replace(/[^\d]/g, "")));
        const emKeys = new Set(em.map((e) => String(typeof e === "string" ? e : (e as { v?: unknown }).v).trim().toLowerCase()));
        let changed = false;
        if (email && !emKeys.has(email)) { em.push({ v: email, source: "mcp_desk" }); changed = true; }
        if (digits && digits.length >= 7 && !waDigits.has(digits)) { wa.push({ v: q.phone, source: "mcp_desk" }); changed = true; }
        const fill: Record<string, unknown> = {};
        if (changed) fill.channel_ids = { ...ids, wa, email: em };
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
          email: email ? [{ v: email, source: "mcp_desk" }] : [],
          wa: digits && digits.length >= 7 ? [{ v: q.phone, source: "mcp_desk" }] : [],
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
async function runEstimateFromParams(p: Record<string, unknown>): Promise<{ out: ReturnType<typeof estimate>; assumed: string[] }> {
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
      const { out, assumed } = await runEstimateFromParams(p);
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

    /* ── the logged escape hatch ── */
    case "query_readonly": {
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
            "cancel_campaign", "list_queue", "register_order", "match_opens", "upsert_contact", "upsert_company",
            "record_declared_open", "set_candidate_outcome", "attach_note", "estimate_voyage", "render_calc",
            "list_recent_inbound", "read_thread", "search_messages", "sync_source", "resolve_thread", "query_readonly",
          ],
        },
        status: 400,
      };
  }
}
