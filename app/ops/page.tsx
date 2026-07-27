"use client";

import { useEffect, useState } from "react";
import { OpsView } from "@/components/OpsView";
import { SignIn } from "@/components/SignIn";
import { currentSession, isConfigured, supabaseBrowser } from "@/lib/ui/client";

/**
 * `/ops` — its own route, deliberately outside the tenant cockpit.
 *
 * Not a tab in the rail, and never linked from a tenant-facing screen. A
 * customer signing in should have no reason to discover that this exists, and
 * an operator reaches it by typing the URL.
 *
 * There is NO client-side authorisation here and there must not be: the
 * `platform_operators` allowlist is checked server-side on every `/api/ops/*`
 * call (X11.1). A non-operator who loads this page sees a 403 from the first
 * fetch, which is the correct outcome — the page is not the boundary, and
 * hiding it would only make the real boundary harder to reason about.
 */
export default function OpsPage() {
  const [ready, setReady] = useState(false);
  const [signedIn, setSignedIn] = useState(false);

  useEffect(() => {
    if (!isConfigured()) { setReady(true); return; }
    let live = true;
    // `.catch` is not optional here: `if (!ready) return null` below means a
    // rejected session read left this route rendering an entirely blank page —
    // no message, no sign-in, nothing to click. Failing to read a session is
    // not being signed in, so it falls through to the sign-in screen.
    void currentSession()
      .then((s) => { if (live) setSignedIn(Boolean(s)); })
      .catch((e) => { console.error("[ops] session read failed", e); })
      .finally(() => { if (live) setReady(true); });
    const { data } = supabaseBrowser()!.auth.onAuthStateChange((_e, s) => {
      if (live) setSignedIn(Boolean(s));
    });
    return () => { live = false; data.subscription.unsubscribe(); };
  }, []);

  if (!ready) return null;
  if (!signedIn) return <SignIn />;
  return <OpsView />;
}
