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
 *   3. Cooldown: the counterparty was contacted within the cooldown window —
 *      org-wide, across users and threads.
 *   4. Duplicate-contact blocking: an open proposal or sent message already
 *      covers this counterparty + vessel + stem.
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
  /** outreach_log rows for this counterparty, newest first. */
  recentOutreach: {
    status: string;
    sent_at: string | null;
    created_at?: string;
    imo: number | null;
    cargo_order_id: string | null;
  }[];
  /** negotiations considered active for the same vessel/stem. */
  activeNegotiations: { id: string; imo: number | null; cargo_order_id: string | null; state: string }[];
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

export function evaluateGuardrails(p: GuardrailProposal, ctx: GuardrailContext): GuardrailVerdict {
  const now = ctx.now ?? new Date();
  const cooldownHours = ctx.cooldownHours ?? 72;
  const dupDays = ctx.duplicateWindowDays ?? 14;
  const reasons: string[] = [];
  const flags: string[] = [];

  // 1. sanctions — hard blocks
  if (ctx.company?.sanctions_status === "flagged") reasons.push("company is sanctions-flagged");
  if (ctx.contact?.sanctions_status === "flagged") reasons.push("contact is sanctions-flagged");
  if (ctx.vessel?.sanctions_status === "flagged") reasons.push("vessel is sanctions-flagged");
  if (ctx.company?.sanctions_status !== "clear") flags.push(`company screening state: ${ctx.company?.sanctions_status ?? "unknown"}`);
  if (ctx.vessel && ctx.vessel.sanctions_status !== "clear") flags.push(`vessel screening state: ${ctx.vessel?.sanctions_status ?? "unknown"}`);

  // 2. unconfirmed contact
  if (p.contact_id && ctx.contact && ctx.contact.confirmed_by_user !== true) {
    reasons.push("contact is not user-confirmed (F5: confirmation required before first outreach)");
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
