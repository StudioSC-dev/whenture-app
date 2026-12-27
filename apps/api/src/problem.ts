import type { ProblemCode, TripProblem } from "@whenture/contracts";

const TITLES: Record<ProblemCode, string> = {
  unauthenticated: "Unauthorized",
  unknown_user: "Forbidden",
  invalid_request: "Bad Request",
  not_found: "Not Found",
  internal: "Internal Server Error",
  forbidden: "Forbidden",
  conflict: "Conflict",
  idempotency_key_required: "Bad Request",
  idempotency_key_reused: "Unprocessable Content",
};

const STATUS: Record<ProblemCode, number> = {
  unauthenticated: 401,
  unknown_user: 403,
  invalid_request: 400,
  not_found: 404,
  internal: 500,
  forbidden: 403,
  conflict: 409,
  idempotency_key_required: 400,
  idempotency_key_reused: 422,
};

/** Thrown by middleware and handlers to answer with a problem response. */
export class ProblemError extends Error {
  readonly code: ProblemCode;
  readonly detail: string | undefined;
  readonly headers: Readonly<Record<string, string>>;

  constructor(
    code: ProblemCode,
    options: { detail?: string; headers?: Record<string, string> } = {},
  ) {
    super(TITLES[code]);
    this.name = "ProblemError";
    this.code = code;
    this.detail = options.detail;
    this.headers = options.headers ?? {};
  }
}

/** An RFC 9457 `application/problem+json` response with a stable `code`. */
export function problemResponse(
  code: ProblemCode,
  options: { detail?: string | undefined; headers?: Readonly<Record<string, string>> } = {},
): Response {
  const body: TripProblem = {
    type: "about:blank",
    title: TITLES[code],
    status: STATUS[code],
    code,
    ...(options.detail === undefined ? {} : { detail: options.detail }),
  };
  return new Response(JSON.stringify(body), {
    status: body.status,
    headers: { ...options.headers, "Content-Type": "application/problem+json" },
  });
}
