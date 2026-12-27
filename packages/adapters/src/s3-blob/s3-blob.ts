import {
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  type ListObjectsV2CommandOutput,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type { BlobStore } from "@whenture/ports";
import { InvalidBlobKeyError } from "../fs-blob/index.ts";
import type { S3BlobConfig } from "./config.ts";

/** An S3 call failed. The message holds the operation and the error name, never a credential. */
export class S3BlobError extends Error {
  constructor(operation: string, cause: unknown) {
    const name = cause instanceof Error ? cause.name : "UnknownError";
    super(`S3 ${operation} failed: ${name}`);
    this.name = "S3BlobError";
  }
}

const MAX_SIGNED_TTL_SECONDS = 7 * 24 * 60 * 60;

/** Keys are "/"-separated with no empty, "." or ".." segments, like the filesystem store. */
function assertValidKey(key: string): void {
  if (key.length === 0 || key.includes("\\") || key.includes("\0"))
    throw new InvalidBlobKeyError(key);
  for (const segment of key.split("/")) {
    if (segment === "" || segment === "." || segment === "..") throw new InvalidBlobKeyError(key);
  }
}

function isMissing(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const e = error as { name?: string; $metadata?: { httpStatusCode?: number } };
  // A mistyped bucket is a 404 too, but it is a setup error, not a missing key
  if (e.name === "NoSuchBucket") return false;
  return e.name === "NoSuchKey" || e.$metadata?.httpStatusCode === 404;
}

/**
 * BlobStore over the S3 API (any S3-compatible server). Objects are private: nothing here sets
 * an ACL or a public policy, and reads outside the app go through `signedGetUrl`.
 *
 * `get` returns the bytes exactly as stored, so a `gzip: true` put comes back gzipped, like the
 * filesystem store; the object also carries `Content-Encoding: gzip` for a client that follows
 * a signed link.
 */
export class S3BlobStore implements BlobStore {
  readonly capabilities = { signedUrls: true };
  readonly #client: S3Client;
  readonly #bucket: string;
  readonly #pageSize: number | undefined;

  /** `pageSize` caps keys per list request (the server default, 1000, when unset). */
  constructor(config: S3BlobConfig, options: { pageSize?: number } = {}) {
    this.#bucket = config.bucket;
    this.#pageSize = options.pageSize;
    this.#client = new S3Client({
      endpoint: config.endpoint,
      region: config.region,
      forcePathStyle: config.forcePathStyle,
      credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
      // Checksums only where the S3 API demands them: other S3 servers may not accept the extras
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
    });
  }

  async put(
    key: string,
    body: Uint8Array,
    opts?: { contentType?: string; gzip?: boolean },
  ): Promise<void> {
    assertValidKey(key);
    try {
      await this.#client.send(
        new PutObjectCommand({
          Bucket: this.#bucket,
          Key: key,
          Body: body,
          ContentType: opts?.contentType,
          ContentEncoding: opts?.gzip ? "gzip" : undefined,
        }),
      );
    } catch (error) {
      throw new S3BlobError("put", error);
    }
  }

  async get(key: string): Promise<Uint8Array | null> {
    assertValidKey(key);
    try {
      const out = await this.#client.send(new GetObjectCommand({ Bucket: this.#bucket, Key: key }));
      if (!out.Body) return null;
      return await out.Body.transformToByteArray();
    } catch (error) {
      if (isMissing(error)) return null;
      throw new S3BlobError("get", error);
    }
  }

  async *list(prefix: string): AsyncIterable<string> {
    let token: string | undefined;
    do {
      let page: ListObjectsV2CommandOutput;
      try {
        page = await this.#client.send(
          new ListObjectsV2Command({
            Bucket: this.#bucket,
            Prefix: prefix,
            MaxKeys: this.#pageSize,
            ContinuationToken: token,
          }),
        );
      } catch (error) {
        throw new S3BlobError("list", error);
      }
      for (const object of page.Contents ?? []) if (object.Key) yield object.Key;
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
  }

  async delete(key: string): Promise<void> {
    assertValidKey(key);
    try {
      await this.#client.send(new DeleteObjectCommand({ Bucket: this.#bucket, Key: key }));
    } catch (error) {
      if (isMissing(error)) return;
      throw new S3BlobError("delete", error);
    }
  }

  /** A link that fetches the object without credentials until `ttlSeconds` pass (1 to 604800). */
  async signedGetUrl(key: string, ttlSeconds: number): Promise<string> {
    assertValidKey(key);
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > MAX_SIGNED_TTL_SECONDS)
      throw new RangeError(`ttlSeconds must be an integer from 1 to ${MAX_SIGNED_TTL_SECONDS}`);
    try {
      return await getSignedUrl(
        this.#client,
        new GetObjectCommand({ Bucket: this.#bucket, Key: key }),
        { expiresIn: ttlSeconds },
      );
    } catch (error) {
      throw new S3BlobError("sign", error);
    }
  }

  /** Closes the client's sockets. */
  destroy(): void {
    this.#client.destroy();
  }
}
