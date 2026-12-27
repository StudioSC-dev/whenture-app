import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FsBlobStore, InvalidBlobKeyError } from "../src/fs-blob/index.ts";

const enc = new TextEncoder();
let dir: string;
let store: FsBlobStore;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "whenture-fsblob-"));
  store = new FsBlobStore(dir);
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function allFiles(root: string, rel = ""): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(join(root, rel), { withFileTypes: true })) {
    const next = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...(await allFiles(root, next)));
    else out.push(next);
  }
  return out;
}

describe("FsBlobStore", () => {
  it("creates parent folders and leaves no temp files after a write", async () => {
    await store.put("a/b/c/file.json", enc.encode("{}"), { contentType: "application/json" });
    expect(await allFiles(dir)).toEqual(["a/b/c/file.json"]);
  });

  it("keeps the old value and leaves no temp file when a write fails", async () => {
    await store.put("k", enc.encode("old"));
    // "k" is a file, so "k/inner" cannot be created.
    await expect(store.put("k/inner", enc.encode("x"))).rejects.toThrow();
    expect(await allFiles(dir)).toEqual(["k"]);
    expect(new TextDecoder().decode((await store.get("k")) ?? new Uint8Array())).toBe("old");
  });

  it("does not list temp files", async () => {
    await store.put("a/1", enc.encode("x"));
    await writeFile(join(dir, "a", "2.abc.tmp"), "partial");
    const keys: string[] = [];
    for await (const k of store.list("a/")) keys.push(k);
    expect(keys).toEqual(["a/1"]);
  });

  it.each(["", "../escape", "a/../../escape", "/abs/path", "a\\b", "a//b", "a/", "./a", "a/./b"])(
    "rejects key %j",
    async (key) => {
      await expect(store.put(key, enc.encode("x"))).rejects.toBeInstanceOf(InvalidBlobKeyError);
      await expect(store.get(key)).rejects.toBeInstanceOf(InvalidBlobKeyError);
      await expect(store.delete(key)).rejects.toBeInstanceOf(InvalidBlobKeyError);
    },
  );

  it("rejects a list prefix that escapes the root", async () => {
    const iterate = async () => {
      for await (const _ of store.list("../")) {
        // drain
      }
    };
    await expect(iterate()).rejects.toBeInstanceOf(InvalidBlobKeyError);
  });

  it("lists nothing when the root does not exist yet", async () => {
    const empty = new FsBlobStore(join(dir, "not-created"));
    const keys: string[] = [];
    for await (const k of empty.list("")) keys.push(k);
    expect(keys).toEqual([]);
  });
});
