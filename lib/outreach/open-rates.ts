/**
 * X25.8 — what counts as an OPEN. The desk opens its own mail (every outbound
 * CCs the desk), so a raw open count is ~100% and means nothing. The rollup
 * distinguishes:
 *
 *   any_open      — every pixel fetch (the vanity metric; never read alone)
 *   machine_open  — Apple MPP / Google image-proxy prefetches, classified by
 *                   user_agent and reported separately (no human fired them)
 *   real_open     — two measures, both reported: the conservative two-IP floor
 *                   (≥2 distinct non-desk, non-machine IPs on one tracking_id)
 *                   and the sharper desk-exclusion (any open from a non-desk,
 *                   non-machine IP — corporate proxies can collapse a real
 *                   reader into one IP seen before, which is why the floor
 *                   exists at all)
 *
 * The desk-IP set is LEARNED, not configured: opens that arrive within 10
 * minutes of the send, repeatedly across distinct sends, are the CC copy —
 * they land in desk_ips (0083) and stop counting as engagement from then on.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

export interface ReceiptForRollup {
  outreach_id: string | null;
  kind: string;          // opened | clicked | delivered | bounced | failed | read…
  occurred_at: string;
  ip: string | null;
  user_agent: string | null;
}

export interface CampaignRollup {
  key: string;
  sent: number;
  delivered: number;
  any_open: number;
  machine_open: number;
  real_open_two_ip: number;
  real_open_desk_excluded: number;
  replied: number;
  desk_only_opens: number; // sends whose ONLY opens are desk self-opens — never engagement
}

const MACHINE_UA = /googleimageproxy|apple mail|apple-mail|mpp|mailprivacyprotection|fetchmail|python-requests|bot\b|crawler|spider/i;

export function isMachineOpen(userAgent: string | null): boolean {
  if (!userAgent) return false; // absent UA is not classified as a machine — unknown, not counted either way
  return MACHINE_UA.test(userAgent);
}

export function classifyOpens(
  opens: { ip: string | null; user_agent: string | null }[],
  deskIps: Set<string>,
): { any: number; machine: number; realTwoIp: boolean; realDeskExcluded: boolean; deskOnly: boolean } {
  const machine = opens.filter((o) => isMachineOpen(o.user_agent));
  const human = opens.filter((o) => !isMachineOpen(o.user_agent));
  const humanIps = new Set(human.map((o) => o.ip).filter((x): x is string => !!x));
  const nonDeskIps = [...humanIps].filter((ip) => !deskIps.has(ip));
  return {
    any: opens.length,
    machine: machine.length,
    realTwoIp: nonDeskIps.length >= 2,
    realDeskExcluded: nonDeskIps.length >= 1,
    deskOnly: humanIps.size > 0 && nonDeskIps.length === 0,
  };
}

/**
 * The rollup per campaign (the campaign key is the outreach row's campaign
 * tag or "all"). sends carry sent_at; receipts ride per outreach_id.
 */
export function openRateRollup(
  sends: { id: string; campaign: string; sent_at: string }[],
  receipts: ReceiptForRollup[],
  deskIps: Set<string>,
  replies?: Set<string>, // outreach_ids with a counterparty reply
): CampaignRollup[] {
  const byCampaign = new Map<string, { sends: typeof sends; receipts: ReceiptForRollup[] }>();
  for (const s of sends) {
    const cur = byCampaign.get(s.campaign) ?? { sends: [], receipts: [] };
    cur.sends.push(s);
    byCampaign.set(s.campaign, cur);
  }
  const receiptsByOutreach = new Map<string, ReceiptForRollup[]>();
  for (const r of receipts) {
    if (!r.outreach_id) continue;
    receiptsByOutreach.set(r.outreach_id, [...(receiptsByOutreach.get(r.outreach_id) ?? []), r]);
  }
  return [...byCampaign.entries()].map(([key, { sends: ss }]) => {
    let delivered = 0, anyOpen = 0, machineOpen = 0, realTwoIp = 0, realDeskExcl = 0, deskOnly = 0;
    for (const s of ss) {
      const rs = receiptsByOutreach.get(s.id) ?? [];
      if (rs.some((r) => r.kind === "delivered" || r.kind === "opened" || r.kind === "clicked")) delivered++;
      const opens = rs.filter((r) => r.kind === "opened" || r.kind === "open");
      if (opens.length) anyOpen++;
      const c = classifyOpens(opens, deskIps);
      machineOpen += c.machine > 0 ? 1 : 0;
      if (c.realTwoIp) realTwoIp++;
      if (c.realDeskExcluded) realDeskExcl++;
      if (c.deskOnly) deskOnly++;
    }
    return {
      key,
      sent: ss.length,
      delivered,
      any_open: anyOpen,
      machine_open: machineOpen,
      real_open_two_ip: realTwoIp,
      real_open_desk_excluded: realDeskExcl,
      replied: replies ? ss.filter((s) => replies.has(s.id)).length : 0,
      desk_only_opens: deskOnly,
    };
  });
}

/** The desk-IP learner: an open within 10 minutes of the send is the CC copy
 *  when it repeats across distinct sends (same IPs daily). ≥2 distinct sends
 *  with a prompt open from the same IP → desk_ips. */
export async function learnDeskIps(db: SupabaseClient, tenantId: string): Promise<{ learned: number; errors: string[] }> {
  const { data: sends, error: sErr } = await db
    .from("outreach_log")
    .select("id, sent_at")
    .eq("tenant_id", tenantId)
    .not("sent_at", "is", null)
    .limit(500);
  if (sErr) return { learned: 0, errors: [sErr.message] };
  const sentAtById = new Map((sends ?? []).map((s) => [s.id as string, Date.parse(s.sent_at as string)]));
  const { data: receipts, error: rErr } = await db
    .from("message_receipts")
    .select("outreach_id, ip, occurred_at, kind")
    .eq("tenant_id", tenantId)
    .in("outreach_id", [...sentAtById.keys()])
    .limit(2000);
  if (rErr) return { learned: 0, errors: [rErr.message] };
  const promptOpensByIp = new Map<string, Set<string>>();
  for (const r of receipts ?? []) {
    if (r.kind !== "opened" && r.kind !== "open") continue;
    if (!r.ip || !r.outreach_id) continue;
    const sentAt = sentAtById.get(r.outreach_id as string);
    if (sentAt == null) continue;
    const delta = Date.parse(r.occurred_at as string) - sentAt;
    if (delta >= 0 && delta <= 10 * 60_000) {
      const set = promptOpensByIp.get(r.ip as string) ?? new Set<string>();
      set.add(r.outreach_id as string);
      promptOpensByIp.set(r.ip as string, set);
    }
  }
  let learned = 0;
  const errors: string[] = [];
  for (const [ip, outreachIds] of promptOpensByIp) {
    if (outreachIds.size < 2) continue; // one prompt open is luck; two is a pattern
    const { error } = await db.from("desk_ips").upsert({
      tenant_id: tenantId,
      ip,
      evidence: `cc-open within 10 min of send, ${outreachIds.size} distinct sends`,
    }, { onConflict: "tenant_id,ip" });
    if (error) errors.push(`${ip}: ${error.message}`);
    else learned++;
  }
  return { learned, errors };
}
