import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEV_AUDIENCE, DEV_ISSUER, JWKS_FILE } from "../dev/issuer.ts";
import { apiEnvSchema, loadApiEnv } from "../src/env.ts";
import { API_ENV_NAMES, apiDir, SIGN_IN_ENV } from "./helpers.ts";

const required = {
  API_DATABASE_URL: "postgres://api_test:x@localhost:5432/whenture",
  OIDC_ISSUER: DEV_ISSUER,
  OIDC_AUDIENCE: DEV_AUDIENCE,
};

it("env-defaults", () => {
  const env = apiEnvSchema.parse(required);
  expect(env.API_DB_POOL_MAX).toBe(5);
  expect(env.API_PORT).toBe(8787);
  expect(env.API_HOST).toBe("127.0.0.1");
  expect(env.LOG_LEVEL).toBe("info");
});

describe("env schema", () => {
  it("coerces numbers and rejects a non-postgres URL", () => {
    expect(apiEnvSchema.parse({ ...required, API_PORT: "9000" }).API_PORT).toBe(9000);
    expect(
      apiEnvSchema.safeParse({ ...required, API_DATABASE_URL: "mysql://x@localhost/db" }).success,
    ).toBe(false);
  });

  it("names a missing API_DATABASE_URL in one line", () => {
    const logs: string[] = [];
    expect(() =>
      loadApiEnv({
        env: { OIDC_ISSUER: DEV_ISSUER, OIDC_AUDIENCE: DEV_AUDIENCE },
        log: (line) => logs.push(line),
        exit: () => {
          throw new Error("exit");
        },
      }),
    ).toThrow("exit");
    const named = logs
      .join("\n")
      .split("\n")
      .filter((line) => line.includes("API_DATABASE_URL"));
    expect(named).toEqual(["  API_DATABASE_URL: missing"]);
  });
});

describe("sign-in settings are checked at startup", () => {
  const SECRET = SIGN_IN_ENV.OIDC_CLIENT_SECRET;

  /** Loads `env` and returns what is printed before the process would exit, or null if it loads. */
  function refusal(env: Record<string, string | undefined>): string | null {
    const logs: string[] = [];
    try {
      loadApiEnv({
        env: { ...required, ...env },
        log: (line) => logs.push(line),
        exit: () => {
          throw new Error("exit");
        },
      });
      return null;
    } catch {
      return logs.join("\n");
    }
  }
  const cloud = { WHENTURE_PROFILE: "cloud", ...SIGN_IN_ENV };
  const linesFor = (text: string | null, name: string) =>
    (text ?? "").split("\n").filter((line) => line.startsWith(`  ${name}: `));

  it.each(Object.keys(SIGN_IN_ENV))("cloud: a missing or empty %s is one line", (name) => {
    for (const value of [undefined, ""]) {
      const text = refusal({ ...cloud, [name]: value });
      expect(linesFor(text, name)).toHaveLength(1);
      for (const other of Object.keys(SIGN_IN_ENV)) {
        if (other !== name) expect(linesFor(text, other)).toEqual([]);
      }
      expect(text).not.toContain(SECRET);
    }
  });

  it("cloud: with none set there is one line for each", () => {
    const text = refusal({ WHENTURE_PROFILE: "cloud" });
    for (const name of Object.keys(SIGN_IN_ENV)) expect(linesFor(text, name)).toHaveLength(1);
  });

  it.each([
    ["a path", "https://app.example.test/trips"],
    ["a trailing slash", "https://app.example.test/"],
    ["a default port", "https://app.example.test:443"],
    ["a capital letter", "https://App.example.test"],
    ["a capital scheme", "HTTPS://app.example.test"],
    ["plain http off loopback", "http://app.example.test"],
    ["no scheme", "app.example.test"],
    ["another scheme", "ftp://localhost"],
    ["a user", "https://me@app.example.test"],
    ["space around it", " https://app.example.test"],
  ])("cloud: an APP_ORIGIN with %s is refused in one line", (_name, value) => {
    const text = refusal({ ...cloud, APP_ORIGIN: value });
    expect(linesFor(text, "APP_ORIGIN")).toHaveLength(1);
    expect(text).not.toContain(SECRET);
  });

  it.each([
    "https://app.example.test",
    "https://app.example.test:8443",
    "http://127.0.0.1:8787",
    "http://localhost:8787",
    "http://[::1]:8787",
  ])("cloud: APP_ORIGIN %s is accepted as it is", (value) => {
    expect(refusal({ ...cloud, APP_ORIGIN: value })).toBeNull();
    expect(apiEnvSchema.parse({ ...required, ...cloud, APP_ORIGIN: value }).APP_ORIGIN).toBe(value);
  });

  it("home requires none of them, set empty or not at all", () => {
    expect(refusal({})).toBeNull();
    expect(refusal({ APP_ORIGIN: "", OIDC_CLIENT_ID: "", OIDC_CLIENT_SECRET: "" })).toBeNull();
  });
});

describe("settings: where files are kept", () => {
  const refusal = (env: Record<string, string>): string | null => {
    const logs: string[] = [];
    try {
      loadApiEnv({
        env: { ...required, ...env },
        log: (line) => logs.push(line),
        exit: () => {
          throw new Error("exit");
        },
      });
      return null;
    } catch {
      return logs.join("\n");
    }
  };

  it("unset or blank is off, whatever the stores' own settings hold", () => {
    for (const env of [{}, { FILES_STORE: "" }, { FILES_STORE: " ", FILES_FS_ROOT: "" }]) {
      expect(apiEnvSchema.parse({ ...required, ...env }).FILES_STORE).toBeUndefined();
    }
    expect(refusal({ FILES_S3_ENDPOINT: "not a url", FILES_S3_BUCKET: "NO" })).toBeNull();
  });

  it("fs needs its root; s3 does not", () => {
    expect(refusal({ FILES_STORE: "fs", FILES_FS_ROOT: "/data/files" })).toBeNull();
    expect(refusal({ FILES_STORE: "s3" })).toBeNull();
    for (const root of [{}, { FILES_FS_ROOT: "  " }]) {
      const lines = refusal({ FILES_STORE: "fs", ...root })?.split("\n") ?? [];
      expect(lines.slice(1)).toEqual(["  FILES_FS_ROOT: missing (FILES_STORE=fs needs it)"]);
    }
  });

  it.each([
    ["the same", "/opt/secret-app", "/opt/secret-app"],
    ["the same, written another way", "/opt/secret-app", "/opt/x/../secret-app/"],
    ["the same, relative", "secret-app", join(process.cwd(), "secret-app")],
    ["inside", "/opt/secret-app", "/opt/secret-app/assets/files"],
    ["around", "/opt/secret-app/dist", "/opt/secret-app"],
    ["the whole disk", "/opt/secret-app", "/"],
  ])("an fs root against the web root (%s) is refused in one line", (_name, web, root) => {
    const text = refusal({ FILES_STORE: "fs", FILES_FS_ROOT: root, WEB_ROOT: web });
    expect(text?.split("\n").slice(1)).toEqual([
      "  FILES_FS_ROOT: must not be, hold or be inside WEB_ROOT, which anyone can read",
    ]);
    expect(text).not.toContain("secret-app");
  });

  it("an fs root beside the web root is fine, and so is any root that is not used", () => {
    const web = "/opt/app";
    for (const root of ["/opt/files", "/opt/app-files", "/opt/..app", "/data"]) {
      expect(refusal({ FILES_STORE: "fs", FILES_FS_ROOT: root, WEB_ROOT: web })).toBeNull();
    }
    for (const store of [{}, { FILES_STORE: "s3" }]) {
      expect(refusal({ ...store, FILES_FS_ROOT: web, WEB_ROOT: web })).toBeNull();
    }
  });

  it("any other store is refused in one line that does not repeat it", () => {
    for (const name of ["S3", "gcs", "secret-store"]) {
      const text = refusal({ FILES_STORE: name });
      expect(text?.split("\n").slice(1)).toEqual(['  FILES_STORE: must be "fs" or "s3"']);
      expect(text).not.toContain(name);
    }
  });
});

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Values the dev issuer uses: its issuer, audience, and the JWKS file dev:keys writes. */
const DEV_ISSUER_VALUES = new Set([DEV_ISSUER, DEV_AUDIENCE, `.dev/${JWKS_FILE}`]);

function schemaDefault(name: string): string | undefined {
  const field = apiEnvSchema.shape[name as keyof typeof apiEnvSchema.shape];
  const parsed = field.safeParse(undefined);
  return parsed.success && parsed.data !== undefined ? String(parsed.data) : undefined;
}

function isLocalhostUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return LOCAL_HOSTS.has(url.hostname) && (url.password === "" || url.password === "CHANGE_ME");
  } catch {
    return false;
  }
}

it("env-example-complete", () => {
  const text = readFileSync(join(apiDir, ".env.example"), "utf8");
  const entries = new Map<string, string>();
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    expect(eq, `not KEY=VALUE: ${trimmed}`).toBeGreaterThan(0);
    entries.set(trimmed.slice(0, eq), trimmed.slice(eq + 1));
  }

  for (const name of [...Object.keys(apiEnvSchema.shape), ...API_ENV_NAMES]) {
    expect(entries.has(name), `${name} missing from .env.example`).toBe(true);
  }
  for (const [name, value] of entries) {
    const allowed =
      value === "" ||
      value === "CHANGE_ME" ||
      value === schemaDefault(name) ||
      isLocalhostUrl(value) ||
      DEV_ISSUER_VALUES.has(value);
    expect(allowed, `${name}=${value} is not empty, a default, localhost or CHANGE_ME`).toBe(true);
  }
});
