"use client";

import { useEffect, useState } from "react";
import { ChangePassword } from "@/components/ChangePassword";
import { SignIn } from "@/components/SignIn";
import { currentSession, isConfigured, supabaseBrowser } from "@/lib/ui/client";

/**
 * Account settings.
 *
 * Its own route rather than a tab, for the same reason /connect is: it must be
 * reachable directly, including by someone who has been told "go change your
 * password" and is not currently looking at a thread.
 *
 * Password change is offered ONLY to accounts that actually have a password.
 * Someone who signed in with Google has no Supabase password, and
 * `signInWithPassword` would reject their re-authentication with "invalid login
 * credentials" — a message that reads as "you typed it wrong" for a password
 * that does not exist. Offering the form to them at all is the bug; the check
 * is on the identities the session reports.
 */
export default function AccountPage() {
  const [email, setEmail] = useState<string | null>(null);
  const [hasPassword, setHasPassword] = useState<boolean | null>(null);
  const [providers, setProviders] = useState<string[]>([]);
  const [signedIn, setSignedIn] = useState<boolean | null>(null);

  useEffect(() => {
    let live = true;
    void (async () => {
      const session = await currentSession();
      if (!live) return;
      if (!session) { setSignedIn(false); setHasPassword(false); return; }
      setSignedIn(true);

      /*
       * `getUser()`, not the session's cached user.
       *
       * A session restored from localStorage carries whatever user payload was
       * stored at sign-in, and `identities` may be absent from it — which would
       * make this report "no password" for an account that has one, the exact
       * misdiagnosis the note below says this check exists to prevent, reached
       * by a different route. getUser() asks the server.
       */
      const db = supabaseBrowser();
      const { data } = (await db?.auth.getUser()) ?? { data: { user: null } };
      if (!live) return;
      const user = data.user ?? session.user;
      setEmail(user.email ?? null);
      const ids = (user.identities ?? []).map((i) => i.provider);
      setProviders(ids);
      /*
       * `identities` is the honest source. `app_metadata.provider` reports only
       * the MOST RECENT sign-in method, so a user with both a password and
       * Google would be told they have no password purely because Google was
       * how they last arrived.
       */
      setHasPassword(ids.includes("email"));
    })();
    return () => { live = false; };
  }, []);

  if (!isConfigured()) {
    return <Frame><p className="note">Supabase is not configured, so account settings are unavailable.</p></Frame>;
  }
  if (signedIn === null || hasPassword === null) {
    return <Frame><p className="note" style={{ color: "var(--ink-meta)" }}>Loading…</p></Frame>;
  }
  /*
   * Signed out, this page used to render "Not signed in" above a card claiming
   * the account "signs in with a single sign-on provider" — two falsehoods and
   * no way to sign in. `/connect` gets this right four lines into its file; the
   * same guard belongs here.
   */
  if (!signedIn) return <SignIn />;

  return (
    <Frame>
      <h1 style={{ marginTop: 0 }}>Account</h1>
      <p className="sub" style={{ marginBottom: 22 }}>{email ?? "Not signed in"}</p>

      {hasPassword && email ? (
        <ChangePassword email={email} />
      ) : (
        <div className="card" style={{ maxWidth: 420 }}>
          <h2 style={{ marginTop: 0 }}>Password</h2>
          <p className="note" style={{ color: "var(--ink-meta)" }}>
            This account signs in with{" "}
            <b>{providers.filter((p) => p !== "email").join(", ") || "a single sign-on provider"}</b>, so it has
            no Navore password to change. Manage it with that provider.
          </p>
        </div>
      )}

      <p className="note" style={{ marginTop: 18 }}>
        <a href="/app">← Back to the desk</a>
      </p>
    </Frame>
  );
}

function Frame({ children }: { children: React.ReactNode }) {
  return <div style={{ padding: "32px 24px", maxWidth: 640, margin: "0 auto" }}>{children}</div>;
}
