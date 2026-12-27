import createClient, { type Middleware } from "openapi-fetch";
import {
  authHeaders,
  type SentRequest,
  type SessionAnswers,
  sessionAnswers,
} from "../auth/cookie-session.ts";
import type { paths } from "./schema.gen.ts";

/** Thrown before any request is made when there is no bearer token. */
export class MissingBearerError extends Error {
  constructor() {
    super("no bearer token");
    this.name = "MissingBearerError";
  }
}

export interface ApiClientOptions {
  baseUrl: string;
  getToken: () => string | null;
  /** Called when the API answers 401 and that still says something about the session. */
  onUnauthorized: () => void;
  /** The order of answers; the app's own unless a test gives another. */
  answers?: SessionAnswers;
  fetch?: (request: Request) => Promise<Response>;
}

/** The typed client: types come from packages/contracts/openapi.json (src/api/schema.gen.ts). */
export function createApiClient(options: ApiClientOptions) {
  const client = createClient<paths>({
    baseUrl: options.baseUrl,
    // The API marks month responses private with a max-age and does not vary them by bearer, so
    // the browser's HTTP cache could hand one session's response to another. Never use it.
    cache: "no-store",
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  const answers = options.answers ?? sessionAnswers;
  const sent = new WeakMap<Request, SentRequest>();
  const credential: Middleware = {
    onRequest({ request }) {
      const token = options.getToken();
      if (token === null) throw new MissingBearerError();
      for (const [name, value] of Object.entries(authHeaders(token))) {
        request.headers.set(name, value);
      }
      sent.set(request, answers.sent(token));
      return request;
    },
    onResponse({ request, response }) {
      const asked = sent.get(request);
      if (response.status === 401 && asked && answers.refuse(asked, options.getToken())) {
        options.onUnauthorized();
      }
      return undefined;
    },
  };
  client.use(credential);
  return client;
}

export type ApiClient = ReturnType<typeof createApiClient>;
