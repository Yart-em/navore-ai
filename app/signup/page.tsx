"use client";

import { useState } from "react";
import { SignUp } from "@/components/SignUp";
import { SignIn } from "@/components/SignIn";
import { RequestReset } from "@/components/ResetPassword";

/**
 * A real URL for creating an account.
 *
 * Sign-up used to be component state on `/`, which meant it could not be
 * linked, bookmarked, or put in an invitation email — and `/account` had
 * already argued that a screen people are SENT to deserves its own route.
 * Sign-up has the stronger claim of the two.
 */
export default function SignUpPage() {
  const [mode, setMode] = useState<"up" | "in" | "reset">("up");
  const [email, setEmail] = useState("");
  const go = (m: "up" | "in" | "reset") => (e?: string) => { if (e) setEmail(e); setMode(m); };

  if (mode === "in") return <SignIn initialEmail={email} onSignUp={go("up")} onForgot={go("reset")} />;
  if (mode === "reset") {
    return (
      <div style={{ minHeight: "100vh", display: "grid", placeItems: "center", padding: 24 }}>
        <div style={{ width: "100%", maxWidth: 380 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 9, marginBottom: 22 }}>
            <span className="wordmark">Navore<i>.</i></span>
          </div>
          <RequestReset initialEmail={email} onSignIn={go("in")} />
        </div>
      </div>
    );
  }
  return <SignUp initialEmail={email} onSignIn={go("in")} onReset={go("reset")} />;
}
