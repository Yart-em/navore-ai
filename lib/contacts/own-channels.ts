import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * X47.D.29 — THE OWN-CHANNEL WALL (Artem's rule, 2026-08-11): anything the
 * desk connects via /connect is ignored EVERYWHERE as a counterparty
 * channel. Source of truth = channel_accounts.identity (emails + handles —
 * the same source is_own_origin already trusts), across ALL statuses (a
 * revoked connection is still the desk), plus OWN_CHANNEL_EXTRAS
 * (comma-list) for desk identities that are never "connected" — Artem's
 * personal +41 76 593 5703 lives there.
 *
 * The live incident this kills: the signature harvester stored
 * "Aleksey Petrukhin +371 27 162286" — a CONNECTED desk WhatsApp — as a TNS
 * counterparty channel (quoted reply chains carry the desk's own signature
 * block). 7 contacts held desk numbers when the wall was written.
 */

export interface OwnChannelWall {
  emails: Set<string>;
  digits: Set<string>;
}

const addTo = (wall: OwnChannelWall, raw: string) => {
  const s = raw.trim().toLowerCase();
  if (!s) return;
  if (s.includes("@")) wall.emails.add(s);
  const d = s.replace(/[^\d]/g, "");
  if (d.length >= 7) wall.digits.add(d);
};

export async function loadOwnChannelWall(db: SupabaseClient, tenantId: string): Promise<OwnChannelWall> {
  const wall: OwnChannelWall = { emails: new Set(), digits: new Set() };
  const { data, error } = await db
    .from("channel_accounts")
    .select("identity")
    .eq("tenant_id", tenantId);
  if (error) throw new Error(`own-channel wall: ${error.message}`);
  for (const r of data ?? []) {
    const id = (r.identity ?? {}) as { emails?: string[]; handles?: string[] };
    for (const e of id.emails ?? []) addTo(wall, String(e));
    for (const h of id.handles ?? []) addTo(wall, String(h));
  }
  for (const x of (process.env.OWN_CHANNEL_EXTRAS ?? "").split(",")) addTo(wall, x);
  return wall;
}

/** Is this email/phone/handle one of the desk's own? Emails by lowercase
 *  form, phones by digits (the NEW-7 format-divergence lesson). */
export function isOwnChannel(wall: OwnChannelWall, value: string): boolean {
  const s = value.trim().toLowerCase();
  if (s.includes("@") && wall.emails.has(s)) return true;
  const d = s.replace(/[^\d]/g, "");
  return d.length >= 7 && wall.digits.has(d);
}
