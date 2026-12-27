import { useRef, useState } from "react";
import { cloudSession } from "./cloud-session.ts";
import { isCookieMarker } from "./cookie-session.ts";
import { tokenStore } from "./token-store.ts";

/** Where a sign-out stands: none started, one waiting on the server, or one the server refused. */
export type SignOutState = "idle" | "busy" | "unconfirmed";

/**
 * Sign-out, for the account menu. A cookie session ends on the server first, and the sign-in screen
 * shows only once that is confirmed: otherwise a traveler could walk away still signed in. A pasted
 * bearer is only in this page, so it is dropped here. `onSignedOut` runs after either. The state
 * lives with whoever calls this, so it outlives the menu; while one sign-out waits on the server, a
 * second does nothing.
 */
export function useSignOut(onSignedOut?: () => void): {
  state: SignOutState;
  signOut: () => void;
} {
  const [state, setState] = useState<SignOutState>("idle");
  const inFlight = useRef(false);

  const signOut = async () => {
    if (inFlight.current) return;
    if (isCookieMarker(tokenStore.get())) {
      inFlight.current = true;
      setState("busy");
      const confirmed = await cloudSession.signOut();
      inFlight.current = false;
      setState(confirmed ? "idle" : "unconfirmed");
      if (!confirmed) return;
    } else {
      tokenStore.clear();
    }
    onSignedOut?.();
  };

  return { state, signOut: () => void signOut() };
}

/** What a refused sign-out says, until the next one starts. */
export function SignOutMessage({ state }: { state: SignOutState }) {
  if (state !== "unconfirmed") return null;
  return (
    <p role="alert" className="max-w-56 text-right text-bad text-sm">
      Sign-out couldn't be confirmed. Try again.
    </p>
  );
}
