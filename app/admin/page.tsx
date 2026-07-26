"use client";

import { useEffect, useState } from "react";
import { AdminView } from "@/components/AdminView";
import { SignIn } from "@/components/SignIn";
import { currentSession, isConfigured, supabaseBrowser } from "@/lib/ui/client";

/**
 * /admin — desks and the desk-visibility boundary.
 *
 * Its own route rather than a cockpit tab, for the same reason /connect is:
 * it is visited rarely and deliberately, it must be linkable (an owner will be
 * sent here by a support reply), and nothing in it belongs next to a live
 * negotiation thread.
 */
export default function AdminPage() {
  const [ready, setReady] = useState(false);
  const [signedIn, setSignedIn] = useState(false);

  useEffect(() => {
    if (!isConfigured()) {
      setReady(true);
      return;
    }
    let live = true;
    void currentSession().then((s) => {
      if (!live) return;
      setSignedIn(Boolean(s));
      setReady(true);
    });
    const { data } = supabaseBrowser()!.auth.onAuthStateChange((_e, s) => {
      if (live) setSignedIn(Boolean(s));
    });
    return () => {
      live = false;
      data.subscription.unsubscribe();
    };
  }, []);

  if (!ready) return null;
  if (!signedIn) return <SignIn />;
  return <AdminView />;
}
