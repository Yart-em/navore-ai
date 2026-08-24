/**
 * X42.17 — the Navore MCP tool registry, shared by BOTH transports: the stdio
 * server (tools/mcp/server.ts, local sessions) and the remote HTTP endpoint
 * (app/api/mcp/http/route.ts, Claude Desktop's remote-connector UI). One
 * registry, one source — a tool that exists on one transport exists on both.
 */

import { z } from "zod";

export type ToolSpec = {
  description: string;
  /** true when the route action needs tenant_id */
  tenant: boolean;
  params: Record<string, z.ZodTypeAny>;
};

export const tid = z.string().uuid().describe("tenant UUID (the desk's workspace)");
const limit = z.number().int().positive().max(300).optional().describe("row cap (server clamps further)");

/** The tool surface — 1:1 with the /api/mcp action names. */
export const MCP_TOOLS: Record<string, ToolSpec> = {
  /* (a) lanes — 1:1 with the worker endpoints, pacing embedded */
  lane_trigger: {
    tenant: false,
    description: "Fire a worker lane by name (connect-cascade, mine-mailbox, extract, extract-thread, graph-update, counterparty-resolve, vessel-find, operator-ladder, enrich-contacts, tonnage-lane, sanctions, ais, backfill, email-sync, email-repair). Pacing rules are enforced server-side: a lane inside its pacing window is REFUSED — wait it out, the ceiling is the provider not the invocation count.",
    params: { lane: z.string().describe("lane name"), body: z.record(z.string(), z.unknown()).optional().describe("extra POST body for the worker") },
  },
  lane_status: {
    tenant: false,
    description: "Recent worker_runs — who ran, when, ok, rows, errors. Optionally one worker.",
    params: { worker: z.string().optional() },
  },

  /* (a2) X51 — the resolution loop: the reasoning seat as the resolution path */
  resolve_loop: {
    tenant: true,
    description:
      "Resolve a cargo order through the REASONING LOOP (X51): the seat plans, commissions instruments, sees every outcome with the full accumulated context, and decides again — repeat, add calls, advance, park or compose. " +
      "Geometry is chosen per laycan shape (spot = the POL isochrone; a forward laycan circles the DISCHARGE basins for laden hulls whose free date lands in the window). Slow work parks on a timer or a worker event and resumes itself. " +
      "Bounds are budgets, not step counts: a ceiling PARKS the run for your approval, it never fails it. Watch it with loop_status.",
    params: {
      order_id: z.string().uuid().optional().describe("the cargo order to resolve"),
      thread_id: z.string().uuid().optional().describe("an existing desk thread to narrate into; one is created when omitted"),
      goal: z.string().optional().describe("override the goal line — defaults to the order's own terms"),
      seat: z.enum(["shipowner", "charterer"]).optional(),
      budget_vendor_calls: z.number().int().positive().optional().describe("vendor-call ceiling for this run"),
      budget_tokens: z.number().int().positive().optional(),
    },
  },
  loop_status: {
    tenant: true,
    description:
      "Watch a resolution loop: with loop_id, the run's whole feed — one broker line per step, re-runs and errors included (X51.4) — plus its budgets, spend and park state. Without one, the desk's recent loops.",
    params: {
      loop_id: z.string().uuid().optional(),
      order_id: z.string().uuid().optional(),
      status: z.enum(["running", "parked", "done", "failed"]).optional(),
      limit,
    },
  },
  loop_wake: {
    tenant: true,
    description:
      "Wake parked loops: name an event (the worker completion they parked on) to wake those waiting on it, or call bare to run the due-timer sweep. Use `desk_raise` after raising a budget ceiling on a budget-parked run.",
    params: { event: z.string().optional(), ref: z.string().optional().describe("narrows the event to one subject — an order id, an imo, a batch id") },
  },

  /* (b) typed reads */
  orders: {
    tenant: true,
    description: "The tenant's cargo orders (X42.9 fields: qty, sf, laycan, ports, terms, status), newest laycan first.",
    params: { status: z.string().optional(), limit },
  },
  matching_runs: {
    tenant: true,
    description: "Recent matching runs with their candidates (resolution + contact state on the row).",
    params: { limit },
  },
  declared_opens: {
    tenant: true,
    description:
      "Declared vessel opens. The X42.4/X42.21d validity window (declared end + 3d, else heard + 10d decay — X55.7's one shared rule) applies by DEFAULT and each row carries its verdict; include_expired returns the expired history too. valid_only is accepted but now redundant.",
    params: { valid_only: z.boolean().optional(), include_expired: z.boolean().optional(), limit },
  },
  vessel_graph: {
    tenant: true,
    description: "The vessel↔contact graph (positive-sign links), newest sightings first. Filter by imo or vessel name.",
    params: { imo: z.number().int().positive().optional(), name: z.string().optional(), limit },
  },
  contact_lookup: {
    tenant: true,
    description: "Who is this channel? — email or phone (digit-normalized) → contact(s) + their companies.",
    params: { channel: z.string().min(3).describe("email address or phone number") },
  },
  reachability: {
    tenant: true,
    description: "Reachability ladder for one IMO: direct_owner → via_broker → registry_only, best route first.",
    params: { imo: z.number().int().positive() },
  },
  worker_health: {
    tenant: false,
    description: "Cross-worker health readout (last 50 runs across all lanes).",
    params: {},
  },
  spend_readout: {
    tenant: true,
    description: "Enrichment spend: vendor-submitted vs screened-out totals + recent adjudication batches.",
    params: {},
  },
  outbound_queue: {
    tenant: true,
    description: "The outreach queue (any status; filter with status). Drafts ride meta.",
    params: { status: z.string().optional(), limit },
  },

  /* (c) outbound — desk rules IN the tool */
  queue_message: {
    tenant: true,
    description:
      "Queue an outbound draft for HUMAN approval — nothing sends that a human did not approve (F5). " +
      "Desk rules enforced: the own-identities blocklist hard-refuses the desk's own numbers/addresses; " +
      "a recipient with thread history is refused unless force_reason names why this is not a re-introduction; " +
      "the suppression list and the F5 guardrails (cooldown, duplicate, group one-approach per stem) run at queue time — a refusal lands as a named blocked row; " +
      "send_after defaults to the 30-minute review buffer; an email to a contact holding a WhatsApp number carries the WA-shadow suggestion. " +
      "The channel is honored at send time or refused loudly — a WhatsApp draft never goes out by email (X55.11).",
    params: {
      contact_id: z.string().uuid().optional(),
      company_id: z.string().uuid().optional(),
      imo: z.number().int().positive().optional(),
      campaign: z.string().optional(),
      cargo_order_id: z.string().uuid().optional().describe("the stem this approach belongs to — the X48 group one-approach gate keys on it"),
      channel: z.enum(["email", "whatsapp"]),
      recipient: z.string().min(3).describe("email address or E.164 phone"),
      subject: z.string().optional(),
      body: z.string().min(1),
      send_after: z.string().optional().describe("ISO time; default now + 30min review buffer"),
      force_reason: z.string().optional().describe("why this is NOT a re-introduction (≥8 chars) — required when the recipient has thread history"),
    },
  },
  cancel_message: {
    tenant: true,
    description: "Cancel one queued/approved outreach row by id.",
    params: { id: z.string().uuid() },
  },
  cancel_campaign: {
    tenant: true,
    description: "Cancel every pending/approved row of one campaign.",
    params: { campaign: z.string().min(1) },
  },
  cancel_order: {
    tenant: true,
    description:
      "Cancel an active/heard cargo order (X42.9 lifecycle). Closes the order's open lane intents (the watchdog stops resurrecting its chain) and drops it out of the sweep lifecycle; bought AIS stays bought. " +
      "A fixed stem refuses — that is a commercial fact. Idempotent; the reason rides the order row.",
    params: {
      order_id: z.string().uuid().describe("the cargo order to cancel"),
      reason: z.string().min(3).describe("why — carried on the row, never anonymous"),
    },
  },
  list_queue: {
    tenant: true,
    description: "What is waiting on a human RIGHT NOW (proposed / approved / sending; pending_approval is the pre-X55.11 stranded state, drained by the outreach-queue-repair pass).",
    params: {},
  },

  /* (e) order entry */
  register_order: {
    tenant: true,
    description:
      "Register a cargo order from desk terms. Port resolution is built in: free text → UN/LOCODE validated against BOTH the routing artifact and the ports table; " +
      "an unresolved port stays null + named, never a guessed code.",
    params: {
      terms_text: z.string().min(3).describe("the verbatim terms line"),
      cargo: z.string().optional(),
      qty_mt: z.number().positive().optional(),
      qty_max_mt: z.number().positive().optional(),
      load_text: z.string().optional(),
      disch_text: z.string().optional(),
      laycan_from: z.string().optional(),
      laycan_to: z.string().optional(),
      comm_total_pct: z.number().optional(),
      vessel_class: z.string().optional().describe("the reachability circle's speed basis"),
      dwt_min: z.number().positive().optional().describe("X42.21a: a vessel-size order's band floor — wins over stem derivation"),
      dwt_max: z.number().positive().optional().describe("the band cap — register '38,000-45,000 DWT' as dwt_min 38000 + dwt_max 45000"),
      gear_required: z.boolean().optional(),
      max_age_years: z.number().int().positive().optional(),
      sender_role: z.string().optional(),
      comm_adcom_pct: z.number().optional(),
    },
  },
  match_opens: {
    tenant: true,
    description:
      "Screen open tonnage against a spec: dwt band ±15%, geographic open-area gate (port/range/country, 250nm coastal), X42.4 validity. " +
      "X55.6: a thin read over declared opens ∪ released market tonnage — the tonnage_search planes — no matching lane of its own.",
    params: { dwt: z.number().positive().optional(), load_text: z.string().optional().describe("load area/port text to match against open area") },
  },

  /* (f) desk writes — provenance-carrying */
  upsert_contact: {
    tenant: true,
    description: "Book-first contact upsert: an existing contact merges channels, never duplicates. Own identities are refused. The desk entering it IS the human confirmation.",
    params: {
      name: z.string().optional(),
      title: z.string().optional(),
      company: z.string().optional(),
      company_imo: z.number().int().positive().optional(),
      email: z.string().optional(),
      phone: z.string().optional(),
    },
  },
  upsert_company: {
    tenant: true,
    description: "Attach-or-create a company by name (+IMO/domain when known).",
    params: {
      name: z.string().min(2),
      company_imo: z.number().int().positive().optional(),
      country: z.string().optional(),
      domain: z.string().optional(),
      role: z.string().optional().describe("owner | operator | charterer | broker | ..."),
    },
  },
  record_declared_open: {
    tenant: true,
    description: "Record a heard vessel opening. X42.1 last-write-wins per (vessel_name, dwt): an older hearing never overwrites a newer one.",
    params: {
      vessel_name: z.string().min(2),
      dwt: z.number().positive().optional(),
      open_text: z.string().optional().describe("open port/area, free text"),
      open_date_from: z.string().optional(),
      open_date_to: z.string().optional(),
      heard_at: z.string().optional().describe("ISO; default now"),
    },
  },
  set_candidate_outcome: {
    tenant: true,
    description: "The engine's feedback loop: mark a matching candidate proposed / pursued / fixed / ignored.",
    params: { candidate_id: z.string().min(1), outcome: z.enum(["proposed", "pursued", "fixed", "ignored"]) },
  },
  attach_note: {
    tenant: true,
    description: "Attach a relationship note to a company and/or contact (derivation: mcp_desk_session).",
    params: { company_id: z.string().uuid().optional(), contact_id: z.string().uuid().optional(), text: z.string().min(1) },
  },

  /* (g) voyage estimate + server-side PDF */
  estimate_voyage: {
    tenant: false,
    description:
      "Full voyage estimate via voyage-v2 — the SAME engine as the estimate card. " +
      "Simple form: load_port/disch_port/qty_mt (+vessel_class, dwt, open_port, rate_value). Full form: pass `input` (a complete EstimateInput) and, " +
      "when fx_ccy ≠ USD, a dated `fx` rate — a missing rate is a hard error, never an invented one. No rate given → the output is the BREAKEVEN, honestly.",
    params: {
      vessel_class: z.string().optional(),
      dwt: z.number().positive().optional(),
      load_port: z.string().optional(),
      disch_port: z.string().optional(),
      qty_mt: z.number().positive().optional(),
      open_port: z.string().optional(),
      rate_value: z.number().positive().optional(),
      input: z.record(z.string(), z.unknown()).optional().describe("a complete EstimateInput (advanced)"),
      fx: z.record(z.string(), z.unknown()).optional().describe("dated FX rate {from_ccy,to_ccy,rate,date,source} — required when input.fx_ccy ≠ USD"),
    },
  },
  render_calc: {
    tenant: false,
    description: "The estimate as a server-rendered PDF (base64) — kills the desk's headless-Chrome hand step. Same inputs as estimate_voyage, plus optional revision label.",
    params: {
      vessel_class: z.string().optional(),
      dwt: z.number().positive().optional(),
      load_port: z.string().optional(),
      disch_port: z.string().optional(),
      qty_mt: z.number().positive().optional(),
      open_port: z.string().optional(),
      rate_value: z.number().positive().optional(),
      input: z.record(z.string(), z.unknown()).optional(),
      fx: z.record(z.string(), z.unknown()).optional(),
      revision: z.string().optional(),
    },
  },

  /* (h) source freshness — the reply-sweep half of desk work */
  list_recent_inbound: {
    tenant: true,
    description: "Recent inbound messages, METADATA only (bodies live in R2 — read_thread fetches them).",
    params: { limit },
  },
  read_thread: {
    tenant: true,
    description: "One thread with bodies (bounded: last 20 messages, bodies ≤3000 chars each).",
    params: { thread_ref: z.string().min(1) },
  },
  search_messages: {
    tenant: true,
    description: "Search messages by sender and/or thread_ref. v1 does NOT search message content (needs an fts index, not built).",
    params: { sender: z.string().optional(), thread_ref: z.string().optional(), limit },
  },
  sync_source: {
    tenant: false,
    description: "Backfill one channel account NOW (Unipile history → same ingest path as live). Fires its own connect cascade (mine → extract → graph → resolve).",
    params: {
      account_id: z.string().min(1),
      since_days: z.number().min(1).max(730).optional(),
      max_pages: z.number().min(1).max(200).optional(),
    },
  },
  resolve_thread: {
    tenant: true,
    description: "Thread-targeted mine+extract NOW, bounded spend: the thread's unprocessed inbound messages go through the real claim→process path immediately. Bypasses the X28.5 sender gate BY DESIGN (a human named the thread).",
    params: { thread_ref: z.string().min(1), limit: z.number().int().positive().max(50).optional() },
  },

  /* the logged escape hatch */
  vessel_position: {
    tenant: false,
    description:
      "Where is she NOW — latest position per IMO (≤10). A fresh DB fix (≤24h) wins; a stale or missing one is bought live " +
      "(vessel_pro, 1 vendor credit per hull) and WRITTEN BACK so the tracker can watch her. live:true forces the probe.",
    params: {
      imo: z.number().int().positive().optional(),
      imos: z.array(z.number().int().positive()).max(10).optional(),
      live: z.boolean().optional(),
    },
  },

  /* the logged escape hatch */
  query_readonly: {
    tenant: false,
    description:
      "READ-ONLY escape hatch: a PostgREST-built SELECT with a filter whitelist (eq,neq,gt,gte,lt,lte,is,in,like,ilike), limit capped at 100, " +
      "tenant_id applied when provided. Every call is audit-logged — needing this flags a missing typed read. SELECT only; there is no write path here.",
    params: {
      table: z.string().regex(/^[a-z_][a-z0-9_]*$/i),
      columns: z.string().optional().describe("PostgREST select list, default *"),
      filters: z.array(z.object({ op: z.enum(["eq", "neq", "gt", "gte", "lt", "lte", "is", "in", "like", "ilike"]), column: z.string(), value: z.unknown() })).max(12).optional(),
      limit: z.number().int().positive().max(100).optional(),
      tenant_id: z.string().uuid().optional(),
    },
  },
};
