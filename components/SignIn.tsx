"use client";

import { useState } from "react";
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
export function SignIn() {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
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
    setBusy(true); setErr(null);
    const { error } = await db.auth.signInWithOAuth({
      provider,
      options: {
        // Back to the app, not to a bare origin: a broker who lands on "/" from
        // a provider redirect has no idea whether it worked.
        redirectTo: typeof window !== "undefined" ? `${window.location.origin}/` : undefined,
        // Identity only. No mail, calendar or contacts scope is requested here.
        scopes: provider === "google" ? "openid email profile" : "openid email profile",
      },
    });
    // On success the browser navigates away, so reaching here at all is a
    // failure — including a provider that is not enabled in the Supabase
    // project, which is the likeliest cause and worth naming.
    if (error) {
      setBusy(false);
      setErr(
        `${error.message} — if this says the provider is not enabled, it has to be turned on ` +
        `in Supabase Auth for this project first.`,
      );
    }
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const db = supabaseBrowser();
    if (!db || busy) return;
    setBusy(true); setErr(null);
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
            aria-invalid={Boolean(err)} aria-describedby={err ? "signin-err" : undefined}
            onChange={(e) => setEmail(e.target.value)} disabled={!configured || busy}
            style={inputStyle}
          />
          <label className="eyebrow" htmlFor="pw" style={{ marginTop: 12, display: "block" }}>Password</label>
          <input
            id="pw" type="password" autoComplete="current-password" required value={password}
            aria-invalid={Boolean(err)} aria-describedby={err ? "signin-err" : undefined}
            onChange={(e) => setPassword(e.target.value)} disabled={!configured || busy}
            style={inputStyle}
          />
          {err ? <div id="signin-err" className="note" role="alert" style={{ color: "var(--ink-err)", marginTop: 10 }}>{err}</div> : null}
          <button className="btn primary" type="submit" disabled={!configured || busy} style={{ width: "100%", marginTop: 16 }}>
            {busy ? "Signing in…" : "Sign in"}
          </button>
        </form>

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
  border: "1px solid var(--ink-icon)", borderRadius: 8, outline: "none",
};
