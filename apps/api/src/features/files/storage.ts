import type { BlobStore } from "@whenture/ports";
import type { Logger } from "pino";

/*
 * The files' storage inside a request. Every call has a time limit, and an error says only which
 * call failed and the class of the original error: its message can hold a file name or a key.
 */

/** The longest one storage call may take. */
const LIMIT_MS = 20_000;

class StorageTimeout extends Error {}

class StorageError extends Error {
  constructor(call: string, error: unknown) {
    super(
      `File storage ${call} failed: ${error instanceof Error ? error.constructor.name : typeof error}`,
    );
    this.name = "StorageError";
  }
}

/** A file's id, which logs may hold, and the storage key of its object, which they may not. */
export type StoredObject = { id: string; key: string };

export interface FileStorage {
  put(key: string, bytes: Uint8Array, contentType: string): Promise<void>;
  get(key: string): Promise<Uint8Array | null>;
  /**
   * Tries once to delete an object, after the caller's answer is ready and without holding it up. A
   * failure is only logged: the object stays behind, private, with nothing pointing to it.
   */
  discard(object: StoredObject): void;
}

export function fileStorage(store: BlobStore, log: Logger, limitMs = LIMIT_MS): FileStorage {
  async function bounded<T>(name: string, call: () => Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new StorageTimeout()), limitMs);
    });
    try {
      return await Promise.race([call(), late]);
    } catch (error) {
      throw new StorageError(name, error);
    } finally {
      clearTimeout(timer);
    }
  }
  return {
    put: (key, bytes, contentType) => bounded("put", () => store.put(key, bytes, { contentType })),
    get: (key) => bounded("get", () => store.get(key)),
    discard({ id, key }) {
      setImmediate(() => {
        bounded("delete", () => store.delete(key)).catch((err: unknown) =>
          log.error({ fileId: id, err }, "a file's object was not deleted"),
        );
      });
    },
  };
}
