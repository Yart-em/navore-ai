"use client";

import { useMemo, useState } from "react";
import { Icon } from "./Icon";
import { supabaseBrowser, isConfigured } from "@/lib/ui/client";
import { checkPassword, deskNameFromEmail } from "@/lib/auth/password";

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
export function SignUp({ onSignIn }: { onSignIn: () => void }) {
  const [email, setEmail] = useState("");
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
    if (!data.session) {
      setBusy(false);
      setSentTo(addr);
      return;
    }

    try {
      await provisionDesk(data.session.access_token, deskName || null);
      // The token in hand predates the users row, so it has no tenant_id claim
      // and every view would render empty. Refresh mints one that has it.
      await db.auth.refreshSession();
      window.location.assign("/");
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
        <button className="btn ghost" onClick={onSignIn} style={{ width: "100%" }}>
          Back to sign in
        </button>
      </Frame>
    );
  }

  return (
    <Frame>
      <h1>Create an <em>account</em></h1>
      <p className="sub" style={{ marginBottom: 22 }}>
        You get your own desk. Nothing you write is visible to another firm.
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
            aria-describedby="pw-rules"
            onChange={(e) => { setPassword(e.target.value); setTouched(true); }}
            disabled={!configured || busy} style={{ ...inputStyle, paddingRight: 64 }}
          />
          <button
            type="button" className="btn quiet" onClick={() => setShow((s) => !s)}
            aria-label={show ? "Hide password" : "Show password"}
            style={{ position: "absolute", right: 6, top: 9, fontSize: 11, padding: "3px 7px" }}
          >
            {show ? "Hide" : "Show"}
          </button>
        </div>

        {/* The live checklist. Never colour alone: each row carries a glyph, so
            it reads without colour vision (WCAG 1.4.1). */}
        {touched ? (
          <ul id="pw-rules" style={{ listStyle: "none", padding: 0, margin: "10px 0 0", display: "grid", gap: 3 }}>
            {check.rules.map((r) => (
              <li key={r.id} className="note" style={{ color: r.ok ? "var(--ink-ok, var(--ink-meta))" : "var(--ink-meta)" }}>
                <span aria-hidden="true" style={{ display: "inline-block", width: 16 }}>{r.ok ? "✓" : "•"}</span>
                {r.label}
                <span className="sr-only">{r.ok ? " — met" : " — not met yet"}</span>
              </li>
            ))}
          </ul>
        ) : null}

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
          <div className="note" role="alert" style={{ marginTop: 10 }}>
            An account already uses that email.{" "}
            <button type="button" className="btn quiet" onClick={onSignIn} style={{ padding: "2px 6px" }}>
              Sign in instead
            </button>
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
        <button type="button" className="btn quiet" onClick={onSignIn} style={{ padding: "2px 6px" }}>Sign in</button>
      </p>
    </Frame>
  );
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
