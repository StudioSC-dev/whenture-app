import { spawn } from "node:child_process";
import { S3BlobStore } from "@whenture/adapters/s3-blob";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  BIN_DIR,
  commandEnv,
  REPO_ROOT,
  seedBackup,
  startTestS3,
  type TestS3Server,
} from "./support/fixtures.ts";

let s3: TestS3Server;

beforeAll(async () => {
  s3 = await startTestS3();
});

afterAll(async () => {
  await s3?.stop();
});

function run(
  script: string,
  env: Record<string, string>,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [`${BIN_DIR}${script}`], { env, cwd: REPO_ROOT });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c: Buffer) => {
      stdout += c.toString();
    });
    child.stderr.on("data", (c: Buffer) => {
      stderr += c.toString();
    });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

describe("age-check command", () => {
  it("exits 0 for a fresh backup, and non-zero with a clear message otherwise", async () => {
    const bucket = await s3.newBucket();
    const store = new S3BlobStore(bucket);
    const env = commandEnv(bucket, {});

    const empty = await run("age-check.ts", env);
    expect(empty.code).toBe(1);
    expect(empty.stderr).toContain("no backups found");

    await seedBackup(store, new Date(Date.now() - 2 * 3600 * 1000));
    const fresh = await run("age-check.ts", env);
    expect(fresh.code, fresh.stderr).toBe(0);
    expect(fresh.stdout).toMatch(/backup age ok: .* is 2\.0 hours old \(limit 26\)/);

    const tight = await run("age-check.ts", { ...env, BACKUP_MAX_AGE_HOURS: "1" });
    expect(tight.code).toBe(1);
    expect(tight.stderr).toMatch(/over the limit of 1 hours/);

    const badAge = await run("age-check.ts", { ...env, BACKUP_MAX_AGE_HOURS: "abc" });
    expect(badAge.code).toBe(1);
    expect(badAge.stderr).toContain("BACKUP_MAX_AGE_HOURS");

    const noSecret = await run("age-check.ts", { ...env, BACKUP_S3_SECRET_ACCESS_KEY: "" });
    expect(noSecret.code).toBe(1);
    expect(noSecret.stderr).toContain("BACKUP_S3_SECRET_ACCESS_KEY");
    expect(noSecret.stderr).not.toContain(bucket.accessKeyId);
    store.destroy();
  });
});
