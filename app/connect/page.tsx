"use client";

import { useEffect, useState } from "react";
import { ConnectView } from "@/components/ConnectView";
import { SignIn } from "@/components/SignIn";
import { currentSession, isConfigured, supabaseBrowser } from "@/lib/ui/client";

/**
 * /connect — attach a broker's Gmail, Outlook, WhatsApp or Telegram.
 *
 * Its own route rather than a tab in the cockpit: this is the first thing a new
 * desk does, it is linkable in an onboarding email, and it must be reachable
 * before there is any data for the cockpit to show.
 */
export default function ConnectPage() {
  const [ready, setReady] = useState(false);
  const [signedIn, setSignedIn] = useState(false);

  useEffect(() => {
    if (!isConfigured()) {
      setReady(true);
      return;
    }
    // `live` matches the pattern in app/page.tsx and Shell.tsx: the session
    // lookup can resolve after a sign-out has already unmounted this.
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
  return <ConnectView />;
}
