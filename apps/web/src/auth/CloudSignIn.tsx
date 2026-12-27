import { Button } from "react-aria-components";
import { DevBearerForm } from "./SignIn.tsx";
import { signInError } from "./sign-in-error.ts";

/** Opens the API's sign-in route in this window. It comes back to the page the traveler is on. */
function startSignIn() {
  const { pathname, search, hash } = window.location;
  const returnTo = encodeURIComponent(`${pathname}${search}${hash}`);
  window.location.assign(`/v1/auth/sign-in?return_to=${returnTo}`);
}

/**
 * The cloud build's sign-in screen. The server does the sign-in, so this page never sees a token.
 * The dev bearer paste is shown only in a build made with WHENTURE_ENV=dev.
 */
export function CloudSignIn() {
  const error = signInError.get();
  return (
    <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center gap-4 p-6">
      <h1 className="text-2xl font-semibold text-ink">Sign in</h1>
      {error !== null ? (
        <p
          role="alert"
          data-testid="sign-in-error"
          className="rounded-md border border-border-strong bg-bad-tint p-3 text-bad"
        >
          {error}
        </p>
      ) : null}
      <Button
        onPress={startSignIn}
        className="min-h-11 rounded-md bg-ink px-4 py-2 text-surface hover:bg-ink-hover"
      >
        Continue to sign-in
      </Button>
      {__WHENTURE_DEV_SIGN_IN__ ? (
        <section aria-labelledby="dev-sign-in" className="flex flex-col gap-3">
          <h2 id="dev-sign-in" className="font-semibold text-ink">
            Development sign-in
          </h2>
          <p className="text-ink-dim">
            Paste a bearer token from the API's dev:token command. It is kept in memory only.
          </p>
          <DevBearerForm />
        </section>
      ) : null}
    </main>
  );
}
