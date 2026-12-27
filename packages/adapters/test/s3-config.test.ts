import { describe, expect, it, vi } from "vitest";
import {
  parseS3BlobConfig,
  S3BlobConfigError,
  S3BlobError,
  S3BlobStore,
} from "../src/s3-blob/index.ts";

const SECRET = "s3cr3t-value-that-must-never-leak";
const KEY_ID = "AKIDEXAMPLE-must-not-leak";

const valid = {
  S3_ENDPOINT: "https://s3.example.test",
  S3_REGION: "auto",
  S3_BUCKET: "whenture-files",
  S3_ACCESS_KEY_ID: KEY_ID,
  S3_SECRET_ACCESS_KEY: SECRET,
  S3_FORCE_PATH_STYLE: "true",
};

function failure(env: Record<string, string | undefined>, prefix?: string): S3BlobConfigError {
  try {
    parseS3BlobConfig(env, prefix);
  } catch (error) {
    if (error instanceof S3BlobConfigError) return error;
    throw error;
  }
  throw new Error("expected parseS3BlobConfig to throw");
}

describe("s3 adapter config", () => {
  it("parses a complete environment", () => {
    expect(parseS3BlobConfig(valid)).toEqual({
      endpoint: "https://s3.example.test",
      region: "auto",
      bucket: "whenture-files",
      accessKeyId: KEY_ID,
      secretAccessKey: SECRET,
      forcePathStyle: true,
    });
  });

  it("defaults the path-style flag to false", () => {
    expect(parseS3BlobConfig({ ...valid, S3_FORCE_PATH_STYLE: undefined }).forcePathStyle).toBe(
      false,
    );
  });

  it.each(["S3_ENDPOINT", "S3_REGION", "S3_BUCKET", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY"])(
    "a missing %s fails and the message names it",
    (name) => {
      for (const value of [undefined, "", "   "]) {
        const error = failure({ ...valid, [name]: value });
        expect(error.message).toContain(name);
        expect(error.settings).toEqual([name]);
        expect(error.message).not.toContain(SECRET);
        expect(error.message).not.toContain(KEY_ID);
      }
    },
  );

  it.each([
    ["S3_ENDPOINT", "not a url"],
    ["S3_ENDPOINT", "ftp://host"],
    ["S3_BUCKET", "UPPER_case"],
    ["S3_BUCKET", "x"],
    ["S3_FORCE_PATH_STYLE", "yes"],
  ])("an invalid %s (%s) fails and the message names it", (name, value) => {
    const error = failure({ ...valid, [name]: value });
    expect(error.message).toContain(name);
    expect(error.message).not.toContain(value);
    expect(error.message).not.toContain(SECRET);
  });

  it("names every bad setting together and uses the given prefix", () => {
    const error = failure(
      { BACKUP_S3_REGION: "r", BACKUP_S3_SECRET_ACCESS_KEY: SECRET },
      "BACKUP_S3_",
    );
    expect(error.settings).toEqual([
      "BACKUP_S3_ENDPOINT",
      "BACKUP_S3_BUCKET",
      "BACKUP_S3_ACCESS_KEY_ID",
    ]);
    expect(error.message).not.toContain(SECRET);
  });

  it("leaks no secret into console output or a failed call's error", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => {}),
    );
    const out: string[] = [];
    const write = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      out.push(String(chunk));
      return true;
    });
    try {
      const store = new S3BlobStore(
        parseS3BlobConfig({ ...valid, S3_ENDPOINT: "http://127.0.0.1:1" }),
      );
      const error = await store.get("some/key").catch((e: unknown) => e);
      store.destroy();
      expect(error).toBeInstanceOf(S3BlobError);
      const text = [
        String((error as Error).message),
        String((error as Error).stack),
        ...spies.flatMap((s) => s.mock.calls.map((c) => c.join(" "))),
        ...out,
      ].join("\n");
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain(KEY_ID);
    } finally {
      for (const s of spies) s.mockRestore();
      write.mockRestore();
    }
  });
});
