"use client";

import { useEffect, useState } from "react";
import { CommsView } from "@/components/CommsView";
import { SignIn } from "@/components/SignIn";
import { currentSession, isConfigured, supabaseBrowser } from "@/lib/ui/client";

/**
 * `/comms` — the desk's own communication history (X26). A standalone route
 * for now, same pattern as /ops: the boundary is the JWT on /api/comms (RLS
 * scopes every row to the caller's tenant), not the page. The F12 rail can
 * link it when the [ui] lane wants it there — one ledger, two readers.
 */
export default function CommsPage() {
  const [ready, setReady] = useState(false);
  const [signedIn, setSignedIn] = useState(false);

  useEffect(() => {
    if (!isConfigured()) { setReady(true); return; }
    let live = true;
    void currentSession()
      .then((s) => { if (live) setSignedIn(Boolean(s)); })
      .catch((e) => { console.error("[comms] session read failed", e); })
      .finally(() => { if (live) setReady(true); });
    const { data } = supabaseBrowser()!.auth.onAuthStateChange((_e, s) => {
      if (live) setSignedIn(Boolean(s));
    });
    return () => { live = false; data.subscription.unsubscribe(); };
  }, []);

  if (!ready) return null;
  if (!signedIn) return <SignIn />;
  return <CommsView />;
}
