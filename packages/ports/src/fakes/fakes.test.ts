import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { MemoryBlobStore, MemoryNotifier } from "./index.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();

describe("MemoryBlobStore", () => {
  it("round trips and returns null for a missing key", async () => {
    const store = new MemoryBlobStore();
    expect(await store.get("a/b")).toBeNull();
    await store.put("a/b", enc.encode("hi"), { contentType: "text/plain" });
    expect(dec.decode((await store.get("a/b")) ?? new Uint8Array())).toBe("hi");
    expect(store.contentTypeOf("a/b")).toBe("text/plain");
    expect(store.capabilities.signedUrls).toBe(false);
  });

  it("stores gzipped bytes when asked", async () => {
    const store = new MemoryBlobStore();
    await store.put("k", enc.encode("hello"), { gzip: true });
    const stored = await store.get("k");
    expect(stored).not.toBeNull();
    expect(dec.decode(gunzipSync(stored ?? new Uint8Array()))).toBe("hello");
  });

  it("lists by prefix in sorted order and deletes", async () => {
    const store = new MemoryBlobStore();
    for (const k of ["b/2", "a/2", "a/1"]) await store.put(k, enc.encode("x"));
    const keys: string[] = [];
    for await (const k of store.list("a/")) keys.push(k);
    expect(keys).toEqual(["a/1", "a/2"]);
    await store.delete("a/1");
    await store.delete("missing");
    expect(await store.get("a/1")).toBeNull();
  });
});

describe("MemoryNotifier", () => {
  it("records alerts in order", async () => {
    const n = new MemoryNotifier();
    await n.send({ title: "t1", message: "m1", priority: "low" });
    await n.send({ title: "t2", message: "m2", priority: "high", tags: ["x"] });
    expect(n.sent.map((a) => a.title)).toEqual(["t1", "t2"]);
    expect(n.sent[1]?.tags).toEqual(["x"]);
  });
});
