export interface BlobStore {
  readonly capabilities: { signedUrls: boolean };
  put(
    key: string,
    body: Uint8Array,
    opts?: { contentType?: string; gzip?: boolean },
  ): Promise<void>;
  get(key: string): Promise<Uint8Array | null>;
  list(prefix: string): AsyncIterable<string>;
  delete(key: string): Promise<void>;
}
