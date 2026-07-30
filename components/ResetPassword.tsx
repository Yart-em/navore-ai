"use client";

import { useEffect, useMemo, useState } from "react";
import { supabaseBrowser, isConfigured } from "@/lib/ui/client";
import { checkPassword } from "@/lib/auth/password";

/**
 * Forgetting your password.
 *
 * This did not exist, and its absence was the largest hole in the auth feature:
 * `ChangePassword` requires the CURRENT password, so a broker who forgot theirs
 * was permanently locked out of their firm's desk with no remedy short of
 * someone editing the Supabase dashboard by hand.
 *
 * Every recovery flow in the reference set starts from the sign-in screen
 * (Refero: Airtable 1532, Runway 1325, Appwrite 6059, Cohere 3847, Wise 347,
 * Descript 2094, X 926). Two steps, and both are here:
 *
 *   1. **Request** — enter your email, we send a link. The confirmation is
 *      deliberately identical whether or not the address has an account.
 *   2. **Set** — the link signs you in with a recovery session; choose a new
 *      password against the same policy the rest of the product uses.
 */

/* ── step 1: ask for the link ─────────────────────────────────────────── */

export function RequestReset({
  initialEmail = "",
  onSignIn,
}: {
  initialEmail?: string;
  onSignIn: (email?: string) => void;
}) {
  const [email, setEmail] = useState(initialEmail);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const configured = isConfigured();

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const db = supabaseBrowser();
    if (!db || busy || !email.includes("@")) return;
    setBusy(true); setErr(null);

    const { error } = await db.auth.resetPasswordForEmail(email.trim().toLowerCase(), {
      redirectTo: typeof window !== "undefined" ? `${window.location.origin}/reset` : undefined,
    });
    setBusy(false);

    if (error) {
      /*
       * Rate limiting is the expected error here, and "Request rate limit
       * reached" reads to a user as though they did something wrong. Say what
       * it means and what to do.
       */
      setErr(
        /rate limit/i.test(error.message)
          ? "Too many reset requests. Wait a few minutes and try again."
          : error.message,
      );
      return;
    }
    setSent(true);
  }

  if (sent) {
    return (
      <>
        <h1>Check your <em>inbox</em></h1>
        {/*
          * Says "if there is an account" ON PURPOSE. A message that confirms
          * the address exists turns this form into an account-enumeration
          * oracle for anyone with a list of broker emails.
          */}
        <p className="sub" style={{ marginBottom: 22 }}>
          If there is an account for <b>{email.trim().toLowerCase()}</b>, a reset link is on its
          way. The link expires, so use it soon.
        </p>
        <div style={{ display: "flex", gap: 8 }}>
          <button className="btn ghost" onClick={() => onSignIn(email.trim())} style={{ flex: 1 }}>
            Back to sign in
          </button>
          {/* Mistyped addresses are the common failure, and without this the
              screen is a dead end that looks like success. */}
          <button className="btn quiet" onClick={() => { setSent(false); setErr(null); }}>
            Use a different email
          </button>
        </div>
      </>
    );
  }

  return (
    <>
      <h1>Reset your <em>password</em></h1>
      <p className="sub" style={{ marginBottom: 22 }}>
        We will email you a link to choose a new one.
      </p>
      <form onSubmit={submit} className="card">
        <label className="eyebrow" htmlFor="rr-email" style={{ display: "block" }}>Email</label>
        <input
          id="rr-email" type="email" autoComplete="email" required value={email}
          onChange={(e) => setEmail(e.target.value)} disabled={!configured || busy} style={inputStyle}
        />
        {err ? <div className="note" role="alert" style={{ color: "var(--ink-err)", marginTop: 10 }}>{err}</div> : null}
        <button className="btn primary" type="submit" disabled={!configured || busy || !email.includes("@")} style={{ width: "100%", marginTop: 16 }}>
          {busy ? "Sending…" : "Send reset link"}
        </button>
      </form>
      <p className="note" style={{ marginTop: 14, textAlign: "center" }}>
        <button type="button" className="btn quiet" onClick={() => onSignIn(email.trim())} style={{ padding: "2px 6px" }}>
          Back to sign in
        </button>
      </p>
    </>
  );
}

/* ── step 2: set the new one, from the emailed link ───────────────────── */

export function SetNewPassword() {
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [touched, setTouched] = useState(false);
  /** null = still deciding; false = arrived here without a recovery session. */
  const [recovering, setRecovering] = useState<boolean | null>(null);
  const [email, setEmail] = useState<string | null>(null);

  /*
   * The link puts a session in place before this renders — Supabase's client
   * consumes the URL fragment on load. So "do I have a session?" IS "did they
   * come from a valid, unexpired link?".
   *
   * Without this check the form would render for anyone who typed /reset, and
   * `updateUser` would fail with a message about a missing session that reads
   * as a bug rather than an expired link.
   */
  useEffect(() => {
    const db = supabaseBrowser();
    if (!db) { setRecovering(false); return; }
    let live = true;
    void db.auth.getSession().then(({ data }) => {
      if (!live) return;
      setRecovering(Boolean(data.session));
      setEmail(data.session?.user?.email ?? null);
    });
    return () => { live = false; };
  }, []);

  const check = useMemo(() => checkPassword(next, email), [next, email]);
  const mismatch = confirm.length > 0 && confirm !== next;
  const canSubmit = !busy && check.ok && confirm === next;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const db = supabaseBrowser();
    if (!db || !canSubmit) return;
    setBusy(true); setErr(null);

    const { error } = await db.auth.updateUser({ password: next });
    if (error) {
      setBusy(false);
      setErr(
        /same.*password|should be different/i.test(error.message)
          ? "That is already your password. Choose a different one."
          : error.message,
      );
      return;
    }

    /*
     * End every OTHER session. The whole premise of a reset is that the old
     * password may be in someone else's hands; leaving their sessions alive
     * makes the reset cosmetic. Non-fatal — the password IS changed by now, so
     * reporting a failure here as "reset failed" would be false.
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
    if (othersLeftAlive) setErr("Your password was changed, but we could not sign out your other devices.");
  }

  if (recovering === null) return <p className="note" style={{ color: "var(--ink-meta)" }}>Checking your link…</p>;

  if (!recovering) {
    return (
      <>
        <h1>That link has <em>expired</em></h1>
        <p className="sub" style={{ marginBottom: 22 }}>
          Reset links are single-use and time-limited. Request a new one and use it straight away.
        </p>
        <a className="btn primary" href="/app" style={{ display: "inline-block" }}>Back to sign in</a>
      </>
    );
  }

  if (done) {
    return (
      <>
        <h1>Password <em>changed</em></h1>
        <p className="sub" style={{ marginBottom: 22 }}>
          {err ?? "Your other devices have been signed out."}
        </p>
        <a className="btn primary" href="/app" style={{ display: "inline-block" }}>Go to your desk</a>
      </>
    );
  }

  return (
    <>
      <h1>Choose a new <em>password</em></h1>
      {email ? <p className="sub" style={{ marginBottom: 22 }}>For {email}</p> : null}
      <form onSubmit={submit} className="card">
        <label className="eyebrow" htmlFor="np-pw" style={{ display: "block" }}>New password</label>
        <div style={{ position: "relative" }}>
          <input
            id="np-pw" type={show ? "text" : "password"} autoComplete="new-password" required value={next}
            aria-describedby={touched ? "np-rules" : undefined}
            onChange={(e) => { setNext(e.target.value); setTouched(true); }}
            disabled={busy} style={{ ...inputStyle, paddingRight: 64 }}
          />
          <button
            type="button" className="btn quiet" onClick={() => setShow((s) => !s)}
            aria-label={show ? "Hide password" : "Show password"} aria-pressed={show}
            style={{ position: "absolute", right: 6, top: 9, fontSize: 11, padding: "3px 7px" }}
          >
            {show ? "Hide" : "Show"}
          </button>
        </div>
        {touched ? <RuleList id="np-rules" check={check} /> : null}

        <label className="eyebrow" htmlFor="np-confirm" style={{ marginTop: 12, display: "block" }}>Confirm new password</label>
        <input
          id="np-confirm" type={show ? "text" : "password"} autoComplete="new-password" required value={confirm}
          aria-invalid={mismatch} aria-describedby={mismatch ? "np-mismatch" : undefined}
          onChange={(e) => setConfirm(e.target.value)} disabled={busy} style={inputStyle}
        />
        {mismatch ? (
          <div id="np-mismatch" className="note" role="alert" style={{ color: "var(--ink-err)", marginTop: 6 }}>
            Both passwords must match.
          </div>
        ) : null}
        {err ? <div className="note" role="alert" style={{ color: "var(--ink-err)", marginTop: 10 }}>{err}</div> : null}
        <button className="btn primary" type="submit" disabled={!canSubmit} style={{ width: "100%", marginTop: 16 }}>
          {busy ? "Saving…" : "Set new password"}
        </button>
      </form>
    </>
  );
}

/**
 * The requirement checklist, in one place.
 *
 * Shared by all three password forms because it was copy-pasted into two and
 * then had to be fixed in both — including a `className="sr-only"` that had no
 * stylesheet rule behind it, so the screen-reader text rendered visibly.
 *
 * `aria-live="polite"` on a SINGLE summary line rather than on the list:
 * announcing five rules on every keystroke is unusable, and announcing nothing
 * (which is what shipped) means the "live checklist" was silent to anyone not
 * looking at it.
 */
export function RuleList({ id, check }: { id: string; check: ReturnType<typeof checkPassword> }) {
  const met = check.rules.filter((r) => r.ok).length;
  return (
    <>
      <ul id={id} style={{ listStyle: "none", padding: 0, margin: "10px 0 0", display: "grid", gap: 3 }}>
        {check.rules.map((r) => (
          <li key={r.id} className="note" style={{ color: r.ok ? "var(--ink-ok)" : "var(--ink-meta)" }}>
            <span aria-hidden="true" style={{ display: "inline-block", width: 16 }}>{r.ok ? "✓" : "•"}</span>
            {r.label}
          </li>
        ))}
      </ul>
      <p className="sr-only" aria-live="polite">
        {check.ok ? "Password meets all requirements." : `${met} of ${check.rules.length} requirements met. Next: ${check.firstProblem}.`}
      </p>
    </>
  );
}

const inputStyle: React.CSSProperties = {
  width: "100%", marginTop: 5, padding: "9px 11px", fontSize: 14,
  background: "var(--onyx)", color: "var(--bone)",
  border: "1px solid var(--ink-icon)", borderRadius: 8,
  // NO `outline: "none"` — see SignIn.tsx.
};
