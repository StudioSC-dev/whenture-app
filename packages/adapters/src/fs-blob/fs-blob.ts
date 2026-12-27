import { randomUUID } from "node:crypto";
import type { Dirent } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import type { BlobStore } from "@whenture/ports";

const gzipAsync = promisify(gzip);
const TEMP_SUFFIX = ".tmp";

export class InvalidBlobKeyError extends Error {
  constructor(key: string) {
    super(`Invalid blob key: ${JSON.stringify(key)}`);
    this.name = "InvalidBlobKeyError";
  }
}

/** Keys are "/"-separated relative paths: no "..", no leading "/", no backslashes, no empty segments. */
function assertValidKey(key: string): void {
  if (key.length === 0 || key.includes("\\") || key.includes("\0"))
    throw new InvalidBlobKeyError(key);
  for (const segment of key.split("/")) {
    if (segment === "" || segment === "." || segment === "..") throw new InvalidBlobKeyError(key);
  }
}

/**
 * BlobStore on the local filesystem under a root folder (the app reads it from BLOB_FS_ROOT).
 *
 * `get` returns the bytes exactly as stored: if `put` was called with `gzip: true`, the caller
 * gets the gzipped bytes back and must gunzip them. The caller knows whether it gzipped; the
 * store keeps no metadata, so `contentType` is accepted and ignored.
 *
 * Writes go to a temp file in the destination folder and are renamed into place, so a reader
 * never sees a partial blob. Temp files end in ".tmp" and are never listed.
 */
export class FsBlobStore implements BlobStore {
  readonly capabilities = { signedUrls: false };
  readonly #root: string;

  constructor(root: string) {
    this.#root = resolve(root);
  }

  #pathOf(key: string): string {
    assertValidKey(key);
    return join(this.#root, ...key.split("/"));
  }

  async put(
    key: string,
    body: Uint8Array,
    opts?: { contentType?: string; gzip?: boolean },
  ): Promise<void> {
    const path = this.#pathOf(key);
    const data = opts?.gzip ? await gzipAsync(body) : body;
    await mkdir(dirname(path), { recursive: true });
    const temp = `${path}.${randomUUID()}${TEMP_SUFFIX}`;
    try {
      await writeFile(temp, data);
      await rename(temp, path);
    } catch (error) {
      await rm(temp, { force: true });
      throw error;
    }
  }

  async get(key: string): Promise<Uint8Array | null> {
    try {
      return new Uint8Array(await readFile(this.#pathOf(key)));
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }

  async *list(prefix: string): AsyncIterable<string> {
    if (prefix.includes("\\") || prefix.startsWith("/") || prefix.split("/").includes("..")) {
      throw new InvalidBlobKeyError(prefix);
    }
    const keys: string[] = [];
    await this.#walk("", keys);
    for (const key of keys.sort()) {
      if (key.startsWith(prefix)) yield key;
    }
  }

  async delete(key: string): Promise<void> {
    await rm(this.#pathOf(key), { force: true });
  }

  async #walk(relative: string, out: string[]): Promise<void> {
    let entries: Dirent[];
    try {
      entries = await readdir(join(this.#root, relative), { withFileTypes: true });
    } catch (error) {
      if (isNotFound(error)) return;
      throw error;
    }
    for (const entry of entries) {
      const next = relative === "" ? entry.name : `${relative}/${entry.name}`;
      if (entry.isDirectory()) await this.#walk(next, out);
      else if (entry.isFile() && !entry.name.endsWith(TEMP_SUFFIX)) out.push(next);
    }
  }
}

function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error.code === "ENOENT" || error.code === "ENOTDIR")
  );
}
