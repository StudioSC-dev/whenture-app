import { describe, expect, it } from "vitest";
import { loadEnv, z } from "./env.ts";

const schema = z.object({
  DATABASE_URL: z.string().min(1),
  SCRAPER_MAX_JOBS_PER_BROWSER: z.coerce.number().int().positive(),
  BLOB_STORE: z.enum(["fs", "s3"]).default("fs"),
});

class ExitCalled extends Error {
  readonly code: number;
  constructor(code: number) {
    super(`exit ${code}`);
    this.code = code;
  }
}

function run(env: Record<string, string | undefined>) {
  const logs: string[] = [];
  const exit = (code: number): never => {
    throw new ExitCalled(code);
  };
  try {
    const value = loadEnv(schema, { env, exit, log: (m) => logs.push(m) });
    return { value, logs, code: undefined };
  } catch (error) {
    if (error instanceof ExitCalled) return { value: undefined, logs, code: error.code };
    throw error;
  }
}

describe("loadEnv", () => {
  it("returns parsed values and applies defaults and coercion", () => {
    const r = run({ DATABASE_URL: "postgres://x", SCRAPER_MAX_JOBS_PER_BROWSER: "20" });
    expect(r.value).toEqual({
      DATABASE_URL: "postgres://x",
      SCRAPER_MAX_JOBS_PER_BROWSER: 20,
      BLOB_STORE: "fs",
    });
    expect(r.logs).toEqual([]);
  });

  it("names each missing variable and exits 1", () => {
    const r = run({});
    expect(r.code).toBe(1);
    const out = r.logs.join("\n");
    expect(out).toContain("DATABASE_URL: missing");
    expect(out).toContain("SCRAPER_MAX_JOBS_PER_BROWSER: missing");
  });

  it("names a bad variable with the reason", () => {
    const r = run({
      DATABASE_URL: "postgres://x",
      SCRAPER_MAX_JOBS_PER_BROWSER: "-3",
      BLOB_STORE: "gcs",
    });
    expect(r.code).toBe(1);
    const out = r.logs.join("\n");
    expect(out).toContain("SCRAPER_MAX_JOBS_PER_BROWSER");
    expect(out).toContain("BLOB_STORE");
    expect(out).not.toContain("DATABASE_URL");
  });
});
