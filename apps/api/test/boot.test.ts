import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { copyFile, cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { describe, expect, inject, it } from "vitest";
import { DEV_AUDIENCE, DEV_ISSUER, signDevToken, writeDevKeys } from "../dev/issuer.ts";
import { createShutdown } from "../src/shutdown.ts";
import { apiDir, envWithout, repoRoot, run, runApi, SIGN_IN_ENV, startApi } from "./helpers.ts";

const API_ENV_NAMES = [
  "API_DATABASE_URL",
  "API_DB_POOL_MAX",
  "API_PORT",
  "API_HOST",
  "LOG_LEVEL",
  "OIDC_ISSUER",
  "OIDC_AUDIENCE",
  "OIDC_JWKS_URL",
  "OIDC_JWKS_FILE",
];

it("boot-fails-without-database-url", () => {
  const result = run("node", ["src/main.ts"], {
    cwd: apiDir,
    env: {
      ...envWithout(...API_ENV_NAMES),
      OIDC_ISSUER: DEV_ISSUER,
      OIDC_AUDIENCE: DEV_AUDIENCE,
      OIDC_JWKS_FILE: "/nonexistent/jwks.json",
    },
    timeout: 20_000,
  });
  expect(result.status).not.toBe(0);
  expect(result.status).not.toBeNull();
  const named = result.stderr.split("\n").filter((line) => line.includes("API_DATABASE_URL"));
  expect(named).toHaveLength(1);
});

it("sign-in settings are checked at startup: cloud stops without one, home needs none", async () => {
  const { apiUrl } = inject("db");
  for (const name of Object.keys(SIGN_IN_ENV)) {
    const env = { WHENTURE_PROFILE: "cloud", ...SIGN_IN_ENV, [name]: "" };
    const stopped = await startApi(apiUrl, env);
    expect(stopped.listening, name).toBe(false);
    expect(stopped.code, name).toBe(1);
    const lines = stopped.stderr.split("\n").filter((line) => line.startsWith("  "));
    expect(lines, name).toEqual([expect.stringMatching(`^  ${name}: `)]);
    expect(stopped.stderr).not.toContain(SIGN_IN_ENV.OIDC_CLIENT_SECRET);
  }
  // The first issuer is where travelers sign in, so it must be an address a secret may go to.
  const plain = await startApi(apiUrl, {
    WHENTURE_PROFILE: "cloud",
    ...SIGN_IN_ENV,
    OIDC_ISSUER: "http://issuer.example.test",
  });
  expect(plain.code).toBe(1);
  expect(plain.stderr).toMatch(/^Invalid environment: .*issuer.*https/);
  expect(plain.stderr).not.toContain(SIGN_IN_ENV.OIDC_CLIENT_SECRET);
  expect((await startApi(apiUrl, { WHENTURE_PROFILE: "cloud", ...SIGN_IN_ENV })).listening).toBe(
    true,
  );
  expect((await startApi(apiUrl, {})).listening).toBe(true);
}, 60_000);

it("single-file-build", () => {
  const result = run("pnpm", ["--filter", "@whenture/api", "build"], { cwd: repoRoot });
  expect(result.status, result.stderr).toBe(0);
  const dist = join(apiDir, "dist");
  expect(existsSync(join(dist, "main.js"))).toBe(true);
  const jsFiles = readdirSync(dist, { recursive: true, encoding: "utf8" })
    .filter((name) => /\.(c|m)?js$/.test(name))
    .sort();
  // The API, the one-shot deploy step, and the S3 file store that the API loads only for
  // FILES_STORE=s3: each a single self-contained file (no shared chunk).
  expect(jsFiles).toEqual(["main.js", "migrate.js", "s3-blob.js"]);
}, 120_000);

describe("settings: files are off unless a store is set", () => {
  const { ownerUrl, apiUrl } = inject("db");
  const broken = { FILES_S3_ENDPOINT: "not a url", FILES_S3_FORCE_PATH_STYLE: "maybe" };

  it("main.js and migrate.js each start with no other build file there", async () => {
    const dist = join(apiDir, "dist");
    if (!existsSync(join(dist, "s3-blob.js"))) {
      expect(run("pnpm", ["--filter", "@whenture/api", "build"], { cwd: repoRoot }).status).toBe(0);
    }
    // Inside dist/, so the npm packages resolve as they do for the build itself.
    const alone = await mkdtemp(join(dist, "alone-"));
    try {
      await copyFile(join(dist, "main.js"), join(alone, "main.js"));
      const api = await runApi(apiUrl, broken, join(alone, "main.js"));
      expect((await fetch(`${api.base}/healthz`)).status).toBe(200);
      expect(api.listening.files).toBe("off");
      await api.stop();

      await rm(join(alone, "main.js"));
      await copyFile(join(dist, "migrate.js"), join(alone, "migrate.js"));
      await cp(join(dist, "db"), join(alone, "db"), { recursive: true });
      const migrated = run("node", [join(alone, "migrate.js")], {
        cwd: apiDir,
        env: { ...process.env, OWNER_DATABASE_URL: ownerUrl },
      });
      expect(migrated.status, migrated.stderr).toBe(0);
    } finally {
      await rm(alone, { recursive: true, force: true });
    }
  }, 180_000);

  it.each([
    ["home", {}],
    ["cloud", { WHENTURE_PROFILE: "cloud", ...SIGN_IN_ENV }],
  ])("under %s it starts and logs off, with broken S3 settings there", async (profile, env) => {
    const api = await runApi(apiUrl, { ...env, ...broken });
    expect(api.listening).toMatchObject({ profile, files: "off" });
    await api.stop();
  });

  const S3 = {
    FILES_STORE: "s3",
    FILES_S3_ENDPOINT: "http://127.0.0.1:9",
    FILES_S3_REGION: "home-1",
    FILES_S3_BUCKET: "private-files",
    FILES_S3_ACCESS_KEY_ID: "KEY-ID-VALUE",
    FILES_S3_SECRET_ACCESS_KEY: "SECRET-KEY-VALUE",
  };

  it("s3 starts without a call to the store and logs s3", async () => {
    const api = await runApi(apiUrl, S3);
    expect(api.listening.files).toBe("s3");
    await api.stop();
  });

  it.each([
    ["FILES_S3_ENDPOINT", ""],
    ["FILES_S3_REGION", ""],
    ["FILES_S3_BUCKET", ""],
    ["FILES_S3_ACCESS_KEY_ID", ""],
    ["FILES_S3_SECRET_ACCESS_KEY", ""],
    ["FILES_S3_ENDPOINT", "files.example.test"],
    ["FILES_S3_FORCE_PATH_STYLE", "PERHAPS"],
    ["FILES_STORE", "tape"],
  ])("a bad %s (%j) stops the API with one line and no value", async (name, value) => {
    const stopped = await startApi(apiUrl, { ...S3, [name]: value });
    expect([stopped.listening, stopped.code]).toEqual([false, 1]);
    const named = stopped.stderr.split("\n").filter((line) => line.includes("FILES_"));
    expect(named).toHaveLength(1);
    expect(named[0]).toContain(name);
    const { FILES_STORE: _store, ...values } = S3;
    for (const secret of [...Object.values(values), value].filter((v) => v !== "")) {
      expect(stopped.stderr).not.toContain(secret);
    }
  });
});

it("sigterm-closes", async () => {
  const main = join(apiDir, "dist", "main.js");
  if (!existsSync(main)) {
    expect(run("pnpm", ["--filter", "@whenture/api", "build"], { cwd: repoRoot }).status).toBe(0);
  }
  const dir = await mkdtemp(join(tmpdir(), "whenture-sigterm-"));
  try {
    const keys = await writeDevKeys(dir);
    const child = spawn("node", [main], {
      cwd: apiDir,
      env: {
        ...envWithout(...API_ENV_NAMES),
        API_DATABASE_URL: inject("db").apiUrl,
        API_PORT: "0",
        API_HOST: "127.0.0.1",
        OIDC_ISSUER: DEV_ISSUER,
        OIDC_AUDIENCE: DEV_AUDIENCE,
        OIDC_JWKS_FILE: keys.jwksPath,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
    const stderr: string[] = [];
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk.toString()));

    const port = await new Promise<number>((resolve, reject) => {
      const lines = createInterface({ input: child.stdout });
      const timer = setTimeout(
        () => reject(new Error(`no listening line: ${stderr.join("")}`)),
        10_000,
      );
      lines.on("line", (line) => {
        let entry: { msg?: string; port?: number };
        try {
          entry = JSON.parse(line) as { msg?: string; port?: number };
        } catch {
          return;
        }
        if (entry.msg === "listening" && typeof entry.port === "number") {
          clearTimeout(timer);
          resolve(entry.port);
        }
      });
      child.once("exit", () => reject(new Error(`exited before listening: ${stderr.join("")}`)));
    });

    const base = `http://127.0.0.1:${port}`;
    const health = await fetch(`${base}/healthz`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true });
    // A signed request opens a pooled database connection, so SIGTERM has a pool to close.
    const token = await signDevToken({ dir, subject: "sub-not-a-user" });
    const signedIn = await fetch(`${base}/v1/anything`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(signedIn.status).toBe(403);

    const started = Date.now();
    child.kill("SIGTERM");
    const code = await Promise.race([
      exited,
      new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 5_000)),
    ]);
    if (code === "timeout") child.kill("SIGKILL");
    expect(code).toBe(0);
    expect(Date.now() - started).toBeLessThan(5_000);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);

function deferred() {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

it("sigterm-closes-resources", async () => {
  const server = deferred();
  const pool = deferred();
  const calls: string[] = [];
  const shutdown = createShutdown({
    closeServer: () => {
      calls.push("server");
      return server.promise;
    },
    closePool: () => {
      calls.push("pool");
      return pool.promise;
    },
  });

  let done = false;
  const finished = shutdown().then(() => {
    done = true;
  });
  await Promise.resolve();
  expect(calls).toEqual(["server"]);
  expect(done).toBe(false);

  server.resolve();
  await new Promise((r) => setImmediate(r));
  expect(calls).toEqual(["server", "pool"]);
  expect(done).toBe(false);

  pool.resolve();
  await finished;
  expect(done).toBe(true);
  expect(shutdown()).toBe(shutdown());
  expect(calls).toEqual(["server", "pool"]);
});
