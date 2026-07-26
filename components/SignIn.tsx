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
