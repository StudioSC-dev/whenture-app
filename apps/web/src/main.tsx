import "@whenture/tokens/tokens.css";
import "./styles/app.css";
import { registerSW } from "virtual:pwa-register";
import { QueryClientProvider } from "@tanstack/react-query";
import { type ReactNode, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { CloudGate } from "./auth/CloudGate.tsx";
import { cloudSession } from "./auth/cloud-session.ts";
import { isCookieMarker } from "./auth/cookie-session.ts";
import { signInError, takeSignInError } from "./auth/sign-in-error.ts";
import { tokenStore } from "./auth/token-store.ts";
import { queryClient } from "./query-client.ts";
import { AppRouter, router } from "./router.tsx";
import { wireSession } from "./session.ts";

registerSW({ immediate: true });

function render(app: ReactNode) {
  const container = document.getElementById("root");
  if (!container) throw new Error("missing #root");
  createRoot(container).render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>{app}</QueryClientProvider>
    </StrictMode>,
  );
}

/** The cloud build: asks the server who is signed in before the first route shows. */
function startCloud() {
  const { message, href } = takeSignInError(router.history.location.href);
  if (message !== null) router.history.replace(href);
  signInError.set(message);
  // A message about a failed sign-in means nothing to somebody who is signed in.
  tokenStore.subscribe(() => {
    if (tokenStore.get() !== null) signInError.set(null);
  });

  // Wired once the first answer is in and before the routes show, so that answer is not a
  // credential change that loads the first route twice.
  const unsubscribe = cloudSession.subscribe(() => {
    if (cloudSession.opening() !== "ready") return;
    unsubscribe();
    wireSession(tokenStore, queryClient, router);
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && isCookieMarker(tokenStore.get())) {
      void cloudSession.check();
    }
  });
  render(
    <CloudGate session={cloudSession}>
      <AppRouter />
    </CloudGate>,
  );
  void cloudSession.open();
}

if (__WHENTURE_PROFILE__ === "cloud") {
  startCloud();
} else {
  wireSession(tokenStore, queryClient, router);
  render(<AppRouter />);
}
