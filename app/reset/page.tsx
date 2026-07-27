"use client";

import { SetNewPassword } from "@/components/ResetPassword";

/**
 * Where the emailed reset link lands.
 *
 * Its own route because it has to be: the link in the mail points at a URL, and
 * that URL has to exist. Supabase's client consumes the recovery token from the
 * fragment on load, so by the time this renders the session is either in place
 * or the link was expired — `SetNewPassword` tells those apart and says which.
 */
export default function ResetPage() {
  return (
    <div style={{ minHeight: "100vh", display: "grid", placeItems: "center", padding: 24 }}>
      <div style={{ width: "100%", maxWidth: 380 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 9, marginBottom: 22 }}>
          <span className="wordmark">Navore<i>.</i></span>
        </div>
        <SetNewPassword />
      </div>
    </div>
  );
}
