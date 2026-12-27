import type { RawResponse } from "../sources/types.ts";

/** The resource types worth keeping: the data calls and the page documents. */
export const RECORDED_RESOURCE_TYPES: ReadonlySet<string> = new Set(["xhr", "fetch", "document"]);

export type RecordedResponse = RawResponse & {
  /** Order the responses arrived in, from 1. */
  seq: number;
  resourceType: string;
  /** The request's HTTP method. */
  method: string;
  /**
   * The request body (Google's RPC calls carry their query in it), cut at `MAX_POST_DATA` characters
   * with `postDataTruncated` set. Absent when the request had none.
   */
  postData?: string;
  postDataTruncated?: true;
  /** Why the body is empty when it could not be read (a redirect, an aborted request). */
  bodyError?: string;
};

/** Longest request body kept per response; telemetry posts can be large and are not needed whole. */
export const MAX_POST_DATA = 65_536;

/** The parts of a Playwright `Response` the recorder reads. */
export type ResponseLike = {
  url(): string;
  status(): number;
  headers(): Record<string, string>;
  body(): Promise<Uint8Array>;
  request(): { resourceType(): string; method(): string; postData(): string | null };
};

/** The parts of a Playwright `Page` the recorder needs. */
export type ResponseSource = {
  on(event: "response", listener: (response: ResponseLike) => void): unknown;
  off(event: "response", listener: (response: ResponseLike) => void): unknown;
};

export type ResponseRecorder = {
  /** Responses seen so far, including those whose bodies are still being read. */
  count(): number;
  /**
   * Stops listening, waits for pending bodies (up to `bodyTimeoutMs`, default 15 s), and returns
   * everything in arrival order.
   */
  stop(bodyTimeoutMs?: number): Promise<RecordedResponse[]>;
  /**
   * Everything recorded so far, without stopping: waits for the bodies already pending (same
   * deadline as `stop`). Lets a source look at the data while it still drives the page.
   */
  snapshot(bodyTimeoutMs?: number): Promise<RecordedResponse[]>;
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message.split("\n")[0] || error.name : String(error);
}

/**
 * Records every `xhr`, `fetch` and `document` response of a page: URL, status, content type and
 * body, plus the request's method and body. A body that can't be read is saved empty with the
 * reason, so the capture never fails on it.
 */
export function recordResponses(
  page: ResponseSource,
  now: () => Date = () => new Date(),
): ResponseRecorder {
  const pending: Promise<RecordedResponse>[] = [];
  const bases: Omit<RecordedResponse, "body">[] = [];
  let seq = 0;

  const listener = (response: ResponseLike): void => {
    const request = response.request();
    const resourceType = request.resourceType();
    if (!RECORDED_RESOURCE_TYPES.has(resourceType)) return;
    seq += 1;
    const postData = request.postData();
    const base: Omit<RecordedResponse, "body"> = {
      seq,
      resourceType,
      method: request.method(),
      url: response.url(),
      status: response.status(),
      contentType: response.headers()["content-type"] ?? "",
      capturedAt: now().toISOString(),
    };
    if (postData !== null) {
      base.postData = postData.slice(0, MAX_POST_DATA);
      if (postData.length > MAX_POST_DATA) base.postDataTruncated = true;
    }
    bases.push(base);
    pending.push(
      response.body().then(
        (body): RecordedResponse => ({ ...base, body: new Uint8Array(body) }),
        (error: unknown): RecordedResponse => ({
          ...base,
          body: new Uint8Array(0),
          bodyError: errorMessage(error),
        }),
      ),
    );
  };

  /** Pending bodies so far; past the deadline a body is saved empty with a reason (a long poll). */
  async function settled(bodyTimeoutMs: number): Promise<RecordedResponse[]> {
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), bodyTimeoutMs);
    });
    const all = await Promise.all(
      pending.slice().map(async (p, i) => {
        const result = await Promise.race([p, deadline]);
        if (result !== "timeout") return result;
        const base = bases[i];
        if (base === undefined) throw new Error("recorder lost a response");
        return { ...base, body: new Uint8Array(0), bodyError: "body not finished in time" };
      }),
    );
    clearTimeout(timer);
    return all.sort((a, b) => a.seq - b.seq);
  }

  page.on("response", listener);
  return {
    count: () => seq,
    async stop(bodyTimeoutMs = 15_000) {
      page.off("response", listener);
      return settled(bodyTimeoutMs);
    },
    snapshot: (bodyTimeoutMs = 15_000) => settled(bodyTimeoutMs),
  };
}
