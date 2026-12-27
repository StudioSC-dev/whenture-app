import { gunzipSync, gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { S3BlobStore } from "../src/s3-blob/index.ts";
import { startTestS3, type TestS3Server } from "./support/s3-server.ts";

const enc = new TextEncoder();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let server: TestS3Server;
let store: S3BlobStore;

async function collect(iter: AsyncIterable<string>): Promise<string[]> {
  const out: string[] = [];
  for await (const k of iter) out.push(k);
  return out;
}

beforeAll(async () => {
  server = await startTestS3();
  store = new S3BlobStore(server.config, { pageSize: 2 });
}, 180_000);

afterAll(async () => {
  store?.destroy();
  await server?.stop();
});

describe("s3 adapter round trip", () => {
  it("reports signed URL support", () => {
    expect(store.capabilities.signedUrls).toBe(true);
  });

  it("put then get returns identical bytes and keeps the content type", async () => {
    const body = new Uint8Array([0, 1, 2, 255, 254, 128]);
    await store.put("raw/a.bin", body, { contentType: "application/x-whenture-test" });
    expect(await store.get("raw/a.bin")).toEqual(body);

    // The content type is read back through a signed link, as a client would see it
    const res = await fetch(await store.signedGetUrl("raw/a.bin", 60));
    expect(res.headers.get("content-type")).toBe("application/x-whenture-test");
  });

  it("returns gzipped bytes as stored when gzip is true", async () => {
    await store.put("z/page.html", gzipSync(enc.encode("<html>hi</html>")), { gzip: true });
    const stored = await store.get("z/page.html");
    expect(new TextDecoder().decode(gunzipSync(stored ?? new Uint8Array()))).toBe(
      "<html>hi</html>",
    );
  });

  it("get of a missing key returns null", async () => {
    expect(await store.get("nope/missing")).toBeNull();
  });

  it("list pages through every key under the prefix, and only those", async () => {
    const keys = ["list/a/1", "list/a/2", "list/a/3", "list/a/4", "list/a/5"];
    for (const k of [...keys, "list/b/1", "other/1"]) await store.put(k, enc.encode("x"));
    // Five matches at two per page needs three list requests
    expect(await collect(store.list("list/a/"))).toEqual(keys);
    expect(await collect(store.list("zzz/"))).toEqual([]);
  });

  it("delete removes the object, and a repeat delete is a no-op", async () => {
    await store.put("d/1", enc.encode("x"));
    await store.delete("d/1");
    await store.delete("d/1");
    expect(await store.get("d/1")).toBeNull();
    expect(await collect(store.list("d/"))).toEqual([]);
  });

  it("refuses an anonymous GET, so objects are private", async () => {
    await store.put("private/secret.txt", enc.encode("secret"));
    const url = `${server.config.endpoint}/${server.config.bucket}/private/secret.txt`;
    const res = await fetch(url);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(await res.text()).not.toContain("secret");
  });

  it("a signed URL fetches the object before it expires and is refused after", {
    timeout: 30_000,
  }, async () => {
    await store.put("signed/doc.txt", enc.encode("signed body"));
    const url = await store.signedGetUrl("signed/doc.txt", 2);
    const before = await fetch(url);
    expect(before.status).toBe(200);
    expect(await before.text()).toBe("signed body");
    await sleep(3500);
    const after = await fetch(url);
    expect(after.status).toBeGreaterThanOrEqual(400);
    expect(await after.text()).not.toContain("signed body");
  });

  it("a mistyped bucket is an error, not a missing key", async () => {
    const wrong = new S3BlobStore({ ...server.config, bucket: "no-such-bucket-xyz" });
    try {
      await expect(wrong.get("any/key")).rejects.toThrow("S3 get failed");
      await expect(wrong.delete("any/key")).rejects.toThrow("S3 delete failed");
    } finally {
      wrong.destroy();
    }
  });

  it("rejects a bad ttl and an invalid key", async () => {
    await expect(store.signedGetUrl("k", 0)).rejects.toThrow(RangeError);
    await expect(store.signedGetUrl("k", 604801)).rejects.toThrow(RangeError);
    await expect(store.put("../x", enc.encode("x"))).rejects.toThrow("Invalid blob key");
  });
});
