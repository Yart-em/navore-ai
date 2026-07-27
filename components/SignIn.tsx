"use client";

import { useEffect, useState } from "react";
import { Icon } from "./Icon";
import { supabaseBrowser, isConfigured } from "@/lib/ui/client";

/**
 * Sign-in gate. There is no privileged browser path: the product uses the same
 * Supabase JWT the read APIs verify, and RLS does the tenant scoping.
 *
 * Two configuration realities are stated plainly rather than hidden behind a
 * spinner: missing NEXT_PUBLIC_SUPABASE_* env, and the tenant_id-claim hook
 * that must be configured before any signed-in user can read a single row.
 */
export function SignIn({
  onSignUp,
  onForgot,
  initialEmail = "",
}: {
  onSignUp?: (email?: string) => void;
  onForgot?: (email?: string) => void;
  initialEmail?: string;
}) {
  const [email, setEmail] = useState(initialEmail);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  /** Whether `err` came from the password form or from an OAuth redirect. */
  const [errFromForm, setErrFromForm] = useState(false);
  const configured = isConfigured();

  /**
   * Sign in with the identity the mailbox already lives behind.
   *
   * Most brokers' Navore account and the inbox we need connected are the same
   * Google or Microsoft account, and asking to connect Gmail lands far better
   * immediately after signing in with Google than as a cold second request.
   *
   * ⚠️ SIGNING IN IS NOT MAILBOX ACCESS, and the copy below must keep saying
   * so. OAuth here grants IDENTITY — `openid email profile`, nothing more.
   * Reading a mailbox is a separate Unipile grant with its own scopes and its
   * own screen. A broker who believed "Sign in with Google" had handed us their
   * mail would be right to be angry, so the two are never conflated.
   */
  async function oauth(provider: "google" | "azure") {
    const db = supabaseBrowser();
    if (!db || busy) return;
    setBusy(true); setErr(null); setErrFromForm(false);
    const { error } = await db.auth.signInWithOAuth({
      provider,
      options: {
        // Back to the app, not to a bare origin: a broker who lands on "/" from
        // a provider redirect has no idea whether it worked.
        redirectTo: typeof window !== "undefined" ? `${window.location.origin}/` : undefined,
        // Identity only. No mail, calendar or contacts scope is requested here.
        // Identical for both, stated once: the ternary that used to be here had
        // the same string in each branch, which reads as a difference that
        // does not exist.
        scopes: "openid email profile",
      },
    });
    /*
     * This branch is very nearly unreachable, and that is the point.
     *
     * `signInWithOAuth` builds the authorize URL in the browser and calls
     * `window.location.assign` — no network request — so it returns
     * `{error: null}` whatever the provider's state. A provider that is turned
     * OFF is rejected by GoTrue at /authorize, which bounces back to
     * `redirectTo` with `?error=…`. Nothing read that, so clicking "Continue
     * with Microsoft" on a project without azure enabled did a full round trip
     * and re-rendered this screen with no message at all — indistinguishable
     * from a mis-click. The effect below is what actually reports it; this is
     * kept only for a genuine client-side throw.
     */
    if (error) { setBusy(false); setErr(error.message); }
  }

  /*
   * Report an OAuth failure that came back on the redirect.
   *
   * GoTrue puts it in the query string (PKCE) or the hash fragment (implicit),
   * so both are read. The URL is then cleaned with replaceState — leaving
   * `?error=` in the bar means a reload re-raises an error the user already
   * dismissed, and the sign-in URL is one people bookmark.
   */
  useEffect(() => {
    if (typeof window === "undefined") return;
    const q = new URLSearchParams(window.location.search);
    const h = new URLSearchParams(window.location.hash.replace(/^#/, ""));
    const code = q.get("error") ?? h.get("error");
    if (!code) return;
    const desc = q.get("error_description") ?? h.get("error_description") ?? "";
    const readable = desc.replace(/\+/g, " ");
    setErrFromForm(false);
    setErr(
      `Sign-in failed: ${readable || code}` +
      (/provider|not enabled|unsupported/i.test(`${code} ${readable}`)
        ? " — that provider has to be turned on in Supabase Auth for this project first."
        : ""),
    );
    window.history.replaceState({}, "", window.location.pathname);
  }, []);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const db = supabaseBrowser();
    if (!db || busy) return;
    setBusy(true); setErr(null); setErrFromForm(true);
    const { error } = await db.auth.signInWithPassword({ email: email.trim(), password });
    setBusy(false);
    if (error) setErr(error.message);
    else window.location.reload();
  }

  return (
    <div style={{ minHeight: "100vh", display: "grid", placeItems: "center", padding: 24 }}>
      <div style={{ width: "100%", maxWidth: 380 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 9, marginBottom: 22 }}>
          <span className="wordmark">Navore<i>.</i></span>
        </div>
        <h1>Sign <em>in</em></h1>
        <p className="sub" style={{ marginBottom: 22 }}>
          Total market visibility, honest numbers.
        </p>

        {!configured ? (
          <div className="banner err" style={{ borderRadius: 10, marginBottom: 16 }}>
            <Icon name="shield" />
            <span>
              Supabase is not configured — set <b>NEXT_PUBLIC_SUPABASE_URL</b> and{" "}
              <b>NEXT_PUBLIC_SUPABASE_ANON_KEY</b>. Sign-in is disabled until then.
            </span>
          </div>
        ) : null}

        <div className="card" style={{ marginBottom: 14 }}>
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <button className="btn ghost" disabled={!configured || busy} onClick={() => void oauth("google")}>
              <Icon name="mail" /> Continue with Google
            </button>
            <button className="btn ghost" disabled={!configured || busy} onClick={() => void oauth("azure")}>
              <Icon name="mail" /> Continue with Microsoft
            </button>
          </div>
          {/* The one sentence that must never be dropped from this screen. */}
          <div className="note" style={{ marginTop: 10, color: "var(--ink-meta)" }}>
            This signs you in. It does <b>not</b> give us access to your mail — connecting a
            mailbox is a separate step, with its own permissions screen.
          </div>
        </div>

        <div className="note" style={{ textAlign: "center", margin: "0 0 14px", color: "var(--ink-meta)" }}>
          or with a password
        </div>

        <form onSubmit={submit} className="card">
          <label className="eyebrow" htmlFor="email" style={{ display: "block" }}>Email</label>
          <input
            id="email" type="email" autoComplete="email" required value={email}
            aria-invalid={errFromForm && Boolean(err)} aria-describedby={err ? "signin-err" : undefined}
            onChange={(e) => setEmail(e.target.value)} disabled={!configured || busy}
            style={inputStyle}
          />
          <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", marginTop: 12 }}>
            <label className="eyebrow" htmlFor="pw">Password</label>
            {/* Every recovery flow in the reference set starts here (Refero:
                Airtable 1532, Runway 1325, Appwrite 6059, Wise 347, Descript
                2094). Without it a forgotten password is a permanent lockout
                from the firm's desk, fixable only by hand in the dashboard. */}
            {onForgot ? (
              <button type="button" className="btn quiet" onClick={() => onForgot(email.trim())} style={{ padding: "2px 6px", fontSize: 11 }}>
                Forgot?
              </button>
            ) : null}
          </div>
          <input
            id="pw" type="password" autoComplete="current-password" required value={password}
            aria-invalid={errFromForm && Boolean(err)} aria-describedby={err ? "signin-err" : undefined}
            onChange={(e) => setPassword(e.target.value)} disabled={!configured || busy}
            style={inputStyle}
          />
          {err ? <div id="signin-err" className="note" role="alert" style={{ color: "var(--ink-err)", marginTop: 10 }}>{err}</div> : null}
          <button className="btn primary" type="submit" disabled={!configured || busy} style={{ width: "100%", marginTop: 16 }}>
            {busy ? "Signing in…" : "Sign in"}
          </button>
        </form>

        {onSignUp ? (
          <p className="note" style={{ marginTop: 14, textAlign: "center" }}>
            No account yet?{" "}
            <button type="button" className="btn quiet" onClick={() => onSignUp(email.trim())} style={{ padding: "2px 6px" }}>
              Create one
            </button>
          </p>
        ) : null}

        <p className="note" style={{ marginTop: 14 }}>
          Your token must carry a <b>tenant_id</b> claim — row-level security keys off it, so a
          session without it reads zero rows by design. That claim comes from the Supabase custom
          access token hook; if sign-in works but every view is empty with a 403, that hook is the
          thing to configure.
        </p>
      </div>
    </div>
  );
}

const inputStyle: React.CSSProperties = {
  width: "100%", marginTop: 5, padding: "9px 11px", fontSize: 14,
  background: "var(--onyx)", color: "var(--bone)",
  border: "1px solid var(--ink-icon)", borderRadius: 8,
  /*
   * NO `outline: "none"` here. An inline declaration beats the stylesheet's
   * `:focus-visible { outline: 1.5px solid var(--steel) }` regardless of
   * pseudo-class, so setting it removed the only keyboard focus cue these
   * fields had — WCAG 2.4.7, on the sign-in form, which is the one screen
   * every user must operate. `globals.css:263` records the identical bug being
   * found and fixed on the composer textarea; this was the second instance.
   */
};
