import type { RawResponse } from "./types.ts";

/**
 * A source failed after fetching something. Carries the raw responses so the runner still saves
 * them, whatever the source: they are what the next parser version is written against.
 */
export class SourceError extends Error {
  override readonly name: string = "SourceError";
  readonly raw: RawResponse[];

  constructor(message: string, raw: RawResponse[]) {
    super(message);
    this.raw = raw;
  }
}

/**
 * A parser met a response shape it doesn't know. The runner saves the raw responses and alerts.
 */
export class ParseError extends SourceError {
  override readonly name = "ParseError";
  readonly parserVersion: string;

  constructor(message: string, raw: RawResponse[], parserVersion: string) {
    super(message, raw);
    this.parserVersion = parserVersion;
  }
}
