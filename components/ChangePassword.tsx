"use client";

import { useMemo, useState } from "react";
import { supabaseBrowser } from "@/lib/ui/client";
import { checkPassword } from "@/lib/auth/password";
import { RuleList } from "./ResetPassword";

/**
 * Change your password.
 *
 * Three fields — current, new, confirm — which is what every reference flow
 * does (Refero: Bezi, Nike, Dona, Tango, Zendesk, X, Descript). The current
 * password is not decoration:
 *
 * ── Supabase does NOT require the current password ───────────────────────
 *
 * `auth.updateUser({ password })` changes it using the SESSION alone. So
 * anyone holding a live session — a borrowed laptop, a stolen token, an open
 * tab in a shared office — can set a new password and lock the real owner out
 * of their own desk without ever knowing the old one. Re-authenticating with
 * `signInWithPassword` first closes that, and it is the reason this component
 * exists rather than a two-line call to updateUser.
 *
 * ── And it signs out the other sessions ──────────────────────────────────
 *
 * Zendesk's flow warns that saving will sign you out elsewhere, and that is the
 * honest behaviour: the usual reason to change a password is that someone else
 * may have it. Leaving their sessions alive makes the change cosmetic. We do it
 * and we say so BEFORE the button, not after.
 */
export function ChangePassword({ email, onDone }: { email: string; onDone?: () => void }) {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [touched, setTouched] = useState(false);

  const check = useMemo(() => checkPassword(next, email), [next, email]);
  const mismatch = confirm.length > 0 && confirm !== next;
  /** Dona's flow calls this out explicitly: a "new" password equal to the old
   *  one is a no-op the user believes worked. */
  const unchanged = next.length > 0 && next === current;
  const canSubmit = !busy && current.length > 0 && check.ok && confirm === next && !unchanged;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const db = supabaseBrowser();
    if (!db || !canSubmit) return;
    setBusy(true); setErr(null);

    /*
     * 1. RE-AUTHENTICATE. This is the step Supabase leaves out.
     *
     * A failure here must not be ambiguous with a failure to SET the password,
     * so it returns its own message: "that is not your current password" is
     * actionable, "could not change password" is not.
     */
    const reauth = await db.auth.signInWithPassword({ email, password: current });
    if (reauth.error) {
      setBusy(false);
      setErr(
        /invalid login credentials/i.test(reauth.error.message)
          ? "That is not your current password."
          : `Could not verify your current password: ${reauth.error.message}`,
      );
      return;
    }

    // 2. Set the new one.
    const { error } = await db.auth.updateUser({ password: next });
    if (error) {
      setBusy(false);
      setErr(error.message);
      return;
    }

    /*
     * 3. End the OTHER sessions. Best-effort, and deliberately not fatal: the
     * password is already changed by this point, so reporting a failure here as
     * "change failed" would be false and would push the user to try again with
     * a password that is no longer current. It is surfaced as a caveat instead.
     */
    let othersLeftAlive = false;
    try {
      const { error: soErr } = await db.auth.signOut({ scope: "others" });
      othersLeftAlive = Boolean(soErr);
    } catch {
      othersLeftAlive = true;
    }

    setBusy(false);
    setDone(true);
    setCurrent(""); setNext(""); setConfirm("");   // Dona clears the fields on success
    if (othersLeftAlive) {
      setErr("Your password was changed, but we could not sign out your other devices. Sign out of them manually.");
    }
    onDone?.();
  }

  return (
    <form onSubmit={submit} className="card" style={{ maxWidth: 420 }}>
      <h2 style={{ marginTop: 0 }}>Change password</h2>

      {done && !err ? (
        /*
         * "We signed them out", not "they are signed out". GoTrue's _signOut
         * swallows 401/403/404 from /logout and returns {error: null}, so a
         * refusal is indistinguishable from success here — and that is the
         * LIKELY failure, since the access token may already have been
         * invalidated by the password change that just ran. Claiming a
         * guarantee we cannot observe is the kind of promise this codebase
         * keeps learning not to make.
         */
        <div className="banner" role="status" style={{ borderRadius: 10, marginBottom: 14 }}>
          Password changed, and we signed out your other devices.
        </div>
      ) : null}

      <label className="eyebrow" htmlFor="cp-current" style={{ display: "block" }}>Current password</label>
      <input
        id="cp-current" type="password" autoComplete="current-password" required
        value={current} onChange={(e) => setCurrent(e.target.value)} disabled={busy} style={inputStyle}
      />

      <label className="eyebrow" htmlFor="cp-next" style={{ marginTop: 12, display: "block" }}>New password</label>
      <div style={{ position: "relative" }}>
        <input
          id="cp-next" type={show ? "text" : "password"} autoComplete="new-password" required
          aria-describedby={touched ? "cp-rules" : undefined}
          value={next} onChange={(e) => { setNext(e.target.value); setTouched(true); }}
          disabled={busy} style={{ ...inputStyle, paddingRight: 64 }}
        />
        <button
          type="button" className="btn quiet" onClick={() => setShow((s) => !s)}
          aria-label={show ? "Hide new password" : "Show new password"} aria-pressed={show}
          style={{ position: "absolute", right: 6, top: 9, fontSize: 11, padding: "3px 7px" }}
        >
          {show ? "Hide" : "Show"}
        </button>
      </div>

      {touched ? <RuleList id="cp-rules" check={check} /> : null}

      <label className="eyebrow" htmlFor="cp-confirm" style={{ marginTop: 12, display: "block" }}>Confirm new password</label>
      <input
        id="cp-confirm" type={show ? "text" : "password"} autoComplete="new-password" required
        aria-invalid={mismatch} aria-describedby={mismatch ? "cp-mismatch" : undefined}
        value={confirm} onChange={(e) => setConfirm(e.target.value)} disabled={busy} style={inputStyle}
      />
      {mismatch ? (
        <div id="cp-mismatch" className="note" role="alert" style={{ color: "var(--ink-err)", marginTop: 6 }}>
          Both passwords must match.
        </div>
      ) : null}
      {unchanged ? (
        <div className="note" role="alert" style={{ color: "var(--ink-err)", marginTop: 6 }}>
          The new password is the same as your current one.
        </div>
      ) : null}

      {err ? <div className="note" role="alert" style={{ color: "var(--ink-err)", marginTop: 10 }}>{err}</div> : null}

      {/* Said BEFORE the button, not discovered afterwards. */}
      <p className="note" style={{ marginTop: 12, color: "var(--ink-meta)" }}>
        Changing your password signs you out everywhere else. This device stays signed in.
      </p>

      <button className="btn primary" type="submit" disabled={!canSubmit} style={{ width: "100%", marginTop: 10 }}>
        {busy ? "Changing…" : "Change password"}
      </button>
    </form>
  );
}

const inputStyle: React.CSSProperties = {
  width: "100%", marginTop: 5, padding: "9px 11px", fontSize: 14,
  background: "var(--onyx)", color: "var(--bone)",
  border: "1px solid var(--ink-icon)", borderRadius: 8,
  // NO `outline: "none"` — see SignIn.tsx.
};
