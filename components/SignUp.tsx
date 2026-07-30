"use client";

import { useMemo, useState } from "react";
import { Icon } from "./Icon";
import { supabaseBrowser, isConfigured } from "@/lib/ui/client";
import { checkPassword, deskNameFromEmail } from "@/lib/auth/password";
import { RuleList } from "./ResetPassword";

/**
 * Create an account, and with it a desk of your own.
 *
 * Shape taken from the reference flows (Refero: Manus, Grammarly, Skiff, Pitch,
 * Airtable). Four things they all do, and all four are here:
 *
 *  1. **Requirements shown as a live checklist**, not as one sentence after a
 *     rejected submit. Manus, Grammarly and Skiff all validate as you type.
 *  2. **A confirm field with its own mismatch message** (Pitch, Descript, X).
 *     Typo-ing a password you cannot see, into an account you cannot yet get
 *     back into, is the single most expensive mistake available on this screen.
 *  3. **"Account exists" handled explicitly** (Grammarly) — with a route back
 *     to sign-in rather than a dead end.
 *  4. **The workspace is created as part of signing up** (Airtable, Glorify),
 *     not as a second mystery step.
 *
 * ── Where the password goes ──────────────────────────────────────────────
 *
 * Straight to Supabase from the browser. It never touches a Navore server, so
 * it cannot land in a request log or an exception trace. Provisioning runs
 * afterwards, authenticated by the resulting token.
 */
export function SignUp({
  onSignIn,
  onReset,
  initialEmail = "",
}: {
  /** Carries the typed address across, so the user does not retype it. */
  onSignIn: (email?: string) => void;
  onReset: (email?: string) => void;
  initialEmail?: string;
}) {
  const [email, setEmail] = useState(initialEmail);
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [deskName, setDeskName] = useState("");
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [exists, setExists] = useState(false);
  const [sentTo, setSentTo] = useState<string | null>(null);
  /** Requirements stay hidden until they start typing — an untouched form
   *  covered in red is a scolding, not guidance. */
  const [touched, setTouched] = useState(false);
  const configured = isConfigured();

  const check = useMemo(() => checkPassword(password, email), [password, email]);
  const mismatch = confirm.length > 0 && confirm !== password;
  const canSubmit = configured && !busy && check.ok && confirm === password && email.includes("@");

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const db = supabaseBrowser();
    if (!db || !canSubmit) return;
    setBusy(true); setErr(null); setExists(false);

    const addr = email.trim().toLowerCase();
    const { data, error } = await db.auth.signUp({
      email: addr,
      password,
      options: {
        // Back into the app after they confirm, not to a bare origin.
        emailRedirectTo: typeof window !== "undefined" ? `${window.location.origin}/` : undefined,
      },
    });

    if (error) {
      setBusy(false);
      /*
       * Supabase says "User already registered" for a duplicate. Surfacing that
       * verbatim is both unhelpful and a small enumeration oracle; what the
       * person needs is the way OUT of the dead end, which is the sign-in link.
       */
      if (/already registered|already exists/i.test(error.message)) {
        setExists(true);
        setErr(null);
        return;
      }
      setErr(error.message);
      return;
    }

    /*
     * Two legitimate outcomes, and the difference is a project setting:
     *
     *  - Confirm-email OFF → a session comes back and we can provision now.
     *  - Confirm-email ON  → `session` is null and there is nothing to
     *    authenticate a provision call with. We say "check your inbox"; the
     *    desk is created on their first real sign-in instead.
     *
     * Handling only the first is the classic version of this bug: it works on
     * the developer's project, where confirmation is off, and strands every
     * real user on a project where it is on.
     */
    /*
     * A DUPLICATE, disguised as a success.
     *
     * With email confirmation ON, GoTrue does not return "User already
     * registered" — that would be an enumeration oracle. It returns SUCCESS,
     * with no session and an EMPTY `identities` array. So the string match
     * above never fires on the very configuration this flow was built around,
     * and the user was shown "Check your inbox" for an account that already
     * exists, whose password was NOT changed. They wait for mail that never
     * usefully arrives, then cannot sign in with what they just typed.
     *
     * `identities: []` is the documented tell. We still do not say "that email
     * is taken" outright — the message below is true for both cases and names
     * the way out either way, so the oracle stays closed.
     */
    const noIdentities = Array.isArray(data.user?.identities) && data.user!.identities!.length === 0;

    if (!data.session) {
      setBusy(false);
      if (noIdentities) { setExists(true); return; }
      // Carried across the round trip; app/page.tsx picks it up on first sign-in.
      if (deskName.trim()) rememberPendingDeskName(deskName);
      setSentTo(addr);
      return;
    }

    try {
      await provisionDesk(data.session.access_token, deskName || null);
      clearPendingDeskName();
      // The token in hand predates the users row, so it has no tenant_id claim
      // and every view would render empty. Refresh mints one that has it.
      await db.auth.refreshSession();
      window.location.assign("/app");
    } catch (e) {
      setBusy(false);
      /*
       * The account EXISTS at this point — only the desk failed. Saying
       * "sign-up failed" would be false and would send them to create a second
       * account they cannot create. Signing in again re-runs provisioning.
       */
      setErr(
        `Your account was created, but setting up your desk failed: ${(e as Error).message}. ` +
        "Sign in and it will finish automatically.",
      );
    }
  }

  if (sentTo) {
    return (
      <Frame>
        <h1>Check your <em>inbox</em></h1>
        <p className="sub" style={{ marginBottom: 22 }}>
          We sent a confirmation link to <b>{sentTo}</b>. Your desk is created when you follow it
          and sign in for the first time.
        </p>
        <div style={{ display: "flex", gap: 8 }}>
          <button className="btn ghost" onClick={() => onSignIn(sentTo)} style={{ flex: 1 }}>
            Back to sign in
          </button>
          {/* A mistyped address is the common failure here, and without a way
              back the screen is a dead end that looks like success. */}
          <button className="btn quiet" onClick={() => { setSentTo(null); setErr(null); }}>
            Wrong address?
          </button>
        </div>
      </Frame>
    );
  }

  return (
    <Frame>
      <h1>Create an <em>account</em></h1>
      {/*
        * This sentence used to read "Nothing you write is visible to another
        * firm." That is the OPPOSITE of the deal this product asks a firm to
        * sign: lib/market/terms.ts states "What any desk hears, every desk sees
        * — vessel and cargo identity intact… the only thing the market never
        * learns is which firm told it."
        *
        * Nothing leaked — the market plane is gated on separate X8.1 consent
        * and a connected inbox — so it was a copy defect, not a data one. But
        * it was the FIRST sentence a new firm read, and it promised the reverse
        * of what they would later be asked to agree to. A promise made here is
        * the one they remember when it turns out to be false.
        */}
      <p className="sub" style={{ marginBottom: 22 }}>
        Your own desk, private by default. Sharing into the market plane is a
        separate decision you make later, with its own terms.
      </p>

      {!configured ? (
        <div className="banner err" style={{ borderRadius: 10, marginBottom: 16 }}>
          <Icon name="shield" />
          <span>
            Supabase is not configured — set <b>NEXT_PUBLIC_SUPABASE_URL</b> and{" "}
            <b>NEXT_PUBLIC_SUPABASE_ANON_KEY</b>. Sign-up is disabled until then.
          </span>
        </div>
      ) : null}

      <form onSubmit={submit} className="card">
        <label className="eyebrow" htmlFor="su-email" style={{ display: "block" }}>Work email</label>
        <input
          id="su-email" type="email" autoComplete="email" required value={email}
          onChange={(e) => { setEmail(e.target.value); setExists(false); }}
          disabled={!configured || busy} style={inputStyle}
        />

        <label className="eyebrow" htmlFor="su-desk" style={{ marginTop: 12, display: "block" }}>
          Desk name <span style={{ textTransform: "none", color: "var(--ink-meta)" }}>— optional</span>
        </label>
        <input
          id="su-desk" type="text" maxLength={80} value={deskName}
          placeholder={email.includes("@") ? deskNameFromEmail(email) : "Your firm"}
          onChange={(e) => setDeskName(e.target.value)}
          disabled={!configured || busy} style={inputStyle}
        />

        <label className="eyebrow" htmlFor="su-pw" style={{ marginTop: 12, display: "block" }}>Password</label>
        <div style={{ position: "relative" }}>
          <input
            id="su-pw" type={show ? "text" : "password"} autoComplete="new-password" required value={password}
            aria-describedby={touched ? "pw-rules" : undefined}
            onChange={(e) => { setPassword(e.target.value); setTouched(true); }}
            disabled={!configured || busy} style={{ ...inputStyle, paddingRight: 64 }}
          />
          <button
            type="button" className="btn quiet" onClick={() => setShow((s) => !s)}
            aria-label={show ? "Hide password" : "Show password"} aria-pressed={show}
            style={{ position: "absolute", right: 6, top: 9, fontSize: 11, padding: "3px 7px" }}
          >
            {show ? "Hide" : "Show"}
          </button>
        </div>

        {/* The live checklist. Never colour alone: each row carries a glyph, so
            it reads without colour vision (WCAG 1.4.1). */}
        {touched ? <RuleList id="pw-rules" check={check} /> : null}

        <label className="eyebrow" htmlFor="su-confirm" style={{ marginTop: 12, display: "block" }}>Confirm password</label>
        <input
          id="su-confirm" type={show ? "text" : "password"} autoComplete="new-password" required value={confirm}
          aria-invalid={mismatch} aria-describedby={mismatch ? "su-mismatch" : undefined}
          onChange={(e) => setConfirm(e.target.value)}
          disabled={!configured || busy} style={inputStyle}
        />
        {mismatch ? (
          <div id="su-mismatch" className="note" role="alert" style={{ color: "var(--ink-err)", marginTop: 6 }}>
            Both passwords must match.
          </div>
        ) : null}

        {exists ? (
          /*
           * `role="status"`, not `role="alert"`, and the buttons sit OUTSIDE
           * the live region: interactive content inside a live region is
           * announced as text, so a screen-reader user could be told the
           * sentence without being told there is a control.
           */
          <div style={{ marginTop: 10 }}>
            <p className="note" role="status" style={{ margin: 0 }}>
              If that email already has an account, we have not changed anything. Sign in, or reset
              the password if you have forgotten it.
            </p>
            <div style={{ display: "flex", gap: 6, marginTop: 6 }}>
              <button type="button" className="btn quiet" onClick={() => onSignIn(email.trim())} style={{ padding: "2px 6px" }}>
                Sign in
              </button>
              <button type="button" className="btn quiet" onClick={() => onReset(email.trim())} style={{ padding: "2px 6px" }}>
                Reset password
              </button>
            </div>
          </div>
        ) : null}
        {err ? (
          <div className="note" role="alert" style={{ color: "var(--ink-err)", marginTop: 10 }}>{err}</div>
        ) : null}

        <button className="btn primary" type="submit" disabled={!canSubmit} style={{ width: "100%", marginTop: 16 }}>
          {busy ? "Creating your desk…" : "Create account"}
        </button>
      </form>

      <p className="note" style={{ marginTop: 14, textAlign: "center" }}>
        Already have an account?{" "}
        <button type="button" className="btn quiet" onClick={() => onSignIn(email.trim())} style={{ padding: "2px 6px" }}>Sign in</button>
      </p>
    </Frame>
  );
}

/*
 * The desk name has to survive the confirm-email round trip.
 *
 * With confirmation ON, sign-up returns no session, so provisioning happens on
 * the NEXT sign-in — and the name the user typed lived only in component state,
 * which is gone by then. `app/page.tsx` used to pass a hard-coded `null`, so a
 * user who filled in "Baltic Chartering" silently got their email domain
 * instead, with the field still labelled optional and no notice.
 *
 * localStorage, not sessionStorage: the confirmation link usually opens a NEW
 * TAB, and sessionStorage does not cross one.
 *
 * Stamped and expired, because this is a hint rather than a record: an
 * unclaimed name should not sit in a shared browser forever and end up on
 * somebody else's desk. A day is far longer than the flow and far shorter than
 * "forever".
 */
const PENDING_DESK_KEY = "navore.pending_desk_name";
const PENDING_DESK_TTL_MS = 24 * 60 * 60 * 1000;

export function rememberPendingDeskName(name: string): void {
  try {
    if (typeof window === "undefined" || !name.trim()) return;
    window.localStorage.setItem(PENDING_DESK_KEY, JSON.stringify({ name: name.trim(), at: Date.now() }));
  } catch {
    /* private mode / storage disabled — the default name is a fine outcome */
  }
}

export function pendingDeskName(): string | null {
  try {
    if (typeof window === "undefined") return null;
    const raw = window.localStorage.getItem(PENDING_DESK_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as { name?: unknown; at?: unknown };
    if (typeof v.name !== "string" || typeof v.at !== "number") return null;
    if (Date.now() - v.at > PENDING_DESK_TTL_MS) { clearPendingDeskName(); return null; }
    return v.name || null;
  } catch {
    return null;
  }
}

export function clearPendingDeskName(): void {
  try {
    if (typeof window !== "undefined") window.localStorage.removeItem(PENDING_DESK_KEY);
  } catch {
    /* nothing to do */
  }
}

/**
 * Ask the server for a tenant and a desk.
 *
 * Exported for the sign-in path, which calls it when a token arrives without a
 * tenant_id claim — the confirm-email case, and any account whose provisioning
 * failed part-way. Idempotent server-side, so calling it again is free.
 */
export async function provisionDesk(accessToken: string, deskName: string | null): Promise<void> {
  const res = await fetch("/api/auth/provision", {
    method: "POST",
    headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
    body: JSON.stringify(deskName ? { desk_name: deskName } : {}),
  });
  if (!res.ok) {
    const detail = await res.json().catch(() => null);
    throw new Error((detail as { error?: string } | null)?.error ?? `HTTP ${res.status}`);
  }
}

function Frame({ children }: { children: React.ReactNode }) {
  return (
    <div style={{ minHeight: "100vh", display: "grid", placeItems: "center", padding: 24 }}>
      <div style={{ width: "100%", maxWidth: 380 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 9, marginBottom: 22 }}>
          <span className="wordmark">Navore<i>.</i></span>
        </div>
        {children}
      </div>
    </div>
  );
}

const inputStyle: React.CSSProperties = {
  width: "100%", marginTop: 5, padding: "9px 11px", fontSize: 14,
  background: "var(--onyx)", color: "var(--bone)",
  border: "1px solid var(--ink-icon)", borderRadius: 8,
  // NO `outline: "none"` — see the identical note in SignIn.tsx. An inline
  // declaration beats the stylesheet's :focus-visible rule and removes the only
  // keyboard focus cue these fields have.
};
