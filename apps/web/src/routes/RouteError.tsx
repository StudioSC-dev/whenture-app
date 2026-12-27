import type { ProblemCode } from "@whenture/contracts";

/** The typed error states a route can render. */
export type RouteErrorState =
  | { kind: "invalid_input"; fields: string[] }
  | { kind: "problem"; code: ProblemCode }
  | { kind: "request_error" };

const MESSAGES: Record<ProblemCode, string> = {
  unauthenticated: "You are signed out.",
  unknown_user: "This token belongs to no user.",
  invalid_request: "The API rejected the request.",
  not_found: "Nothing was found for this destination and month.",
  internal: "The API hit an internal error.",
  forbidden: "Your role on this trip does not allow that change.",
  conflict: "That change clashes with the trip as it is now.",
  idempotency_key_required: "The request was missing its repeat-safety key.",
  idempotency_key_reused: "That request key was already used for a different request.",
};

export function RouteError({ state }: { state: RouteErrorState }) {
  const kind = state.kind === "problem" ? state.code : state.kind;
  const message =
    state.kind === "invalid_input"
      ? `These inputs are not valid: ${state.fields.join(", ")}.`
      : state.kind === "problem"
        ? MESSAGES[state.code]
        : "The request failed.";
  return (
    <section
      role="alert"
      data-testid="route-error"
      data-error-kind={kind}
      className="rounded-md border border-border-strong bg-bad-tint p-4 text-bad"
    >
      <h2 className="font-semibold">Something went wrong</h2>
      <p>{message}</p>
    </section>
  );
}
