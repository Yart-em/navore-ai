/**
 * Outreach guardrails (SOW F5): the deterministic gates before any proposal
 * becomes a draft. Draft-first forever — a message that passes the guardrails
 * still stops at the human approval gate (outreach_log.status='proposed').
 *
 * Rules (each returns a readable reason, never a bare no):
 *   1. Sanctions: flagged company, contact or vessel → hard block (mandatory
 *      screening before any outreach; 'unknown' passes with a flag, never a
 *      silent clear).
 *   2. Unconfirmed contact: confirmed_by_user=false → block until a human
 *      confirms the contact is who we think they are (F5 contact resolution).
 *   2b. X39.4 compose gate: when the proposal names a vessel, the graph must
 *      already hold a sufficient link for THIS vessel⇄company pair — compose
 *      reads links, it never derives them. No link → block (resolve first).
 *      A negative link (the counterparty's own denial) → hard block. A link
 *      older than LINK_FRESH_DAYS → block unless a live registry re-check is
 *      fresh. A disputed link passes with a flag, never silently.
 *   3. Cooldown: the counterparty was contacted within the cooldown window —
 *      org-wide, across users and threads.
 *   4. Duplicate-contact blocking: an open proposal or sent message already
 *      covers this counterparty + vessel + stem.
 *   4b. X48 group dedup: one approach per GROUP per order — a sister company
 *      of the counterparty's group (parent_group) with a live or sent
 *      approach on this stem refuses the queueing, by name.
 *   5. Active-thread detection: a colleague is mid-negotiation on this
 *      vessel/stem — never double-lane an owner.
 */

export interface GuardrailProposal {
  counterparty_id: string;
  contact_id?: string;
  imo?: number;
  cargo_order_id?: string;
}

export interface GuardrailContext {
  company?: { sanctions_status?: string | null } | null;
  contact?: { sanctions_status?: string | null; confirmed_by_user?: boolean | null } | null;
  vessel?: { sanctions_status?: string | null } | null;
  /** X39.4's compose gate input: the graph's vessel⇄company link for THIS
   *  pair, or null when the graph has never heard of it. Compose only READS
   *  links — a pair the graph cannot show at sufficient tier/freshness is
   *  refused, never derived on the spot (the Kamer-"marine" near-miss is
   *  structurally impossible, not caught-by-luck). */
  vesselLink?: {
    relation: string; access_kind: string; source_tier: string | null;
    as_of: string | null; sign: number; disputed: boolean;
  } | null;
  /** The one live re-check allowed for a stale link (X39.4): a registry
   *  ownership record with a fresh fetched_at. */
  registryRecheck?: { fetched_at: string } | null;
  /** outreach_log rows for this counterparty, newest first. */
  recentOutreach: {
    status: string;
    sent_at: string | null;
    created_at?: string;
    imo: number | null;
    cargo_order_id: string | null;
  }[];
  /**
   * X48 — the GROUP the counterparty belongs to (head + members, resolved by
   * the caller from parent_group), and outreach_log rows by the OTHER group
   * members on this order. One approach per GROUP per order: five COSCO
   * desks mailed the same stem compare notes and the desk looks like a
   * spammer. The rule keys on parent_group when set, else the company —
   * an ungrouped counterparty never carries this context and is judged by
   * rule 4 alone.
   */
  group?: { head_id: string; member_ids: string[] } | null;
  groupRecentOutreach?: {
    counterparty_id: string;
    status: string;
    sent_at: string | null;
    created_at?: string | null;
    cargo_order_id: string | null;
  }[];
  /** negotiations considered active for the same vessel/stem. */
  activeNegotiations: { id: string; imo: number | null; cargo_order_id: string | null; state: string }[];
  /**
   * X55 standing note (Artem, 2026-08-24): sanctions is PARKED — the
   * send-vs-subs contradiction is deliberately unresolved ("today neither
   * fires … this stays as-is until Artem reopens it"). The MCP desk path
   * (X55.11) runs every gate EXCEPT rule 1, exactly the state the sweep
   * found: the propose route's cached-column check stays the only sanctions
   * surface. The propose route never sets this flag.
   */
  sanctionsParked?: boolean;
  now?: Date;
  cooldownHours?: number;
  duplicateWindowDays?: number;
}

export interface GuardrailVerdict {
  verdict: "allow" | "block";
  reasons: string[];
  flags: string[];
  cooldown_until: string | null;
}

const ACTIVE_NEGOTIATION_STATES = new Set(["open", "quoted", "countered", "firm", "subjects"]);
const HOURS = 3600_000;
const DAYS = 86400_000;
/** X39.4: a graph link older than this needs a live registry re-check before
 *  compose may rely on it. Mirrors the access-publish freshness window. */
const LINK_FRESH_DAYS = 365;

export function evaluateGuardrails(p: GuardrailProposal, ctx: GuardrailContext): GuardrailVerdict {
  const now = ctx.now ?? new Date();
  const cooldownHours = ctx.cooldownHours ?? 72;
  const dupDays = ctx.duplicateWindowDays ?? 14;
  const reasons: string[] = [];
  const flags: string[] = [];

  // 1. sanctions — hard blocks (skipped on the X55.11 desk path: parked, see
  //    GuardrailContext.sanctionsParked)
  if (!ctx.sanctionsParked) {
    if (ctx.company?.sanctions_status === "flagged") reasons.push("company is sanctions-flagged");
    if (ctx.contact?.sanctions_status === "flagged") reasons.push("contact is sanctions-flagged");
    if (ctx.vessel?.sanctions_status === "flagged") reasons.push("vessel is sanctions-flagged");
    if (ctx.company?.sanctions_status !== "clear") flags.push(`company screening state: ${ctx.company?.sanctions_status ?? "unknown"}`);
    if (ctx.vessel && ctx.vessel.sanctions_status !== "clear") flags.push(`vessel screening state: ${ctx.vessel?.sanctions_status ?? "unknown"}`);
  }

  // 2. unconfirmed contact
  if (p.contact_id && ctx.contact && ctx.contact.confirmed_by_user !== true) {
    reasons.push("contact is not user-confirmed (F5: confirmation required before first outreach)");
  }

  // 2b. X39.4 compose gate — the graph must vouch for this vessel⇄company pair
  if (p.imo != null && ctx.vesselLink !== undefined) {
    const link = ctx.vesselLink;
    if (link == null) {
      reasons.push(
        "no graph link for this vessel⇄company pair — resolve the link before composing (X39.4: compose reads links, it never derives them)",
      );
    } else {
      if (link.sign < 0) {
        reasons.push(
          "the counterparty's own denial is on record for this vessel⇄company pair (negative link) — do not compose on it",
        );
      } else {
        const freshCutoff = now.getTime() - LINK_FRESH_DAYS * DAYS;
        const linkFresh = link.as_of != null && Date.parse(link.as_of) > freshCutoff;
        if (!linkFresh) {
          const recheckFresh =
            ctx.registryRecheck != null && Date.parse(ctx.registryRecheck.fetched_at) > freshCutoff;
          if (!recheckFresh) {
            reasons.push(
              `graph link is stale (as_of ${link.as_of ?? "unknown"} > ${LINK_FRESH_DAYS} d) and no live registry re-check is fresh — re-verify before composing`,
            );
          }
        }
        if (link.disputed) {
          flags.push("graph link is disputed (two operators claim this vessel) — verify before sending");
        }
      }
    }
  }

  // 3. cooldown (org-wide)
  let cooldownUntil: string | null = null;
  const cutoff = now.getTime() - cooldownHours * HOURS;
  const recentContact = ctx.recentOutreach.find((o) => {
    const at = o.sent_at ?? o.created_at ?? null;
    return at != null && Date.parse(at) > cutoff && o.status !== "blocked";
  });
  if (recentContact) {
    const at = recentContact.sent_at ?? recentContact.created_at!;
    cooldownUntil = new Date(Date.parse(at) + cooldownHours * HOURS).toISOString();
    reasons.push(`counterparty inside the ${cooldownHours} h cooldown (last contact ${at})`);
  }

  // 4. duplicate-contact blocking
  const dupCutoff = now.getTime() - dupDays * DAYS;
  const dupe = ctx.recentOutreach.find(
    (o) =>
      o.status !== "blocked" &&
      (o.imo != null && o.imo === p.imo) &&
      (o.cargo_order_id != null && o.cargo_order_id === p.cargo_order_id) &&
      Date.parse(o.sent_at ?? o.created_at ?? "") > dupCutoff,
  );
  if (dupe) {
    reasons.push("an open proposal or sent message already covers this counterparty + vessel + stem");
  }

  // 4b. X48 — one approach per GROUP per order: a sister company of the same
  // group with a live or sent approach on THIS stem refuses the queueing, by
  // name (never a silent drop). Counts only what actually compares notes at
  // the group: proposed/approved/sending/sent — a blocked or expired row
  // never went anywhere.
  if (p.cargo_order_id != null && ctx.group != null) {
    const GROUP_LIVE = new Set(["proposed", "approved", "sending", "sent"]);
    const sister = (ctx.groupRecentOutreach ?? []).find(
      (o) => o.cargo_order_id === p.cargo_order_id && GROUP_LIVE.has(o.status),
    );
    if (sister) {
      reasons.push(
        `one approach per group per order (X48): ${sister.counterparty_id} — a sister company of this group — already has a ${sister.status} approach on this stem; the group compares notes and the desk reads as a spammer`,
      );
    }
  }

  // 5. active-thread detection
  const active = ctx.activeNegotiations.find(
    (n) =>
      ACTIVE_NEGOTIATION_STATES.has(n.state) &&
      ((n.imo != null && n.imo === p.imo) || (n.cargo_order_id != null && n.cargo_order_id === p.cargo_order_id)),
  );
  if (active) {
    reasons.push(`active negotiation ${active.id} already covers this vessel/stem — join that thread instead`);
  }

  return {
    verdict: reasons.length ? "block" : "allow",
    reasons,
    flags,
    cooldown_until: cooldownUntil,
  };
}
