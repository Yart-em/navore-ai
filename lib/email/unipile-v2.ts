import type { SyncApi } from "@/lib/email/sync";

/**
 * Unipile v2 adapter (Artem go-ahead, 2026-08-11) — v2 is a SEPARATE
 * platform (new signup, new key; v1 keys 401 on it — probe-verified), and it
 * has what v1 structurally lacks: real per-folder email listing
 * (GET /v2/:account_id/folders/:folder_id/emails). Account ids SURVIVE the
 * dashboard migration, so the channel_accounts bindings carry over.
 *
 * This adapter translates the sync's v1-style calls (path + params with
 * account_id/folder_id) into v2 URL shapes, so runEmailSync needs zero
 * logic changes. Cutover is env-gated per account:
 *
 *   UNIPILE_V2_API_KEY  — the v2 application key (paste-day enabler)
 *   UNIPILE_V2_BASE     — default https://api.unipile.com/v2
 *   UNIPILE_V2_ACCOUNTS — comma-list of provider account ids, or "*"
 *
 * KNOWN CUTOVER SEMANTICS, decided not discovered:
 *  - v2 `id` carries what v1 called provider_id (migration doc). The known-id
 *    dedup stop-rule (i) therefore won't match v1-era rows — the DATE
 *    watermark (stop-rule ii) is what bounds re-ingest on flat/spam sweeps.
 *  - Folders never swept under v1 have NO watermark: their backlog ingesting
 *    is the POINT (rule-filed mail v1 never served). Pre-v1-outage mail in
 *    those folders may duplicate rows ingested via the old flat corpus —
 *    day-one verification runs ONE folder first and counts duplicates
 *    before enabling the rest (the X22 verify-before-trust doctrine).
 */

export const UNIPILE_V2_DEFAULT_BASE = "https://api.unipile.com/v2";

/** UNIPILE_V2_ACCOUNTS is a MAPPING, "v1id=acc_v2id,..." — channel_accounts
 *  keeps its v1 ids (webhooks, R2 keys, rollback all stay coherent); the
 *  adapter translates at the wire. Live-verified 2026-08-11: v2 account ids
 *  are acc_-prefixed and the v1 id 400s on the path pattern. */
export function v2AccountMap(): Map<string, string> {
  const map = new Map<string, string>();
  for (const pair of (process.env.UNIPILE_V2_ACCOUNTS ?? "").split(",")) {
    const [v1, v2] = pair.split("=").map((x) => x.trim());
    if (v1 && v2 && /^acc_/.test(v2)) map.set(v1, v2);
  }
  return map;
}

export function v2Enabled(accountId: string): boolean {
  if (!process.env.UNIPILE_V2_API_KEY) return false;
  return v2AccountMap().has(accountId);
}

/** v1-style (path, params) → v2 URL. Exported for tests. */
export function v2Url(base: string, path: string, params: Record<string, string>): string {
  const account = params.account_id;
  if (!account) throw new Error(`v2 translation: account_id required for ${path}`);
  const rest: string[][] = Object.entries(params).filter(([k]) => !["account_id", "folder_id"].includes(k));
  let p: string;
  if (path === "folders" || path === "email_folders") {
    p = `${account}/folders`;
  } else if (path === "emails" && params.folder_id) {
    // THE endpoint v1 lacked: per-folder listing
    p = `${account}/folders/${encodeURIComponent(params.folder_id)}/emails`;
  } else if (path === "emails") {
    p = `${account}/emails`;
  } else {
    throw new Error(`v2 translation: unmapped path ${path}`);
  }
  const url = new URL(`${base.replace(/\/+$/, "")}/${p}`);
  for (const [k, v] of rest) url.searchParams.set(k, v);
  return url.toString();
}

/** v2 envelopes are {data:[...]} (live-verified) — the seam speaks v1's
 *  {items:[...]}; roles arrive UPPERCASE (sync's role regex is /i). */
export function v2Normalize(payload: Record<string, unknown>): Record<string, unknown> {
  if (Array.isArray(payload.data) && payload.items == null) {
    const items = (payload.data as Record<string, unknown>[]).map((it) =>
      it.object === "EmailFolder" ? { ...it, role: typeof it.role === "string" ? it.role.toLowerCase() : null } : it);
    return { ...payload, items };
  }
  return payload;
}

export function unipileApiV2(): SyncApi {
  const apiKey = process.env.UNIPILE_V2_API_KEY;
  if (!apiKey) throw new Error("UNIPILE_V2_API_KEY not configured");
  const base = process.env.UNIPILE_V2_BASE ?? UNIPILE_V2_DEFAULT_BASE;
  const map = v2AccountMap();
  return async (path, params) => {
    const v1Account = params.account_id;
    const v2Account = v1Account ? map.get(v1Account) : undefined;
    if (v1Account && !v2Account) throw new Error(`v2: no acc_ mapping for ${v1Account} in UNIPILE_V2_ACCOUNTS`);
    const translated = v2Account ? { ...params, account_id: v2Account } : params;
    const res = await fetch(v2Url(base, path, translated), {
      headers: { "x-api-key": apiKey, accept: "application/json" },
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`Unipile v2 ${path} ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return v2Normalize((await res.json()) as Record<string, unknown>);
  };
}
