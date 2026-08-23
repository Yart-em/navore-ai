/**
 * X54 — the vessel catalog read model: every hull we know, and for each one
 * the answer to "who can I call about a ship like this" — is there a contact
 * lane at all, is it OWNER-direct or via-BROKER, and did anyone on that lane
 * ever actually ANSWER us. The contact graph, made browsable.
 *
 * The read-path rules this module carries (X54.3):
 *  - NO new tables, no writers, no cron. Base rows are the shared registry
 *    (`vessels`) plus the MMSI stub lane (`vessel_mmsi_stubs`, X13.2) — stubs
 *    carry their PERMANENT `identity_confidence` flag and are never laundered
 *    into registry-confirmed rows.
 *  - Keyset pagination (X47.0b): vessels walk `imo ASC`, then the stub lane
 *    walks `mmsi ASC`; the cursor names the phase. No OFFSET, no row cap.
 *  - Filters push down to SQL (X54.2): the DWT band rides the vessels/stubs
 *    queries; the lane/response filters resolve to IMO sets from the tenant's
 *    own graph (vessel_contacts/contacts/outreach_log — SQL reads, batched)
 *    and constrain the hull query with in/not-in — no client-side sieving of
 *    a capped window.
 *  - Lane honesty (X42.33e, verbatim): a lane is `direct` only with a
 *    non-null contact AND a sendable channel (contactSendable, lanes.ts — the
 *    one definition). A company link with no reachable person renders as
 *    `company_known` — visibly weaker. `registry_only` is registry knowledge,
 *    NOT access (X32): it renders "registry name only, NO lane", shows no
 *    phone/email, and counts as no-lane in the funnel.
 *  - The pick reads the GROUP (X48): the family resolution below is
 *    groupContactSurface's three-read pattern lifted to page scope; the pick
 *    itself is pickGroupContact/groupContactRank verbatim — named+mobile+email
 *    > named+email > named+WA-only > role mailbox. Never reimplemented here.
 *  - The one-approach-per-group display rides the guardrail itself
 *    (evaluateGuardrails, rule 4b) — a sister company with a live approach on
 *    a stem is named on the row with the guardrail's own reason.
 *  - Sanctions render from the CACHED column; the catalog never triggers
 *    screening (X42.35a — screening fires at outreach moment, fail-closed).
 *  - Response state (X37): best `reply_status` on the lane, evidence quote
 *    (confirmation_evidence) one click away. The receipt rollup shows only
 *    when message_receipts has rows for the lane; when it does not,
 *    "contacted, no reply" cannot distinguish undelivered from ignored and
 *    the row SAYS so (X54.4).
 *  - Every PostgREST read captures `error` and THROWS (X47.0a) — the route
 *    turns that into a loud 500.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { ACCESS_ORDER, contactSendable } from "@/lib/engine/matching/lanes";
import {
  GROUP_RANK_LABELS,
  pickGroupContact,
  type GroupContactCandidate,
} from "@/lib/companies/groups";
import { evaluateGuardrails } from "@/lib/outreach/guardrails";

export const CATALOG_DEFAULT_LIMIT = 50;
export const CATALOG_MAX_LIMIT = 200;

/** The tenant graph is read whole (it is the desk's OWN book — bounded), but
 *  never silently: hitting the cap is stated on the funnel, not hidden. */
export const CATALOG_EDGE_LIMIT = 10000;

/** X39.2/X42.15: a registry read older than this is LABELLED stale, not
 *  trusted — mirrors the guardrails' LINK_FRESH_DAYS window. */
export const OWNERSHIP_STALE_DAYS = 365;

/* ── filters ── */

export type LaneKind = "direct_owner" | "via_broker" | "company_known" | "registry_only" | "none";
export type LaneFilter = "any" | "has_lane" | "no_lane" | "direct_owner" | "via_broker" | "company_known" | "registry_only";
export type ResponseFilter = "any" | "replied" | "contacted_no_reply" | "never_approached";
export type ResponseState = "confirmed" | "redirected" | "pending" | "unresponsive" | "wrong_contact" | "none";

export const LANE_FILTERS: LaneFilter[] = ["any", "has_lane", "no_lane", "direct_owner", "via_broker", "company_known", "registry_only"];
export const RESPONSE_FILTERS: ResponseFilter[] = ["any", "replied", "contacted_no_reply", "never_approached"];

export interface CatalogFilters {
  dwtMin: number | null;
  dwtMax: number | null;
  /** X54.2/X2.1: null-DWT hulls are a named, togglable bucket — never
   *  silently dropped. Default TRUE. */
  includeDwtUnknown: boolean;
  lane: LaneFilter;
  response: ResponseFilter;
}

export const DEFAULT_CATALOG_FILTERS: CatalogFilters = {
  dwtMin: null, dwtMax: null, includeDwtUnknown: true, lane: "any", response: "any",
};

/** Does a hull with this DWT sit in the band the filters describe? Mirrors
 *  the SQL the page query emits — both must move together or the funnel lies
 *  about the rows. */
export function dwtInBand(dwt: number | null, f: CatalogFilters): boolean {
  if (dwt == null || !Number.isFinite(dwt)) return f.includeDwtUnknown;
  if (f.dwtMin != null && dwt < f.dwtMin) return false;
  if (f.dwtMax != null && dwt > f.dwtMax) return false;
  return true;
}

/* ── keyset cursor (X47.0b) — two phases: vessels by imo, then stubs by mmsi ── */

export interface CatalogCursor {
  /** vessel-phase resume point (exclusive). */
  imo?: number;
  /** stub-phase resume point (exclusive); present ⇒ the vessels phase is done. */
  mmsi?: number;
}

/** opaque wire form: base64url JSON — decodable only through decodeCatalogCursor. */
export function encodeCatalogCursor(c: CatalogCursor): string {
  return Buffer.from(JSON.stringify(c), "utf8").toString("base64url");
}

/** Null on ANY malformation — the route turns that into a 400, never a guess. */
export function decodeCatalogCursor(raw: string | null | undefined): CatalogCursor | null {
  if (raw == null || raw.trim() === "") return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(raw.trim(), "base64url").toString("utf8"));
    const c = parsed as Partial<CatalogCursor> | null;
    if (!c || typeof c !== "object") return null;
    const okNum = (v: unknown) => v == null || (typeof v === "number" && Number.isFinite(v) && v >= 0);
    if (!okNum(c.imo) || !okNum(c.mmsi)) return null;
    if (c.imo == null && c.mmsi == null) return null;
    const out: CatalogCursor = {};
    if (c.imo != null) out.imo = Math.floor(c.imo);
    if (c.mmsi != null) out.mmsi = Math.floor(c.mmsi);
    return out;
  } catch {
    return null;
  }
}

/* ── the tenant lane graph (the desk's own book, batched once per request) ── */

export interface VesselEdge {
  imo: number;
  contact_id: string | null;
  company_id: string | null;
  relation: string | null;
  access_kind: string | null;
  disputed: boolean;
}

export interface GraphContact {
  id: string;
  company_id: string | null;
  name: string | null;
  channel_ids: unknown;
  reply_status: string | null;
  confirmation_evidence: Record<string, unknown> | null;
}

export interface GraphCompany {
  id: string;
  name: string | null;
  role: string | null;
  parent_group: string | null;
}

export interface GraphOutreach {
  id: string;
  counterparty_id: string | null;
  contact_id: string | null;
  imo: number | null;
  cargo_order_id: string | null;
  status: string | null;
  sent_at: string | null;
  created_at: string | null;
}

export interface LaneGraph {
  /** positive-sign edges (disputed honoured — read AND flagged) by hull IMO. */
  edgesByImo: Map<number, VesselEdge[]>;
  contacts: Map<string, GraphContact>;
  companies: Map<string, GraphCompany>;
  /** company_id → group head id (X48: parent_group wiring, entity-grade only). */
  headOf: Map<string, string>;
  /** head id → head + member company ids. */
  familyOf: Map<string, string[]>;
  /** company_id → its contacts (the family surface's index). */
  contactsByCompany: Map<string, GraphContact[]>;
  /** outreach rows touching any lane company/contact or any edge IMO. */
  outreach: GraphOutreach[];
  /** outreach id → receipt kinds (X52.1: present only once receipts flow). */
  receiptsByOutreach: Map<string, string[]>;
  /** IMO → dwt for every edge hull — the funnel's band membership. */
  dwtByImo: Map<number, number | null>;
  /** the edge read hit CATALOG_EDGE_LIMIT — stated on the funnel, never hidden. */
  capped: boolean;
}

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** PostgREST .in lists chunk at this size — a tenant graph can outgrow a URL. */
const IN_CHUNK = 400;

async function readInChunks<T>(
  label: string,
  ids: (string | number)[],
  run: (chunk: (string | number)[]) => Promise<{ data: T[] | null; error: { message: string } | null }>,
): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < ids.length; i += IN_CHUNK) {
    const { data, error } = await run(ids.slice(i, i + IN_CHUNK));
    if (error) throw new Error(`${label}: ${error.message}`);
    out.push(...(data ?? []));
  }
  return out;
}

/**
 * The whole tenant lane graph in a handful of batched reads — never per-hull
 * loops. The family resolution is groupContactSurface's three-read pattern
 * (edge rows → heads → members → contacts) run ONCE for every edge company at
 * page scope; the pick per hull then rides pickGroupContact verbatim.
 */
export async function loadLaneGraph(db: SupabaseClient, tenantId: string): Promise<LaneGraph> {
  // 1. the positive-sign edges — the reading rule stands (X30.1/X39.4):
  //    sign > 0, disputed read and flagged, never dropped.
  const { data: edgeRows, error: eErr } = await db
    .from("vessel_contacts")
    .select("imo, contact_id, company_id, relation, access_kind, disputed")
    .eq("tenant_id", tenantId)
    .gt("sign", 0)
    .limit(CATALOG_EDGE_LIMIT + 1);
  if (eErr) throw new Error(`catalog edge read: ${eErr.message}`);
  const capped = (edgeRows ?? []).length > CATALOG_EDGE_LIMIT;
  const edges: VesselEdge[] = ((edgeRows ?? []) as unknown as Record<string, unknown>[]).slice(0, CATALOG_EDGE_LIMIT).map((r) => ({
    imo: Number(r.imo),
    contact_id: str(r.contact_id),
    company_id: str(r.company_id),
    relation: str(r.relation),
    access_kind: str(r.access_kind),
    disputed: r.disputed === true,
  })).filter((e) => Number.isFinite(e.imo));

  const edgesByImo = new Map<number, VesselEdge[]>();
  for (const e of edges) {
    const list = edgesByImo.get(e.imo) ?? [];
    list.push(e);
    edgesByImo.set(e.imo, list);
  }
  const edgeImos = [...edgesByImo.keys()];

  // 2. the edge contacts + companies
  const edgeContactIds = [...new Set(edges.map((e) => e.contact_id).filter((x): x is string => x != null))];
  const contacts = new Map<string, GraphContact>();
  const contactRows = await readInChunks<Record<string, unknown>>(
    "catalog contact read", edgeContactIds,
    (chunk) => db.from("contacts")
      .select("id, company_id, name, channel_ids, reply_status, confirmation_evidence")
      .eq("tenant_id", tenantId).in("id", chunk as string[]) as never,
  );
  for (const r of contactRows) {
    contacts.set(String(r.id), {
      id: String(r.id),
      company_id: str(r.company_id),
      name: str(r.name),
      channel_ids: r.channel_ids,
      reply_status: str(r.reply_status),
      confirmation_evidence: (r.confirmation_evidence as Record<string, unknown> | null) ?? null,
    });
  }

  const edgeCompanyIds = [...new Set(edges.map((e) => e.company_id).filter((x): x is string => x != null))];
  const companies = new Map<string, GraphCompany>();
  const readCompanies = (ids: string[], col: "id" | "parent_group", label: string) =>
    readInChunks<Record<string, unknown>>(label, ids, (chunk) =>
      db.from("companies").select("id, name, role, parent_group").eq("tenant_id", tenantId)
        .in(col, chunk as string[]) as never);
  const noteCompany = (r: Record<string, unknown>) => {
    const id = String(r.id);
    if (!companies.has(id)) {
      companies.set(id, { id, name: str(r.name), role: str(r.role), parent_group: str(r.parent_group) });
    }
  };
  for (const r of await readCompanies(edgeCompanyIds, "id", "catalog company read")) noteCompany(r);

  // 3. X48 the GROUP plane: heads the edge companies point at, plus edge
  //    companies that ARE heads (someone points at them) — groupContactSurface's
  //    exact two moves, batched once.
  const headOf = new Map<string, string>();
  const outward = await readCompanies(edgeCompanyIds, "parent_group", "catalog group outward read");
  for (const r of outward) {
    noteCompany(r);
    headOf.set(String(r.id), String(r.parent_group));
  }
  const heads = new Set<string>();
  for (const id of edgeCompanyIds) {
    const pg = companies.get(id)?.parent_group ?? null;
    if (pg) { headOf.set(id, pg); heads.add(pg); }
  }
  for (const r of outward) heads.add(String(r.parent_group));
  const familyOf = new Map<string, string[]>();
  if (heads.size > 0) {
    const members = await readCompanies([...heads], "parent_group", "catalog group members read");
    for (const r of members) noteCompany(r);
    for (const h of heads) {
      familyOf.set(h, [h, ...members.filter((m) => String(m.parent_group) === h).map((m) => String(m.id))]);
    }
    // every family member resolves its head — the X48 pick can land ON a
    // sister company, and the sister-approach marker must find the family
    // from there, not only from the hull's own edge companies
    for (const [h, ids] of familyOf) for (const id of ids) headOf.set(id, h);
    // the family's full contact surface — the pick ranks group-wide (X48)
    const familyIds = [...new Set([...heads, ...members.map((m) => String(m.id))])];
    const famContacts = await readInChunks<Record<string, unknown>>(
      "catalog group contact read", familyIds,
      (chunk) => db.from("contacts")
        .select("id, company_id, name, channel_ids, reply_status, confirmation_evidence")
        .eq("tenant_id", tenantId).in("company_id", chunk as string[]) as never,
    );
    for (const r of famContacts) {
      const id = String(r.id);
      if (!contacts.has(id)) {
        contacts.set(id, {
          id, company_id: str(r.company_id), name: str(r.name), channel_ids: r.channel_ids,
          reply_status: str(r.reply_status), confirmation_evidence: (r.confirmation_evidence as Record<string, unknown> | null) ?? null,
        });
      }
    }
  }

  // 4. the outreach ledger (X54.2 "never approached"). ONE capped tenant-wide
  //    read — the desk's own proposal/send ledger is bounded like its graph —
  //    so an imo-keyed approach on a hull with NO edges is still seen (three
  //    in-queries keyed on the lane would miss exactly those rows).
  const outreach = new Map<string, GraphOutreach>();
  const { data: outreachRows, error: oErr } = await db
    .from("outreach_log")
    .select("id, counterparty_id, contact_id, imo, cargo_order_id, status, sent_at, created_at")
    .eq("tenant_id", tenantId)
    .limit(CATALOG_EDGE_LIMIT + 1);
  if (oErr) throw new Error(`catalog outreach read: ${oErr.message}`);
  const outreachCapped = (outreachRows ?? []).length > CATALOG_EDGE_LIMIT;
  for (const r of (outreachRows ?? []) as unknown as Record<string, unknown>[]) {
    if (outreach.size >= CATALOG_EDGE_LIMIT) break;
    outreach.set(String(r.id), {
      id: String(r.id),
      counterparty_id: str(r.counterparty_id),
      contact_id: str(r.contact_id),
      imo: num(r.imo),
      cargo_order_id: str(r.cargo_order_id),
      status: str(r.status),
      sent_at: str(r.sent_at),
      created_at: str(r.created_at),
    });
  }

  // 5. the receipt rollup (X52.1) — read ONLY where outreach exists; empty
  //    stays empty and the row says why (X54.4).
  const receiptsByOutreach = new Map<string, string[]>();
  const outreachIds = [...outreach.keys()];
  if (outreachIds.length > 0) {
    const receiptRows = await readInChunks<Record<string, unknown>>("catalog receipt read", outreachIds, (chunk) =>
      db.from("message_receipts").select("outreach_id, kind").eq("tenant_id", tenantId)
        .in("outreach_id", chunk as string[]).limit(5000) as never);
    for (const r of receiptRows) {
      const oid = str(r.outreach_id);
      const kind = str(r.kind);
      if (!oid || !kind) continue;
      const list = receiptsByOutreach.get(oid) ?? [];
      list.push(kind);
      receiptsByOutreach.set(oid, list);
    }
  }

  // 6. band membership for the funnel: the edge hulls' DWT.
  const dwtByImo = new Map<number, number | null>();
  const dwtRows = await readInChunks<Record<string, unknown>>("catalog edge-dwt read", edgeImos, (chunk) =>
    db.from("vessels").select("imo, dwt").in("imo", chunk as number[]) as never);
  for (const r of dwtRows) dwtByImo.set(Number(r.imo), num(r.dwt));

  const contactsByCompany = new Map<string, GraphContact[]>();
  for (const c of contacts.values()) {
    if (c.company_id == null) continue;
    const list = contactsByCompany.get(c.company_id) ?? [];
    list.push(c);
    contactsByCompany.set(c.company_id, list);
  }

  return {
    edgesByImo, contacts, companies, headOf, familyOf, contactsByCompany,
    outreach: [...outreach.values()], receiptsByOutreach, dwtByImo, capped: capped || outreachCapped,
  };
}

/* ── the lane derivation (pure) ── */

/** X37.1 best-first: an answer outranks a hope. "confirmed-or-better on ANY
 *  contact on the lane" (X54.1) — the catalog shows the best state present. */
const RESPONSE_ORDER: Record<string, number> = {
  confirmed: 0, redirected: 1, pending: 2, unresponsive: 3, wrong_contact: 4,
};

/** X25.4/X52.1 rollup: sent → delivered → real_open → replied. A bounce is a
 *  NEGATIVE signal, not a stage — it wins only when nothing got through. */
const RECEIPT_ORDER: Record<string, number> = { delivered: 1, opened: 2, clicked: 3, read: 4 };

export interface LanePick {
  contact_id: string;
  name: string | null;
  company_id: string | null;
  company_name: string | null;
  /** the X48 group-wide rank label (named+mobile+email > … > role/anonymous). */
  rank_label: string;
  /** the pick rode the GROUP plane — a sister subsidiary carries the human. */
  via_group: boolean;
}

export interface HullLane {
  kind: LaneKind;
  /** X42.33(e): a non-null contact AND a sendable channel — else not a lane
   *  you can write to. */
  live: boolean;
  /** a positive edge carries the disputed flag (two operators claim her) —
   *  shown, never dropped (X39.4: disputed passes with a flag). */
  disputed: boolean;
  pick: LanePick | null;
  /** the lane's own-edge contacts (for the response rollup). */
  contact_ids: string[];
  company_ids: string[];
  response_state: ResponseState;
  /** the confirmation_evidence of the contact carrying the best state —
   *  the quote one click away (X54.1). */
  response_evidence: { quoted_line: string | null; at: string | null; verdict: string | null } | null;
  receipts: { has_rows: boolean; best: string | null; note: string | null };
  /** X48 rule 4b, displayed: the guardrail's own reason when a sister company
   *  already carries an open approach on a stem. */
  sister_approach: string | null;
  /** the lane's outreach rows (the response bucket's basis). */
  approached: boolean;
}

/**
 * One hull's lane, derived from the graph. The X48 pick mirrors lanes.ts
 * exactly: a named human anywhere in the GROUP outranks a role mailbox on the
 * hull's own subsidiary; a hull whose own edges carry nobody sendable rides
 * the group's surface THROUGH the family; a company link with no reachable
 * person anywhere is company_known, never "direct".
 */
export function laneForHull(imo: number, graph: LaneGraph): HullLane {
  const edges = graph.edgesByImo.get(imo) ?? [];
  const none: HullLane = {
    kind: "none", live: false, disputed: false, pick: null,
    contact_ids: [], company_ids: [], response_state: "none", response_evidence: null,
    receipts: { has_rows: false, best: null, note: null }, sister_approach: null, approached: false,
  };
  if (edges.length === 0) {
    // a hull with no edges can still carry an imo-keyed approach — the ledger
    // is the judge of "never approached", not the graph
    const laneOutreach = laneOutreachFor([], [], imo, graph);
    none.approached = laneOutreach.length > 0;
    none.receipts = receiptRollup(laneOutreach, graph);
    return none;
  }

  const sorted = [...edges].sort((a, b) => (ACCESS_ORDER[a.access_kind ?? ""] ?? 9) - (ACCESS_ORDER[b.access_kind ?? ""] ?? 9));
  const disputed = sorted.some((e) => e.disputed);
  const laneEdges = sorted.filter((e) => e.access_kind !== "registry_only");
  const companyIds = [...new Set(laneEdges.map((e) => e.company_id).filter((x): x is string => x != null))];
  const edgeContactIds = [...new Set(laneEdges.map((e) => e.contact_id).filter((x): x is string => x != null))];

  const out: HullLane = { ...none, disputed, contact_ids: edgeContactIds, company_ids: companyIds };

  // X32 on our own plane: registry knowledge is not access. registry_only
  // edges alone render "registry name only, NO lane" — never a channel.
  if (laneEdges.length === 0) {
    out.kind = "registry_only";
  } else {
    const sendableEdges = laneEdges.filter((e) => {
      const c = e.contact_id ? graph.contacts.get(e.contact_id) : undefined;
      return c != null && contactSendable(c.channel_ids);
    });
    const kindOf = (list: VesselEdge[]): LaneKind =>
      (list[0]?.access_kind === "via_broker" ? "via_broker" : "direct_owner");

    // X48: the group surface of the hull's edge companies — the pick is
    // pickGroupContact verbatim, preferring the companies THIS hull points at.
    const heads = [...new Set(companyIds.map((id) => graph.headOf.get(id)).filter((x): x is string => x != null))];
    const familyContacts = heads.flatMap((h) =>
      (graph.familyOf.get(h) ?? []).flatMap((cid) => graph.contactsByCompany.get(cid) ?? []));
    const groupPick = heads.length > 0
      ? pickGroupContact(
          familyContacts.map((c) => ({ id: c.id, company_id: c.company_id, name: c.name, channel_ids: c.channel_ids })),
          { preferCompanyIds: companyIds },
        )
      : null;
    const pickOf = (best: GroupContactCandidate, viaGroup: boolean): LanePick => ({
      contact_id: best.id,
      name: best.name,
      company_id: best.company_id,
      company_name: best.company_id ? (graph.companies.get(best.company_id)?.name ?? null) : null,
      rank_label: GROUP_RANK_LABELS[best.rank] ?? "role/anonymous",
      via_group: viaGroup,
    });

    if (sendableEdges.length > 0) {
      out.kind = kindOf(sendableEdges);
      out.live = true;
      const namedOwn = sendableEdges.some((e) => {
        const c = graph.contacts.get(e.contact_id!);
        return c != null && typeof c.name === "string" && c.name.trim().length > 0;
      });
      if (!namedOwn && groupPick && groupPick.best.rank <= 2) {
        // X48: a named human anywhere in the group outranks the hull's own
        // role-mailbox-only surface.
        out.pick = pickOf(groupPick.best, true);
      } else {
        // the hull's own best sendable contact, ranked by the SAME group-wide
        // order — one ranking, one source.
        const own = pickGroupContact(
          sendableEdges.map((e) => graph.contacts.get(e.contact_id!)!).map((c) => ({ id: c.id, company_id: c.company_id, name: c.name, channel_ids: c.channel_ids })),
          { preferCompanyIds: companyIds },
        );
        out.pick = own ? pickOf(own.best, false) : null;
      }
    } else if (groupPick) {
      // nobody sendable on the hull's own edges, but the GROUP's surface
      // delivers — the lane is direct THROUGH the family, and says so.
      out.kind = kindOf(laneEdges);
      out.live = true;
      out.pick = pickOf(groupPick.best, true);
    } else if (companyIds.length > 0) {
      // X42.33(e): the company is on file, nobody can be written to — visibly
      // weaker than a named human with a live channel, never counted reachable.
      out.kind = "company_known";
    } else {
      // contact edges whose contacts are gone entirely — as unreachable as a
      // bare company link; the kind stays honest about the dead end.
      out.kind = "company_known";
    }
  }

  // the response rollup — best reply_status across the lane's contacts,
  // evidence riding the contact that carries it
  const laneContactIds = [...new Set([...edgeContactIds, ...(out.pick ? [out.pick.contact_id] : [])])];
  let best: GraphContact | null = null;
  for (const cid of laneContactIds) {
    const c = graph.contacts.get(cid);
    if (!c || c.reply_status == null) continue;
    if (!best || (RESPONSE_ORDER[c.reply_status] ?? 9) < (RESPONSE_ORDER[best.reply_status ?? ""] ?? 9)) best = c;
  }
  if (best) {
    out.response_state = (best.reply_status as ResponseState) ?? "none";
    const ev = best.confirmation_evidence ?? null;
    out.response_evidence = ev
      ? { quoted_line: str(ev.quoted_line), at: str(ev.at), verdict: str(ev.verdict) }
      : null;
  }

  // the outreach ledger on the lane (X54.2: "no outreach_log row on the
  // lane") — lane-scoped, never company-wide
  out.contact_ids = laneContactIds;
  out.company_ids = [...new Set([...companyIds, ...(out.pick?.company_id ? [out.pick.company_id] : [])])];
  const laneOutreach = laneOutreachFor(out.contact_ids, out.company_ids, imo, graph);
  out.approached = laneOutreach.length > 0;
  out.receipts = receiptRollup(laneOutreach, graph);

  // X48 rule 4b, displayed through the guardrail itself: the lane's group has
  // a SISTER company with a live approach on a stem → the row names it with
  // the guardrail's own words.
  const pickedCompany = out.pick?.company_id ?? null;
  const head = pickedCompany ? graph.headOf.get(pickedCompany) : undefined;
  if (head && pickedCompany) {
    const memberIds = (graph.familyOf.get(head) ?? []).filter((id) => id !== pickedCompany);
    const sisterRows = graph.outreach
      .filter((o) => o.counterparty_id != null && memberIds.includes(o.counterparty_id))
      .map((o) => ({
        counterparty_id: o.counterparty_id!,
        status: o.status ?? "",
        sent_at: o.sent_at,
        created_at: o.created_at,
        cargo_order_id: o.cargo_order_id,
      }));
    const orderIds = [...new Set(sisterRows.map((o) => o.cargo_order_id).filter((x): x is string => x != null))];
    for (const orderId of orderIds) {
      const verdict = evaluateGuardrails(
        { counterparty_id: pickedCompany, imo, cargo_order_id: orderId },
        {
          group: { head_id: head, member_ids: memberIds },
          groupRecentOutreach: sisterRows,
          recentOutreach: [],
          activeNegotiations: [],
        },
      );
      const reason = verdict.reasons.find((r) => r.includes("one approach per group"));
      if (reason) { out.sister_approach = reason; break; }
    }
  }

  return out;
}

/**
 * Is an outreach row ON this hull's lane? A row keyed on a lane CONTACT, or on
 * THIS hull, is; a company-level row carrying neither a contact nor a hull is
 * the lane company's approach. A row keyed on a DIFFERENT hull — or on another
 * contact of the same company — is NOT: a receipt is about one message, to one
 * person, about one ship, and letting it bleed across hulls would overstate
 * the lane (and understate "never approached").
 */
export function laneOutreachFor(contactIds: string[], companyIds: string[], imo: number, graph: LaneGraph): GraphOutreach[] {
  const contacts = new Set(contactIds);
  const companies = new Set(companyIds);
  return graph.outreach.filter((o) =>
    (o.contact_id != null && contacts.has(o.contact_id)) ||
    o.imo === imo ||
    (o.counterparty_id != null && companies.has(o.counterparty_id) && o.contact_id == null && o.imo == null));
}

/** The receipt rollup for one hull's lane outreach. When the ledger has NO
 *  receipt rows for the lane, "contacted, no reply" cannot distinguish
 *  undelivered from ignored — the note says exactly that (X54.4). */
function receiptRollup(laneOutreach: GraphOutreach[], graph: LaneGraph): HullLane["receipts"] {
  const kinds = laneOutreach.flatMap((o) => graph.receiptsByOutreach.get(o.id) ?? []);
  if (kinds.length === 0) {
    return {
      has_rows: false, best: null,
      note: laneOutreach.length > 0
        ? "no message_receipts rows on this lane — until receipts flow (X52.1), contacted-no-reply cannot distinguish undelivered from ignored"
        : null,
    };
  }
  let best: string | null = null;
  let bestRank = 0;
  for (const k of kinds) {
    const r = RECEIPT_ORDER[k] ?? -1;
    if (best == null || r > bestRank) { best = k; bestRank = r; }
  }
  return { has_rows: true, best, note: null };
}

/** X54.2's response buckets: replied = confirmed-or-better on ANY lane
 *  contact; contacted-no-reply = the lane was approached and nobody confirmed
 *  (pending/unresponsive/redirected/wrong_contact — the receipts note carries
 *  the undelivered-vs-ignored honesty); never approached = no outreach row. */
export type ResponseBucket = "replied" | "contacted_no_reply" | "never_approached";

export function responseBucket(lane: HullLane): ResponseBucket {
  if (lane.response_state === "confirmed") return "replied";
  if (lane.approached || lane.response_state !== "none") return "contacted_no_reply";
  return "never_approached";
}

/* ── the SQL push-down: filters → IMO sets (X54.3) ── */

export interface ImoConstraint {
  /** hulls that qualify — applied as in(imo, …); an EMPTY set short-circuits
   *  the page to zero rows. */
  include?: Set<number>;
  /** hulls that do NOT qualify — applied as not.in(imo, …). */
  exclude?: Set<number>;
}

/**
 * The lane/response filters as an IMO constraint, derived from the tenant
 * graph. "has lane" = direct_owner | via_broker | company_known — registry_only
 * is NOT a lane (X32) and rides the no-lane side. "never approached" is the
 * universe minus the approached hulls — a negative constraint, pushed down as
 * not.in, so a capped window never sieves client-side.
 */
export function imoConstraint(graph: LaneGraph, f: CatalogFilters): ImoConstraint | null {
  const byKind = new Map<LaneKind, Set<number>>();
  const replied = new Set<number>();
  const contacted = new Set<number>();
  for (const [imo] of graph.edgesByImo) {
    const lane = laneForHull(imo, graph);
    const set = byKind.get(lane.kind) ?? new Set<number>();
    set.add(imo);
    byKind.set(lane.kind, set);
    const bucket = responseBucket(lane);
    if (bucket === "replied") replied.add(imo);
    else if (bucket === "contacted_no_reply") contacted.add(imo);
  }
  const hasLane = new Set<number>([
    ...(byKind.get("direct_owner") ?? []),
    ...(byKind.get("via_broker") ?? []),
    ...(byKind.get("company_known") ?? []),
  ]);
  // imo-keyed outreach with NO edge also counts as approached
  const approached = new Set<number>([...replied, ...contacted]);
  for (const o of graph.outreach) {
    if (o.imo != null && !graph.edgesByImo.has(o.imo)) approached.add(o.imo);
  }

  let laneC: ImoConstraint | null = null;
  if (f.lane === "has_lane") laneC = { include: hasLane };
  else if (f.lane === "no_lane") laneC = { exclude: hasLane };
  else if (f.lane !== "any") laneC = { include: byKind.get(f.lane) ?? new Set() };

  let respC: ImoConstraint | null = null;
  if (f.response === "replied") respC = { include: replied };
  else if (f.response === "contacted_no_reply") respC = { include: contacted };
  else if (f.response === "never_approached") respC = { exclude: approached };

  if (!laneC) return respC;
  if (!respC) return laneC;
  if (laneC.include && respC.include) {
    return { include: new Set([...laneC.include].filter((x) => respC.include!.has(x))) };
  }
  if (laneC.include && respC.exclude) {
    return { include: new Set([...laneC.include].filter((x) => !respC.exclude!.has(x))) };
  }
  if (laneC.exclude && respC.include) {
    return { include: new Set([...respC.include].filter((x) => !laneC.exclude!.has(x))) };
  }
  return { exclude: new Set([...(laneC.exclude ?? []), ...(respC.exclude ?? [])]) };
}

/* ── the wire row ── */

export interface OwnershipContext {
  registered_owner: string | null;
  commercial_manager: string | null;
  operator: string | null;
  ism_manager: string | null;
  web_listed_operator: string | null;
  /** X39.2: registry (the ownership add-on) | web_resolution (the 0b/0c ladder). */
  source_tier: string | null;
  as_of: string | null;
  /** a stale registry read is LABELLED, not trusted (X54.1). */
  stale: boolean;
}

export interface VesselCatalogRow {
  key: string;                       // "imo:<n>" | "mmsi:<n>"
  imo: number | null;
  mmsi: number | null;
  name: string | null;
  vessel_class: string | null;
  dwt: number | null;
  built_year: number | null;
  geared: boolean | null;
  crane_spec: string | null;
  flag: string | null;
  /** the CACHED screening state — rendered, never triggered here (X42.35a). */
  sanctions_status: string | null;
  /** X13.2 stubs carry their PERMANENT identity claim — never laundered into
   *  a registry-confirmed row. Null on registry rows. */
  identity_confidence: string | null;
  lane: HullLane;
  response_bucket: ResponseBucket;
  ownership: OwnershipContext | null;
}

export interface CatalogFunnel {
  /** every hull the catalog knows (vessels + stub lane), no filters. */
  total: number;
  /** after the DWT band (+ the dwt-unknown toggle). */
  in_band: number;
  /** null-DWT hulls, counted and named whether or not the toggle shows them. */
  dwt_unknown: number;
  /** direct_owner | via_broker | company_known — registry_only is NOT a lane. */
  with_lane: number;
  /** …and a sendable channel on it (X42.33e). */
  with_live_channel: number;
  /** lane ∧ live ∧ confirmed — nested, so the stages sum. */
  replied: number;
  /** confirmed contacts on lanes whose channel is NOT currently live — the
   *  named intersection (X47.D.33f) when the stages would otherwise not sum. */
  replied_off_live: number;
  /** X46.7 discipline: in-band hulls carrying NO positive vessel_contacts row. */
  hulls_without_contacts: number;
  /** the tenant edge read hit CATALOG_EDGE_LIMIT — the graph-derived stages
   *  are lower bounds and the funnel says so. */
  graph_capped: boolean;
}

export interface CatalogPage {
  rows: VesselCatalogRow[];
  next_cursor: CatalogCursor | null;
  funnel: CatalogFunnel;
}

const OWNERSHIP_COLS = "imo, registered_owner, commercial_manager, operator, ism_manager, web_listed_operator, source_tier, as_of, fetched_at";
const VESSEL_COLS = "imo, name, vessel_class, dwt, built_year, geared, crane_spec, flag, sanctions_status";
const STUB_COLS = "mmsi, name, dwt, vessel_class, identity_confidence";

/**
 * The PostgREST filter-builder surface the catalog's helpers use — every
 * method returns `this` on the real builder, so a generic constraint keeps the
 * caller's concrete type (and its await) intact.
 */
interface PgFilters {
  gte(col: string, v: number): PgFilters;
  lte(col: string, v: number): PgFilters;
  gt(col: string, v: number): PgFilters;
  is(col: string, v: null): PgFilters;
  not(col: string, op: string, v: unknown): PgFilters;
  in(col: string, v: (string | number)[]): PgFilters;
  or(clause: string): PgFilters;
}

/** The DWT band as SQL — banded hulls, with null-DWT hulls in-or-out by the
 *  toggle (X54.2: the bucket is togglable, never silently dropped). */
function applyDwtFilter<T extends PgFilters>(q: T, f: CatalogFilters): T {
  const banded = f.dwtMin != null || f.dwtMax != null;
  if (banded) {
    const conj = [f.dwtMin != null ? `dwt.gte.${Math.floor(f.dwtMin)}` : null, f.dwtMax != null ? `dwt.lte.${Math.floor(f.dwtMax)}` : null]
      .filter(Boolean).join(",");
    if (f.includeDwtUnknown) return q.or(`dwt.is.null,and(${conj})`) as T;
    let out = q;
    if (f.dwtMin != null) out = out.gte("dwt", Math.floor(f.dwtMin)) as T;
    if (f.dwtMax != null) out = out.lte("dwt", Math.floor(f.dwtMax)) as T;
    return out;
  }
  if (!f.includeDwtUnknown) return q.not("dwt", "is", null) as T;
  return q;
}

function applyConstraint<T extends PgFilters>(q: T, col: "imo" | "mmsi", c: ImoConstraint | null): T {
  if (!c) return q;
  // The stub lane carries no lanes: a positive include-constraint excludes it
  // by construction — the caller skips the stub phase instead of querying it.
  if (col === "mmsi") return q;
  if (c.include) return q.in("imo", [...c.include]) as T;
  if (c.exclude && c.exclude.size > 0) return q.not("imo", "in", `(${[...c.exclude].join(",")})`) as T;
  return q;
}

/**
 * The hull-page query, narrowed to the surface the catalog uses. The concrete
 * PostgrestFilterBuilder instantiation is too deep for tsc to carry through
 * the generic filter helpers (TS2589) — one contained cast at construction,
 * then everything is shallow. Behavior is pinned by the x54 harness, which
 * evaluates every clause these emit and throws on anything it cannot read.
 */
interface HullQuery extends PgFilters {
  order(col: string, o: { ascending: boolean }): HullQuery;
  limit(n: number): HullQuery;
  then<R1 = { data: unknown; error: { message: string } | null }, R2 = never>(
    onfulfilled?: ((v: { data: unknown; error: { message: string } | null }) => R1 | PromiseLike<R1>) | null,
    onrejected?: ((reason: unknown) => R2 | PromiseLike<R2>) | null,
  ): PromiseLike<R1 | R2>;
}

/**
 * One keyset page of the catalog. Vessels walk imo ASC first; when the page
 * has room left, the MMSI stub lane tops it up — the cursor names the phase,
 * so the 33k-row registry never rides one request and no OFFSET exists.
 * `limit + 1` rows are read so "there is more" is a fact.
 *
 * Errors THROW (X47.0a): the route answers a loud 500, never an empty 200.
 */
export async function fetchCatalogPage(
  db: SupabaseClient,
  opts: { tenantId: string; filters?: Partial<CatalogFilters>; cursor?: CatalogCursor | null; limit: number; now?: Date },
): Promise<CatalogPage> {
  const now = opts.now ?? new Date();
  const f: CatalogFilters = { ...DEFAULT_CATALOG_FILTERS, ...opts.filters };
  const limit = Math.max(1, Math.min(Math.floor(opts.limit), CATALOG_MAX_LIMIT));
  const cursor = opts.cursor ?? null;

  const graph = await loadLaneGraph(db, opts.tenantId);
  const constraint = imoConstraint(graph, f);
  const stubsQualify = constraint?.include == null; // stub hulls carry no lanes

  type HullRow = Record<string, unknown> & { _phase: "v" | "s" };
  const wanted = limit + 1;
  const hulls: HullRow[] = [];

  if (cursor?.mmsi == null) {
    let q = db.from("vessels").select(VESSEL_COLS) as unknown as HullQuery;
    q = q.order("imo", { ascending: true }).limit(wanted);
    q = applyDwtFilter(q, f);
    q = applyConstraint(q, "imo", constraint);
    if (cursor?.imo != null) q = q.gt("imo", cursor.imo) as HullQuery;
    const { data, error } = await q;
    if (error) throw new Error(`catalog vessels read: ${error.message}`);
    for (const r of (data ?? []) as unknown as Record<string, unknown>[]) hulls.push({ ...r, _phase: "v" });
  }
  if (hulls.length < wanted && stubsQualify) {
    let q = db.from("vessel_mmsi_stubs").select(STUB_COLS) as unknown as HullQuery;
    q = q.order("mmsi", { ascending: true }).limit(wanted - hulls.length);
    q = applyDwtFilter(q, f);
    if (cursor?.mmsi != null) q = q.gt("mmsi", cursor.mmsi) as HullQuery;
    const { data, error } = await q;
    if (error) throw new Error(`catalog stub read: ${error.message}`);
    for (const r of (data ?? []) as unknown as Record<string, unknown>[]) hulls.push({ ...r, _phase: "s" });
  }

  const pageHulls = hulls.slice(0, limit);
  const hasMore = hulls.length > limit;

  // ownership context for the page's registry hulls (X42.15 role-partitioned
  // slots, X39.2 tier + as_of age — a stale registry read is labelled)
  const pageImos = pageHulls.filter((h) => h._phase === "v").map((h) => Number(h.imo));
  const ownershipByImo = new Map<number, OwnershipContext>();
  if (pageImos.length > 0) {
    const ownRows = await readInChunks<Record<string, unknown>>("catalog ownership read", pageImos, (chunk) =>
      db.from("vessel_ownership").select(OWNERSHIP_COLS).in("imo", chunk as number[]) as never);
    for (const r of ownRows) {
      const asOf = str(r.as_of) ?? str(r.fetched_at);
      const stale = asOf != null && Date.parse(asOf) < now.getTime() - OWNERSHIP_STALE_DAYS * 86_400_000;
      ownershipByImo.set(Number(r.imo), {
        registered_owner: str(r.registered_owner),
        commercial_manager: str(r.commercial_manager),
        operator: str(r.operator),
        ism_manager: str(r.ism_manager),
        web_listed_operator: str(r.web_listed_operator),
        source_tier: str(r.source_tier),
        as_of: asOf,
        stale,
      });
    }
  }

  const rows: VesselCatalogRow[] = pageHulls.map((h) => {
    const lane = h._phase === "v" ? laneForHull(Number(h.imo), graph) : {
      // the stub lane: MMSI-only identities never carry a registry lane — the
      // permanent identity claim renders instead (X13.2). outreach_log.imo
      // keys on vessels, so a stub can never carry an approach either.
      kind: "none" as const, live: false, disputed: false, pick: null,
      contact_ids: [], company_ids: [], response_state: "none" as const, response_evidence: null,
      receipts: { has_rows: false, best: null, note: null }, sister_approach: null,
      approached: false,
    };
    return {
      key: h._phase === "v" ? `imo:${Number(h.imo)}` : `mmsi:${Number(h.mmsi)}`,
      imo: h._phase === "v" ? Number(h.imo) : null,
      mmsi: h._phase === "s" ? Number(h.mmsi) : null,
      name: str(h.name),
      vessel_class: str(h.vessel_class),
      dwt: num(h.dwt),
      built_year: num(h.built_year),
      geared: typeof h.geared === "boolean" ? h.geared : null,
      crane_spec: str(h.crane_spec),
      flag: str(h.flag),
      sanctions_status: str(h.sanctions_status) ?? "unknown",
      identity_confidence: h._phase === "s" ? (str(h.identity_confidence) ?? "ais_discovered") : null,
      lane,
      response_bucket: responseBucket(lane),
      ownership: h._phase === "v" ? (ownershipByImo.get(Number(h.imo)) ?? null) : null,
    };
  });

  const last = pageHulls[pageHulls.length - 1];
  const next_cursor: CatalogCursor | null = hasMore && last
    ? last._phase === "v" ? { imo: Number(last.imo) } : { mmsi: Number(last.mmsi) }
    : null;

  const funnel = await catalogFunnel(db, graph, f);
  return { rows, next_cursor, funnel };
}

/**
 * The funnel line (X54.2/X13.1a): total → in band → with lane → with live
 * channel → replied. The first three stages are EXACT head counts; the lane
 * stages derive from the tenant graph, with band membership off the edge
 * hulls' DWT. Stages are nested intersections so they sum; a confirmed
 * contact on a now-dead lane is NAMED, not hidden (X47.D.33f).
 */
async function catalogFunnel(db: SupabaseClient, graph: LaneGraph, f: CatalogFilters): Promise<CatalogFunnel> {
  const headCount = async (table: "vessels" | "vessel_mmsi_stubs", col: string, filtered: boolean, nullOnly = false): Promise<number> => {
    // narrowed like HullQuery — the head-count builder is just as deep for tsc
    let q = db.from(table).select(col, { count: "exact", head: true }) as unknown as PgFilters & PromiseLike<{ count: number | null; error: { message: string } | null }>;
    if (nullOnly) q = q.is("dwt", null) as typeof q;
    else if (filtered) q = applyDwtFilter(q, f);
    const { count, error } = await q;
    if (error) throw new Error(`catalog funnel count (${table}): ${error.message}`);
    return count ?? 0;
  };
  const [vTotal, sTotal, vBand, sBand, vUnknown, sUnknown] = await Promise.all([
    headCount("vessels", "imo", false),
    headCount("vessel_mmsi_stubs", "mmsi", false),
    headCount("vessels", "imo", true),
    headCount("vessel_mmsi_stubs", "mmsi", true),
    headCount("vessels", "imo", false, true),
    headCount("vessel_mmsi_stubs", "mmsi", false, true),
  ]);

  let withLane = 0, withLive = 0, replied = 0, repliedOffLive = 0, withEdgeInBand = 0;
  for (const [imo] of graph.edgesByImo) {
    // an edge whose IMO is not in the registry is a company-grade leftover —
    // it can never be a catalog row, so it never touches the funnel (the
    // footer must match a hand SQL count, X54.5)
    if (!graph.dwtByImo.has(imo)) continue;
    const dwt = graph.dwtByImo.get(imo) ?? null;
    if (!dwtInBand(dwt, f)) continue;
    withEdgeInBand++;
    const lane = laneForHull(imo, graph);
    const hasLane = lane.kind === "direct_owner" || lane.kind === "via_broker" || lane.kind === "company_known";
    if (hasLane) withLane++;
    if (hasLane && lane.live) withLive++;
    if (hasLane && lane.live && lane.response_state === "confirmed") replied++;
    else if (lane.response_state === "confirmed" && !(hasLane && lane.live)) repliedOffLive++;
  }

  return {
    total: vTotal + sTotal,
    in_band: vBand + sBand,
    dwt_unknown: vUnknown + sUnknown,
    with_lane: withLane,
    with_live_channel: withLive,
    replied,
    replied_off_live: repliedOffLive,
    hulls_without_contacts: (vBand + sBand) - withEdgeInBand,
    graph_capped: graph.capped,
  };
}
