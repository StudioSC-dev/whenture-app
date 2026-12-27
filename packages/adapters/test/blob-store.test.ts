import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryBlobStore } from "@whenture/ports/fakes";
import { afterAll } from "vitest";
import { FsBlobStore } from "../src/fs-blob/index.ts";
import { blobStoreContract } from "./blob-store.contract.ts";

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
});

blobStoreContract("memory-blob", () => new MemoryBlobStore());
blobStoreContract("fs-blob", async () => {
  const dir = await mkdtemp(join(tmpdir(), "whenture-fsblob-"));
  dirs.push(dir);
  return new FsBlobStore(dir);
});
