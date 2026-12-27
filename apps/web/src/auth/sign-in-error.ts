/*
 * A failed sign-in comes back to the app as `sign_in_error` in the URL (the API's sign-in routes).
 * It is taken out of the URL at startup and shown on the sign-in screen.
 */

const PARAM = "sign_in_error";

const MESSAGES: Record<string, string> = {
  cancelled: "Sign-in was cancelled.",
  expired: "That sign-in took too long or was already used. Try again.",
  failed: "Sign-in didn't work. Try again.",
  unavailable: "Sign-in can't be reached right now. Try again in a moment.",
  unknown_user: "That account isn't one of the travelers on Whenture. Try another account.",
};

const isOurs = (part: string) => part === PARAM || part.startsWith(`${PARAM}=`);

/**
 * Splits `href` (a path with its query and fragment) into the message for its `sign_in_error`, or
 * null, and the same path without it. The rest stays exactly as it was. An unknown code gets the
 * general message.
 */
export function takeSignInError(href: string): { message: string | null; href: string } {
  const hashAt = href.indexOf("#");
  const hash = hashAt < 0 ? "" : href.slice(hashAt);
  const [path = "", ...query] = (hashAt < 0 ? href : href.slice(0, hashAt)).split("?");
  const parts = query.join("?").split("&");
  const ours = parts.find(isOurs);
  if (ours === undefined) return { message: null, href };
  const code = ours.slice(PARAM.length + 1);
  const message = (Object.hasOwn(MESSAGES, code) ? MESSAGES[code] : MESSAGES.failed) ?? null;
  const rest = parts.filter((part) => !isOurs(part)).join("&");
  return { message, href: `${path}${rest === "" ? "" : `?${rest}`}${hash}` };
}

/** The last sign-in failure, for the sign-in screen. Dropped once somebody is signed in. */
let message: string | null = null;

export const signInError = {
  get: (): string | null => message,
  set(next: string | null): void {
    message = next;
  },
};
