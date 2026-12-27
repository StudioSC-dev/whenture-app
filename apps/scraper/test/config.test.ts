import { FsBlobStore } from "@whenture/adapters/fs-blob";
import { describe, expect, it } from "vitest";
import { createBlobStore, loadCaptureEnv, loadRunEnv } from "../src/config.ts";

class ExitCalled extends Error {}

function attempt<T>(
  load: (o: Parameters<typeof loadCaptureEnv>[0]) => T,
  env: Record<string, string>,
) {
  const logs: string[] = [];
  try {
    const value = load({
      env,
      log: (m) => logs.push(m),
      exit: () => {
        throw new ExitCalled();
      },
    });
    return { value, log: logs.join("\n") };
  } catch (error) {
    if (error instanceof ExitCalled) return { value: undefined, log: logs.join("\n") };
    throw error;
  }
}

const runEnv = {
  DATABASE_URL: "postgres://scraper_homelab:x@localhost:5432/whenture",
  BLOB_STORE: "fs",
  BLOB_FS_ROOT: "/data/raw",
  SCRAPER_ID: "homelab-1",
  SCRAPER_MIN_HOST_FREE_MB: "2048",
  SCRAPER_BROWSER_LIMIT_MB: "1200",
  SCRAPER_MAX_JOBS_PER_BROWSER: "20",
  SCRAPER_EXACT_WATCHES_FILE: "/config/exact-watches.json",
  TZ: "Asia/Manila",
};

describe("capture env", () => {
  it("needs only file storage", () => {
    expect(attempt(loadCaptureEnv, { BLOB_FS_ROOT: "/tmp/x" }).value).toEqual({
      BLOB_STORE: "fs",
      BLOB_FS_ROOT: "/tmp/x",
    });
  });

  it("requires BLOB_FS_ROOT for fs and rejects unknown stores", () => {
    expect(attempt(loadCaptureEnv, {}).log).toMatch(/BLOB_FS_ROOT: required when BLOB_STORE is fs/);
    expect(attempt(loadCaptureEnv, { BLOB_STORE: "gcs", BLOB_FS_ROOT: "/x" }).log).toMatch(
      /BLOB_STORE/,
    );
  });
});

describe("run env", () => {
  it("parses the full set with numbers coerced", () => {
    const { value } = attempt(loadRunEnv, runEnv);
    expect(value?.SCRAPER_MAX_JOBS_PER_BROWSER).toBe(20);
    expect(value?.SCRAPER_MIN_HOST_FREE_MB).toBe(2048);
    expect(value?.SCRAPER_ID).toBe("homelab-1");
  });

  it("requires the database and scraper limits", () => {
    const { value, log } = attempt(loadRunEnv, { BLOB_FS_ROOT: "/x" });
    expect(value).toBeUndefined();
    for (const name of [
      "DATABASE_URL",
      "SCRAPER_ID",
      "SCRAPER_MIN_HOST_FREE_MB",
      "SCRAPER_BROWSER_LIMIT_MB",
      "SCRAPER_MAX_JOBS_PER_BROWSER",
      "SCRAPER_EXACT_WATCHES_FILE",
    ]) {
      expect(log).toContain(`${name}: missing`);
    }
    expect(attempt(loadRunEnv, { ...runEnv, SCRAPER_BROWSER_LIMIT_MB: "-5" }).log).toMatch(
      /SCRAPER_BROWSER_LIMIT_MB/,
    );
  });

  it("defaults to google_flights at the real pacing", () => {
    const { value } = attempt(loadRunEnv, runEnv);
    expect(value?.SCRAPER_SOURCES).toEqual(["google_flights"]);
    expect(value?.SCRAPER_PACING_SCALE).toBe(1);
    expect(value?.SCRAPER_DAILY_JOB_CAP).toBe(6);
  });

  it("takes a whole positive daily page-load cap", () => {
    expect(attempt(loadRunEnv, { ...runEnv, SCRAPER_DAILY_JOB_CAP: "4" }).value).toMatchObject({
      SCRAPER_DAILY_JOB_CAP: 4,
    });
    for (const bad of ["0", "-1", "2.5", "six"]) {
      const { value, log } = attempt(loadRunEnv, { ...runEnv, SCRAPER_DAILY_JOB_CAP: bad });
      expect(value).toBeUndefined();
      expect(log).toMatch(/SCRAPER_DAILY_JOB_CAP/);
    }
  });

  it("selects the stub for a dry run and takes a pacing scale up to 1", () => {
    const { value } = attempt(loadRunEnv, {
      ...runEnv,
      SCRAPER_SOURCES: "stub, google_flights",
      SCRAPER_PACING_SCALE: "0.002",
    });
    expect(value?.SCRAPER_SOURCES).toEqual(["stub", "google_flights"]);
    expect(value?.SCRAPER_PACING_SCALE).toBe(0.002);
    expect(attempt(loadRunEnv, { ...runEnv, SCRAPER_SOURCES: "kayak" }).log).toMatch(
      /SCRAPER_SOURCES/,
    );
    expect(attempt(loadRunEnv, { ...runEnv, SCRAPER_PACING_SCALE: "2" }).log).toMatch(
      /SCRAPER_PACING_SCALE/,
    );
  });
});

describe("createBlobStore", () => {
  it("returns the fs adapter and refuses s3 for now", () => {
    expect(createBlobStore({ BLOB_STORE: "fs", BLOB_FS_ROOT: "/tmp/x" })).toBeInstanceOf(
      FsBlobStore,
    );
    expect(() => createBlobStore({ BLOB_STORE: "s3" })).toThrow(/not available yet/);
  });
});
