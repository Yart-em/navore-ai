import { randomBytes } from "crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Channel } from "@/lib/unipile";

/**
 * Account connection via Unipile hosted auth (SOW F1 — "connect email/WhatsApp").
 *
 * The front door for `channel_accounts`. Everything downstream of that table was
 * already built — `lib/ingest/store.ts` resolves tenant from it, `outreach/send`
 * picks the sending account from it, `backfill/unipile-history` pages an
 * account's history — but nothing ever inserted a row, so nothing could ingest.
 *
 * Two properties this file exists to guarantee:
 *
 * 1. **We never see a broker's credentials.** Unipile's hosted page collects
 *    them; we receive an opaque `account_id`. There is deliberately no code here
 *    that accepts a password, and a connection UI that asks for one would be a
 *    phishing surface pointed at our own customers.
 *
 * 2. **The callback cannot be told which tenant it is for.** A `notify_url` that
 *    believed `{tenant_id, account_id}` from its body would let anyone who can
 *    reach the URL bind their own mailbox to someone else's tenant — a
 *    cross-tenant write, which the SOW ranks as the top failure risk (D4). The
 *    tenant comes from a single-use nonce minted at link-creation time from the
 *    caller's verified JWT, and burned by the database on first use.
 *
 * 3. **The callback cannot be told which ACCOUNT to bind either.** This is the
 *    half a signed token cannot cover, and the half the first version of this
 *    file got wrong: authorising WHO the write is for still let the caller name
 *    any `provider_account_id`, which is the column `lib/ingest/store.ts` uses
 *    to decide whose inbox a message belongs to. So the id is verified against
 *    Unipile's own API before it is stored — if Unipile does not know the
 *    account, nothing is written.
 */

/** A configuration error an operator can fix, as opposed to a vendor outage. */
export class UnipileMisconfigured extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnipileMisconfigured";
  }
}

export class UnipileNotConfigured extends Error {
  constructor() {
    super("UNIPILE_API_KEY not configured — account connection cannot run");
    this.name = "UnipileNotConfigured";
  }
}
export class ConnectStateInvalid extends Error {
  constructor(reason: string) {
    super(`connect state rejected: ${reason}`);
    this.name = "ConnectStateInvalid";
  }
}

/** What a broker picks in the UI. */
export const PROVIDERS = ["gmail", "outlook", "whatsapp", "telegram"] as const;
export type Provider = (typeof PROVIDERS)[number];

/**
 * Provider → (Unipile enum, our `channel_accounts.channel`).
 *
 * ⚠ The Unipile enum values are the one thing in this file not verified against
 * a live account — they are pinned here, in one place, precisely so correcting
 * them is a one-line change rather than a hunt. `channel` values are ours and
 * match the `Channel` union in lib/unipile.ts and the column comment in 0002.
 */
export const PROVIDER_MAP: Record<Provider, { unipile: string; channel: Channel; label: string }> = {
  gmail: { unipile: "GOOGLE", channel: "email", label: "Gmail" },
  outlook: { unipile: "OUTLOOK", channel: "email", label: "Outlook" },
  whatsapp: { unipile: "WHATSAPP", channel: "whatsapp", label: "WhatsApp" },
  telegram: { unipile: "TELEGRAM", channel: "telegram", label: "Telegram" },
};

export function isProvider(v: unknown): v is Provider {
  return typeof v === "string" && (PROVIDERS as readonly string[]).includes(v);
}

/*
 * Two clocks, deliberately different. The Unipile link expires in 30 minutes;
 * the nonce that authorises its callback lives twice as long. A broker who
 * finishes at minute 34 — a password reset, a 2FA device hunt, a phone that had
 * to be found for a QR code — must not have their completed connection dropped
 * on the floor by our own bookkeeping, which is what a single 30-minute budget
 * measured from BEFORE they clicked anything produces.
 */
const LINK_TTL_MS = 30 * 60_000;
const NONCE_TTL_MS = 60 * 60_000;

/**
 * Mint a single-use nonce binding (tenant, provider).
 *
 * Deliberately NOT a signed token. See 0029's header: a MAC authenticates who
 * the write is for and nothing about what it may write, and it stays valid for
 * its whole lifetime — on a public service-role endpoint that is an unlimited
 * insert primitive. The nonce is consumed once, by the database.
 */
export async function mintConnectNonce(
  db: SupabaseClient,
  tenantId: string,
  provider: Provider,
  now = Date.now(),
): Promise<string> {
  const nonce = randomBytes(32).toString("base64url");
  const { error } = await db.from("connect_nonces").insert({
    nonce,
    tenant_id: tenantId,
    provider,
    expires_at: new Date(now + NONCE_TTL_MS).toISOString(),
  });
  if (error) throw new Error(`connect nonce: ${error.message}`);
  return nonce;
}

/**
 * Burn a nonce and recover (tenant, provider), or throw.
 *
 * One conditional UPDATE does the whole job: `consumed_at is null` in the WHERE
 * clause means two concurrent callbacks cannot both win, without a transaction
 * or an advisory lock. A read-then-write would be a race, and the race is the
 * vulnerability.
 */
export async function consumeConnectNonce(
  db: SupabaseClient,
  nonce: string,
  now = new Date(),
): Promise<{ tenantId: string; provider: Provider }> {
  if (typeof nonce !== "string" || nonce.length < 16 || nonce.length > 256) {
    throw new ConnectStateInvalid("malformed");
  }
  const { data, error } = await db
    .from("connect_nonces")
    .update({ consumed_at: now.toISOString() })
    .eq("nonce", nonce)
    .is("consumed_at", null)
    .gt("expires_at", now.toISOString())
    .select("tenant_id, provider")
    .maybeSingle();
  if (error) throw new Error(`connect nonce: ${error.message}`);
  // Unknown, already burned, or expired — all one answer to the caller. Telling
  // them which is a probing oracle.
  if (!data) throw new ConnectStateInvalid("unknown, already used, or expired");
  if (!isProvider(data.provider)) throw new ConnectStateInvalid("unknown provider");
  return { tenantId: data.tenant_id as string, provider: data.provider };
}

/**
 * Put a burned nonce back, for a failure that is OURS.
 *
 * Burning before the outbound call is right — an unauthorised caller must not
 * be able to make us issue Unipile requests. But a 15-second timeout against
 * Unipile would then destroy a connection the broker completed correctly:
 * every retry 401s on the spent nonce, no row is ever written, and the page
 * sits on "Waiting for confirmation…" forever. So a transient failure releases
 * it and the vendor's retry works.
 *
 * Only ever called on a path that wrote nothing. Never on a rejection.
 */
export async function releaseConnectNonce(db: SupabaseClient, nonce: string): Promise<void> {
  await db.from("connect_nonces").update({ consumed_at: null }).eq("nonce", nonce);
}

/**
 * Unipile issues a PER-ACCOUNT DSN (https://apiN.unipile.com:PORT/api/v1); the
 * public default works for nobody's production account. Exported and read per
 * call, not captured at module scope, so every Unipile call site in the repo
 * resolves the same host — `send.ts` and `backfill/unipile-history.ts` used to
 * hardcode it, which meant setting the variable fixed connecting and silently
 * left sending pointed at the wrong host.
 */
export function unipileBase(): string {
  const raw = (process.env.UNIPILE_DSN ?? "https://api.unipile.com/v1").trim().replace(/\/+$/, "");
  // Unipile's dashboard shows the DSN as a bare host:port. Pasted verbatim it
  // produces a URL that fetch rejects with an error naming neither the variable
  // nor the value, so the operator is left guessing. Say it here instead.
  if (!/^https?:\/\//.test(raw)) {
    throw new UnipileMisconfigured(
      `UNIPILE_DSN must include the scheme — got "${raw}", expected something like ` +
        `"https://api8.unipile.com:13443/api/v1"`,
    );
  }
  return raw;
}

/**
 * The DSN without its `/api/v1` suffix, for hosted auth's `api_url` field.
 *
 * Hosted auth builds the OAuth redirect_uri by appending `/api/v1/hosted/...`
 * to whatever `api_url` it is given. Handing it the full base doubles the path
 * (`/api/v1/api/v1/hosted/...`) and Microsoft rejects the request with
 * `invalid_request: redirect_uri is not valid` — only AFTER the broker has
 * picked an account, so it reads as a Microsoft-side failure and is not.
 */
export function unipileOrigin(): string {
  return unipileBase().replace(/\/api\/v1$/, "");
}

/**
 * Call Unipile, and fail with something an operator can act on.
 *
 * Node reports every outbound connection failure as the bare string "fetch
 * failed" — no host, no port, no cause. Surfaced to a broker clicking Connect,
 * that is indistinguishable from a bug in our own code, and it cost an hour of
 * this integration's setup. The host is not a secret; the key is, and is never
 * in the message.
 */
async function unipileFetch(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (e) {
    const cause = (e as { cause?: { code?: string } })?.cause?.code;
    const host = (() => {
      try {
        return new URL(url).host;
      } catch {
        return "(unparseable URL)";
      }
    })();
    throw new UnipileMisconfigured(
      `could not reach Unipile at ${host}${cause ? ` (${cause})` : ""} — check UNIPILE_DSN`,
    );
  }
}


/**
 * The API key, or a refusal.
 *
 * Trimmed, because a value pasted into a dashboard field carries a trailing
 * newline more often than not — and Unipile answers a whitespace-padded key
 * with `missing_credentials`, which reads as "you sent no key" rather than
 * "your key has a newline on it". A whitespace-only value is treated as absent,
 * not sent: `!apiKey` is false for " " and that difference cost a live debug.
 */
function unipileKey(): string {
  const raw = process.env.UNIPILE_API_KEY ?? "";
  let key = raw.trim();
  // A value pasted into a dashboard field arrives quoted more often than anyone
  // expects — `"abc"` and `'abc'` both look right in the UI and are both wrong
  // on the wire. Unipile answers either with `missing_credentials`, which reads
  // as "you sent no key" and sends you looking in the wrong place entirely.
  if (key.length >= 2 && ((key.startsWith('"') && key.endsWith('"')) || (key.startsWith("'") && key.endsWith("'")))) {
    key = key.slice(1, -1).trim();
  }
  if (!key) throw new UnipileNotConfigured();
  return key;
}

/**
 * A description of the key that reveals nothing about it.
 *
 * Length and shape are what separate "wrong key" from "mangled key", and
 * neither leaks the secret. Without this, a 401 sends an operator to check a
 * variable that is set, looks correct in the dashboard, and is not the problem.
 */
function keyShape(): string {
  const raw = process.env.UNIPILE_API_KEY ?? "";
  const key = unipileKeySafe();
  const notes: string[] = [`length ${key.length}`];
  if (raw !== raw.trim()) notes.push("had surrounding whitespace (stripped)");
  if (raw.trim() !== key) notes.push("had surrounding quotes (stripped)");
  if (/\s/.test(key)) notes.push("CONTAINS whitespace inside — almost certainly truncated or joined");
  return notes.join(", ");
}
function unipileKeySafe(): string {
  try {
    return unipileKey();
  } catch {
    return "";
  }
}

export interface HostedAuthLink {
  url: string;
  expiresAt: string;
}

/**
 * Ask Unipile for a hosted-auth URL. The broker completes authentication on
 * Unipile's page; we are handed an account id by the callback afterwards.
 *
 * `notifyUrl` carries the nonce as a query parameter. It is NOT also stored as
 * the Unipile account `name`: the name is visible in Unipile's dashboard, and a
 * single-use credential does not belong on a label.
 */
export async function createHostedAuthLink(opts: {
  provider: Provider;
  state: string;
  notifyUrl: string;
  successRedirect: string;
  failureRedirect: string;
  now?: Date;
}): Promise<HostedAuthLink> {
  const apiKey = unipileKey();

  const expiresOn = new Date((opts.now?.getTime() ?? Date.now()) + LINK_TTL_MS).toISOString();
  const res = await unipileFetch(`${unipileBase()}/hosted/accounts/link`, {
    method: "POST",
    signal: AbortSignal.timeout(20_000),
    headers: { "x-api-key": apiKey, "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      type: "create",
      providers: [PROVIDER_MAP[opts.provider].unipile],
      api_url: unipileOrigin(),
      expiresOn,
      notify_url: `${opts.notifyUrl}?state=${encodeURIComponent(opts.state)}`,
      success_redirect_url: opts.successRedirect,
      failure_redirect_url: opts.failureRedirect,
    }),
  });
  if (!res.ok) {
    // The status and body matter: 401 is the key, 404 is usually a DSN missing
    // its /api/v1 suffix. Both are the operator's to fix and neither is secret.
    const body = (await res.text()).slice(0, 200);
    // 401 from a reachable host is always one of two things, and neither is
    // guessable from Unipile's own wording ("missing_credentials" reads as
    // "you sent nothing" even when a key was sent).
    const hint =
      res.status === 401
        ? ` — the key we sent (${keyShape()}) was not accepted by this DSN. It is either mangled, or it belongs to a different Unipile account than ${unipileBase()}. A key generated from the same dashboard page that shows this DSN is guaranteed to pair.`
        : res.status === 404
          ? " — the DSN is probably missing its /api/v1 suffix"
          : "";
    throw new UnipileMisconfigured(
      `Unipile hosted-auth returned ${res.status} from ${unipileBase()}: ${body}${hint}`,
    );
  }
  const payload = (await res.json()) as { url?: string };
  if (!payload.url) throw new Error("Unipile hosted-auth returned no url");
  return { url: payload.url, expiresAt: expiresOn };
}

/**
 * The callback body, reduced to what we are willing to believe from it.
 * Note what is NOT here: tenant_id. That comes from the nonce only.
 */
export interface NotifyPayload {
  status: string;
  accountId: string;
  state: string | null;
}

export function parseNotify(body: unknown, urlState: string | null): NotifyPayload | null {
  const b = (body ?? {}) as Record<string, unknown>;
  const accountId = b.account_id ?? b.accountId;
  const status = b.status ?? b.event;
  if (typeof accountId !== "string" || !accountId) return null;
  // The URL is the only carrier. A body-supplied nonce was a second, weaker
  // door: the body is fully attacker-controlled, and `name` is echoed by
  // Unipile from a field visible in their dashboard.
  return {
    status: typeof status === "string" ? status : "UNKNOWN",
    accountId,
    state: urlState,
  };
}

/**
 * Ask Unipile whether this account id is real and ours.
 *
 * The `what` check. Without it, whoever holds a nonce can bind any string —
 * including `"unknown"`, which `lib/unipile.ts` falls back to when a webhook
 * payload does not match a known shape, and which would therefore have captured
 * real traffic. Unipile only knows accounts created under our API key, so a
 * successful lookup is proof the id came out of a hosted-auth flow we started.
 *
 * Returns null when Unipile says 404. Throws on anything else — a lookup we
 * could not complete must not be read as "the account is fine".
 */
export async function fetchUnipileAccount(
  accountId: string,
): Promise<{ id: string; type: string | null; emails: string[]; handles: string[] } | null> {
  const apiKey = unipileKey();
  const res = await unipileFetch(`${unipileBase()}/accounts/${encodeURIComponent(accountId)}`, {
    signal: AbortSignal.timeout(15_000),
    headers: { "x-api-key": apiKey, accept: "application/json" },
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Unipile account lookup ${res.status}`);
  const payload = (await res.json()) as {
    id?: string;
    type?: string;
    provider?: string;
    name?: string;
    connection_params?: Record<string, { username?: string; email?: string; phone?: string; id?: string }>;
  };
  if (!payload?.id) return null;

  /*
   * THE MAILBOX'S OWN ADDRESS — the single most consequential field in this
   * response, and it was being discarded.
   *
   * `lib/ingest/store.ts` derives `is_own_origin` by matching a message's
   * sender against `channel_accounts.identity.{emails,handles}`. Nothing in the
   * repo ever wrote those keys, so the list was permanently empty and the guard
   * collapsed to `direction === "outbound"` — which, for EMAIL payloads, is
   * never true: Unipile's mail events carry `from_attendee`/`folders`, not the
   * chat-shaped `is_sender`/`from_me` that `lib/unipile.ts` reads.
   *
   * `is_own_origin = false` is the sole gate on `lib/market/release.ts:414` and
   * `lib/pipeline/anonymize.ts:162`. So every email a broker SENT from a
   * connected mailbox was ingested as inbound counterparty intel and released
   * to every rival firm on the shared plane with vessel and cargo identity
   * intact — and fed back to the desk as corroboration of its own bid. That is
   * precisely the loop the guard is named for.
   *
   * No attacker needed; it fires on the first mailbox connected.
   */
  const cp = Object.values(payload.connection_params ?? {});
  const emails = new Set<string>();
  const handles = new Set<string>();
  for (const v of cp) {
    for (const candidate of [v?.username, v?.email]) {
      if (typeof candidate === "string" && candidate.includes("@")) emails.add(candidate.toLowerCase());
    }
    for (const candidate of [v?.phone, v?.id]) {
      if (typeof candidate === "string" && candidate && !candidate.includes("@")) handles.add(candidate.toLowerCase());
    }
  }
  // `name` is where Unipile puts the address for several providers.
  if (typeof payload.name === "string" && payload.name.includes("@")) emails.add(payload.name.toLowerCase());
  /*
   * The type is REPORTED, not enforced. PROVIDER_MAP's Unipile enum values are
   * the one thing in this file not verified against a live account, and
   * refusing a connection on an unverified constant would break every real
   * sign-in to protect against a case the nonce already narrows to "an account
   * under our own API key". It goes into the audit log instead, where a
   * mismatch is visible without being fatal.
   */
  return {
    id: payload.id,
    type: payload.type ?? payload.provider ?? null,
    emails: [...emails],
    handles: [...handles],
  };
}

/**
 * Does this notification mean "an account now exists"?
 *
 * Fails closed on anything unrecognised: a status we have never seen must not
 * create an account row. The explicit failure vocabulary is checked FIRST, so a
 * future `CREATION_FAILED_AFTER_SUCCESSFUL_AUTH`-shaped string cannot slip
 * through on a substring match.
 */
const FAILURE_WORDS = /FAIL|ERROR|ABORT|EXPIR|TIMEOUT|CANCEL|DELET|DISCONNECT|CREDENTIALS/;
export function isSuccess(status: string): boolean {
  const up = status.toUpperCase();
  if (FAILURE_WORDS.test(up)) return false;
  // RECONNECTED carries no "SUCCESS" but is exactly the case that must revive a
  // previously revoked row — see decideBind.
  return up.includes("SUCCESS") || up === "RECONNECTED" || up === "OK";
}

/** What to do with a successful notification, given what is already in the table. */
export type BindDecision =
  | { action: "insert" }
  | { action: "reactivate" }
  | { action: "noop" }
  | { action: "conflict" };

/**
 * `channel_accounts` is unique on (provider, provider_account_id) GLOBALLY, and
 * `lib/ingest/store.ts` resolves the owning tenant from that key alone. So the
 * collision case is not a housekeeping detail — it decides whose inbox a
 * mailbox's mail lands in.
 *
 * - no row            → insert
 * - our row, revoked  → reactivate (reconnect after a disconnect; without this
 *                       the row stays revoked, ingest resolves nothing, and the
 *                       broker sees a connected mailbox delivering silence)
 * - our row, active   → noop (Unipile may notify more than once)
 * - ANOTHER tenant's  → conflict. Never reassign: flipping tenant_id here would
 *                       hand one desk's inbound traffic to another desk.
 */
export function decideBind(
  existing: { tenant_id: string; status: string } | null,
  tenantId: string,
): BindDecision {
  if (!existing) return { action: "insert" };
  if (existing.tenant_id !== tenantId) return { action: "conflict" };
  /*
   * A REVOKED row is frozen here too, not just on the status webhook.
   *
   * `revoked` is only ever written by a human pressing Disconnect, and the
   * account feed was hardened to respect that for any incoming vendor status.
   * This door was left open: a late or replayed callback — the broker clicks
   * Connect, gives up, clicks Disconnect, and Unipile's notify lands afterwards
   * — took the reactivate branch and put the mailbox back to `active`. Ingest
   * then attributes its mail again and `outreach/send` can pick it as a SENDING
   * account. The last human act was Disconnect; the callback replayed an
   * earlier one.
   *
   * Reconnecting is still possible: it goes through /connect, which mints a new
   * nonce, and the conflict is reported rather than silently resolved.
   */
  if (existing.status === "revoked") return { action: "conflict" };
  return existing.status === "active" ? { action: "noop" } : { action: "reactivate" };
}

/**
 * The row a successful connection writes.
 *
 * Extracted from the route so it can be tested. `provider` is the literal
 * "unipile" — the integration, per 0002's column comment — and `channel` comes
 * from PROVIDER_MAP, never from the provider name. Storing "gmail" in either
 * column makes `lib/ingest/store.ts`'s `.eq("provider","unipile")` lookup miss,
 * which is a silent total ingestion failure, and it was invisible to every test
 * that only checked the map.
 */
export function buildAccountRow(
  tenantId: string,
  provider: Provider,
  accountId: string,
  identity: { emails?: string[]; handles?: string[] } = {},
) {
  return {
    tenant_id: tenantId,
    provider: "unipile" as const,
    channel: PROVIDER_MAP[provider].channel,
    provider_account_id: accountId,
    status: "active" as const,
    // Gmail and Outlook are both channel `email`; without this the UI cannot
    // tell one card from the other. Additive to the {emails, handles} shape
    // `lib/ingest/store.ts` reads.
    /*
     * `emails`/`handles` are what `lib/ingest/store.ts` matches a sender
     * against to set `is_own_origin`. Without them the echo-chamber guard is
     * dead and a desk's own sent mail reaches the shared market plane.
     * `hosted_provider` is ours, for telling Gmail from Outlook in the UI.
     */
    identity: {
      hosted_provider: provider,
      emails: identity.emails ?? [],
      handles: identity.handles ?? [],
    },
  };
}

/**
 * Merge an identity rather than replacing it.
 *
 * The reactivate path wrote the whole `identity` column, which was harmless
 * only while nothing populated it. The moment own-origin addresses are stored,
 * one reconnect would wipe them and silently re-open the echo chamber.
 */
export function mergeIdentity(
  existing: unknown,
  next: { hosted_provider?: string; emails?: string[]; handles?: string[] },
): Record<string, unknown> {
  const prev = (existing ?? {}) as { emails?: string[]; handles?: string[] };
  const union = (a: string[] = [], b: string[] = []) => [...new Set([...a, ...b])];
  return {
    ...(prev as Record<string, unknown>),
    ...next,
    emails: union(prev.emails, next.emails),
    handles: union(prev.handles, next.handles),
  };
}

/**
 * X33.2 — the rekey case. Reconnecting an account makes Unipile mint a NEW
 * provider_account_id, so decideBind sees "no row" and a second insert would
 * leave the desk with TWO rows for one mailbox: the stale one (which every
 * send 404s against) and the new one. The re-resolution: same tenant, same
 * channel, and a PROVEN identity overlap (an email address or handle in
 * common) — then the existing row is re-keyed to the new provider id, never
 * duplicated.
 *
 * Revoked rows are never re-keyed: a human's Disconnect outranks a vendor's
 * reconnect, always. No identity overlap → no candidate: a rekey is proven
 * or it does not happen.
 */
export function findRekeyCandidate(
  accounts: {
    id: string;
    tenant_id: string;
    channel: string;
    provider_account_id: string;
    status: string;
    identity: { emails?: string[]; handles?: string[] } | null;
  }[],
  tenantId: string,
  channel: string,
  identity: { emails?: string[]; handles?: string[] },
): { id: string; provider_account_id: string } | null {
  const next = new Set(
    [...(identity.emails ?? []), ...(identity.handles ?? [])].map((s) => s.trim().toLowerCase()).filter(Boolean),
  );
  if (!next.size) return null;
  for (const a of accounts) {
    if (a.tenant_id !== tenantId || a.channel !== channel) continue;
    if (a.status === "revoked") continue;
    const old = [...(a.identity?.emails ?? []), ...(a.identity?.handles ?? [])].map((s) => s.trim().toLowerCase());
    if (old.some((x) => next.has(x))) return { id: a.id, provider_account_id: a.provider_account_id };
  }
  return null;
}

/**
 * Revoke one account, scoped to its owner.
 *
 * A helper rather than four chained calls in the route, because the
 * `.eq("tenant_id", ...)` is the only thing standing between a service-role
 * update and a cross-tenant revoke primitive — and a line that load-bearing
 * should be somewhere a test can reach it.
 */
export async function revokeAccount(
  db: SupabaseClient,
  id: string,
  tenantId: string,
): Promise<{ id: string; provider_account_id: string } | null> {
  const { data, error } = await db
    .from("channel_accounts")
    .update({ status: "revoked" })
    .eq("id", id)
    .eq("tenant_id", tenantId)
    .select("id, provider_account_id")
    .maybeSingle();
  if (error) throw new Error(`revoke: ${error.message}`);
  return (data as { id: string; provider_account_id: string } | null) ?? null;
}

/**
 * Tell Unipile to stop delivering for an account.
 *
 * Without this, "Disconnect" is local bookkeeping only: Unipile keeps posting
 * webhooks, `lib/ingest/store.ts` writes the verbatim body to R2 under the
 * `unassigned` prefix before it ever checks the account, and the broker keeps
 * being billed for a mailbox they believe they detached. Best-effort by design
 * — the local revoke is what the user asked for and it must not fail because a
 * vendor API is down — so the caller reports the outcome rather than throwing.
 */
export async function deleteUnipileAccount(accountId: string): Promise<boolean> {
  let apiKey: string;
  try {
    apiKey = unipileKey(); // same trim, same refusal, as every other call site
  } catch {
    return false;
  }
  try {
    const res = await unipileFetch(`${unipileBase()}/accounts/${encodeURIComponent(accountId)}`, {
      method: "DELETE",
      signal: AbortSignal.timeout(15_000),
      headers: { "x-api-key": apiKey, accept: "application/json" },
    });
    return res.ok || res.status === 404; // already gone is the outcome we wanted
  } catch {
    return false;
  }
}
