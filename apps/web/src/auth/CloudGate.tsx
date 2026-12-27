import { type ReactNode, useSyncExternalStore } from "react";
import { Button } from "react-aria-components";
import type { CloudSession } from "./cloud-session.ts";

/**
 * Stands in for the routes until the server has said who is signed in. Without an answer it says
 * so: never the sign-in screen, which would look like having been signed out.
 */
export function CloudGate({ session, children }: { session: CloudSession; children?: ReactNode }) {
  const opening = useSyncExternalStore(session.subscribe, session.opening, session.opening);
  if (opening === "ready") return children;
  return (
    <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center gap-4 p-6">
      {opening === "opening" ? (
        <p role="status" className="text-center text-ink-dim">
          Opening Whenture
        </p>
      ) : (
        <>
          <div role="alert" className="flex flex-col gap-2">
            <h1 className="text-2xl font-semibold text-ink">Whenture can't be reached</h1>
            <p className="text-ink-dim">Check your connection, then try again.</p>
          </div>
          <Button
            onPress={() => void session.open()}
            className="min-h-11 rounded-md bg-ink px-4 py-2 text-surface hover:bg-ink-hover"
          >
            Try again
          </Button>
        </>
      )}
    </main>
  );
}
