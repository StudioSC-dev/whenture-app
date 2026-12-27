import { gzipSync } from "node:zlib";
import type { BlobStore } from "../blob-store.ts";

/**
 * In-memory BlobStore for tests. Same semantics as the filesystem adapter: `get` returns the
 * bytes as stored (gzipped when `put` was called with `gzip: true`), `list` yields keys in
 * sorted order, `delete` of a missing key is a no-op.
 */
export class MemoryBlobStore implements BlobStore {
  readonly capabilities = { signedUrls: false };
  readonly #blobs = new Map<string, { body: Uint8Array; contentType: string | undefined }>();

  async put(
    key: string,
    body: Uint8Array,
    opts?: { contentType?: string; gzip?: boolean },
  ): Promise<void> {
    const stored = opts?.gzip ? new Uint8Array(gzipSync(body)) : new Uint8Array(body);
    this.#blobs.set(key, { body: stored, contentType: opts?.contentType });
  }

  async get(key: string): Promise<Uint8Array | null> {
    const blob = this.#blobs.get(key);
    return blob ? new Uint8Array(blob.body) : null;
  }

  async *list(prefix: string): AsyncIterable<string> {
    for (const key of [...this.#blobs.keys()].sort()) {
      if (key.startsWith(prefix)) yield key;
    }
  }

  async delete(key: string): Promise<void> {
    this.#blobs.delete(key);
  }

  /** Test helper: the content type recorded by `put`, if any. */
  contentTypeOf(key: string): string | undefined {
    return this.#blobs.get(key)?.contentType;
  }
}
