import type { BlobStore } from "@whenture/ports";
import type { RecordedResponse } from "../browser/capture.ts";
import type { CaptureStepResult, RawResponse, SourceId } from "../sources/types.ts";

const SLUG_MAX = 120;

/** UTC time in ISO 8601 basic format, safe in a key: `20261117T103000Z`. */
export function captureTimestamp(at: Date): string {
  return at
    .toISOString()
    .replace(/\.\d{3}Z$/, "Z")
    .replaceAll("-", "")
    .replaceAll(":", "");
}

/**
 * `/travel/flights` becomes `-travel-flights`; `/` becomes an empty string. A long path keeps its
 * last 120 characters, since the end (an RPC method name) is the most telling part.
 */
export function pathSlug(pathname: string): string {
  const slug = pathname
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(-SLUG_MAX)
    .replace(/^-+/, "");
  return slug === "" ? "" : `-${slug}`;
}

function hostPart(url: URL): string {
  const host = url.hostname.toLowerCase().replace(/[^a-z0-9.-]+/g, "-");
  return host === "" ? url.protocol.replace(/[^a-z0-9]/g, "") || "unknown" : host;
}

/** `capture/{source}/{timestamp}/NNN-{host}{path-slug}.bin`, NNN from 001. */
export function captureResponseKey(
  source: SourceId,
  timestamp: string,
  seq: number,
  url: string,
): string {
  let name: string;
  try {
    const u = new URL(url);
    name = `${hostPart(u)}${pathSlug(u.pathname)}`;
  } catch {
    name = "unknown";
  }
  return `capture/${source}/${timestamp}/${String(seq).padStart(3, "0")}-${name}.bin`;
}

export function captureIndexKey(source: SourceId, timestamp: string): string {
  return `capture/${source}/${timestamp}/index.json`;
}

export type CaptureIndexEntry = {
  seq: number;
  key: string;
  url: string;
  status: number;
  contentType: string;
  size: number;
  capturedAt: string;
  resourceType: string;
  method: string;
  /** The request body, for calls that carried one (see `RecordedResponse.postData`). */
  postData?: string;
  postDataTruncated?: true;
  bodyError?: string;
};

export type CaptureIndex = {
  version: 1;
  source: SourceId;
  timestamp: string;
  startUrl: string;
  query: Record<string, string | null>;
  startedAt: string;
  finishedAt: string;
  /** Set when a consent wall, block page or CAPTCHA appeared; what was captured is still saved. */
  blocked: { reason: string } | null;
  steps: CaptureStepResult[];
  responseCount: number;
  totalBytes: number;
  responses: CaptureIndexEntry[];
};

export type CaptureMeta = Omit<
  CaptureIndex,
  "version" | "source" | "timestamp" | "responseCount" | "totalBytes" | "responses"
>;

/** Pure: the index for a capture, one entry per response with its key and size. */
export function buildCaptureIndex(
  source: SourceId,
  timestamp: string,
  responses: readonly RecordedResponse[],
  meta: CaptureMeta,
): CaptureIndex {
  const entries = responses.map(
    (r): CaptureIndexEntry => ({
      seq: r.seq,
      key: captureResponseKey(source, timestamp, r.seq, r.url),
      url: r.url,
      status: r.status,
      contentType: r.contentType,
      size: r.body.byteLength,
      capturedAt: r.capturedAt,
      resourceType: r.resourceType,
      method: r.method,
      ...(r.postData === undefined ? {} : { postData: r.postData }),
      ...(r.postDataTruncated === undefined ? {} : { postDataTruncated: r.postDataTruncated }),
      ...(r.bodyError === undefined ? {} : { bodyError: r.bodyError }),
    }),
  );
  return {
    version: 1,
    source,
    timestamp,
    ...meta,
    responseCount: entries.length,
    totalBytes: entries.reduce((sum, e) => sum + e.size, 0),
    responses: entries,
  };
}

/** Writes every response body as-is, then `index.json` last, so a complete index means a complete capture. */
export async function writeCapture(
  store: BlobStore,
  source: SourceId,
  timestamp: string,
  responses: readonly RecordedResponse[],
  meta: CaptureMeta,
): Promise<{ indexKey: string; index: CaptureIndex }> {
  const index = buildCaptureIndex(source, timestamp, responses, meta);
  for (const [i, r] of responses.entries()) {
    const entry = index.responses[i];
    if (entry === undefined) throw new Error("capture index is missing a response");
    await store.put(entry.key, r.body, r.contentType ? { contentType: r.contentType } : {});
  }
  const indexKey = captureIndexKey(source, timestamp);
  await store.put(indexKey, new TextEncoder().encode(`${JSON.stringify(index, null, 2)}\n`), {
    contentType: "application/json",
  });
  return { indexKey, index };
}

const manilaDate = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Manila",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** The run's calendar date in Asia/Manila (where the scraping windows are), `yyyy-mm-dd`. */
export function rawRunDate(at: Date): string {
  return manilaDate.format(at);
}

/** `raw/{source}/{yyyy-mm-dd}/{run_id}.json.gz`: where the runner keeps a job's responses. */
export function rawRunKey(source: SourceId, at: Date, runId: string): string {
  return `raw/${source}/${rawRunDate(at)}/${runId}.json.gz`;
}

/** Pure: a run's responses as JSON, bodies in base64. Gzipped by the store on write. */
export function encodeRawRun(raw: readonly RawResponse[]): Uint8Array {
  const doc = {
    version: 1,
    responses: raw.map((r) => ({
      url: r.url,
      status: r.status,
      contentType: r.contentType,
      capturedAt: r.capturedAt,
      body: Buffer.from(r.body.buffer, r.body.byteOffset, r.body.byteLength).toString("base64"),
    })),
  };
  return new TextEncoder().encode(JSON.stringify(doc));
}

/** Writes a run's responses gzipped and returns the key (for `scrape_run.raw_key`). */
export async function writeRawRun(
  store: BlobStore,
  source: SourceId,
  at: Date,
  runId: string,
  raw: readonly RawResponse[],
): Promise<string> {
  const key = rawRunKey(source, at, runId);
  await store.put(key, encodeRawRun(raw), { contentType: "application/json", gzip: true });
  return key;
}
