import { gunzipSync } from "node:zlib";
import type { BlobStore } from "@whenture/ports";
import { describe, expect, it } from "vitest";

const enc = new TextEncoder();
const dec = new TextDecoder();

async function collect(iter: AsyncIterable<string>): Promise<string[]> {
  const out: string[] = [];
  for await (const k of iter) out.push(k);
  return out;
}

/** The same BlobStore behaviour every implementation must show. */
export function blobStoreContract(name: string, make: () => Promise<BlobStore> | BlobStore): void {
  describe(`BlobStore contract: ${name}`, () => {
    it("reports no signed URL support", async () => {
      expect((await make()).capabilities.signedUrls).toBe(false);
    });

    it("round trips bytes, including binary", async () => {
      const store = await make();
      const body = new Uint8Array([0, 1, 2, 255, 254]);
      await store.put("raw/a.bin", body);
      expect(await store.get("raw/a.bin")).toEqual(body);
    });

    it("overwrites an existing key", async () => {
      const store = await make();
      await store.put("k", enc.encode("one"));
      await store.put("k", enc.encode("two"));
      expect(dec.decode((await store.get("k")) ?? new Uint8Array())).toBe("two");
    });

    it("returns null for a missing key", async () => {
      expect(await (await make()).get("nope/missing")).toBeNull();
    });

    it("returns gzipped bytes as stored when gzip is true", async () => {
      const store = await make();
      await store.put("z/page.html", enc.encode("<html>hello</html>"), { gzip: true });
      const stored = await store.get("z/page.html");
      expect(stored).not.toBeNull();
      expect(dec.decode(gunzipSync(stored ?? new Uint8Array()))).toBe("<html>hello</html>");
    });

    it("lists keys by prefix", async () => {
      const store = await make();
      for (const k of ["a/1", "a/sub/2", "b/3", "ab/4"]) await store.put(k, enc.encode("x"));
      expect(await collect(store.list("a/"))).toEqual(["a/1", "a/sub/2"]);
      expect(await collect(store.list(""))).toEqual(["a/1", "a/sub/2", "ab/4", "b/3"]);
      expect(await collect(store.list("zzz/"))).toEqual([]);
    });

    it("deletes, and delete of a missing key is a no-op", async () => {
      const store = await make();
      await store.put("d/1", enc.encode("x"));
      await store.delete("d/1");
      await store.delete("d/1");
      expect(await store.get("d/1")).toBeNull();
      expect(await collect(store.list("d/"))).toEqual([]);
    });
  });
}
