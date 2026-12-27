import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { S3BlobStore } from "@whenture/adapters/s3-blob";
import { startTestS3, type TestS3Server } from "@whenture/adapters/testing";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { DEV_AUDIENCE, DEV_ISSUER, signDevToken, writeDevKeys } from "../dev/issuer.ts";
import { formOf, PNG } from "./files/harness.ts";
import { apiDir, insertUser, ownerSql, repoRoot, SIGN_IN_ENV } from "./helpers.ts";
import { bookingAdd, newId, newKey } from "./trips/harness.ts";

/*
 * AC4: the cloud image (apps/api/Dockerfile), built and started under the cloud profile against
 * the throwaway Postgres 18 of this suite, serves the web app and /v1 from one origin. The image,
 * its container and the key folder are removed afterwards.
 */

const suffix = randomBytes(4).toString("hex");
const image = `whenture-api-image-test:${suffix}`;
const containerName = `whenture-api-image-test-${suffix}`;
const SUBJECT = `sub-image-${suffix}`;

/** Runs a command to completion without blocking the event loop. */
function sh(
  command: string,
  args: string[],
  timeout = 60_000,
  env: Record<string, string> = {},
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: repoRoot,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), timeout);
    child.once("error", reject);
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

const dockerExec = (...args: string[]) => sh("docker", ["exec", containerName, ...args]);

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() =>
        address && typeof address === "object"
          ? resolve(address.port)
          : reject(new Error("no port")),
      );
    });
  });
}

const owner = ownerSql(inject("db").ownerUrl);
let keyDir = "";
let jwksDir = "";
let base = "";
let token = "";
let userId = "";
let s3: TestS3Server | undefined;
let built = false;
let started = false;

beforeAll(async () => {
  // 15 minutes, inside the CI ts job's 20: a stuck build fails here and prints its output.
  const result = await sh(
    "docker",
    ["build", "-f", "apps/api/Dockerfile", "-t", image, "."],
    900_000,
  );
  expect(result.code, result.stderr.slice(-4000)).toBe(0);
  built = true;

  keyDir = await mkdtemp(join(tmpdir(), "whenture-image-keys-"));
  const keys = await writeDevKeys(keyDir);
  // Only the public JWKS goes into the container, readable by its unprivileged user.
  jwksDir = await mkdtemp(join(tmpdir(), "whenture-image-jwks-"));
  await mkdir(jwksDir, { recursive: true });
  await copyFile(keys.jwksPath, join(jwksDir, "jwks.json"));
  await chmod(jwksDir, 0o755);
  await chmod(join(jwksDir, "jwks.json"), 0o644);
  userId = await insertUser(owner, { issuer: DEV_ISSUER, subject: SUBJECT });
  token = await signDevToken({ dir: keyDir, subject: SUBJECT });

  s3 = await startTestS3();
  const files = {
    FILES_STORE: "s3",
    FILES_S3_ENDPOINT: s3.config.endpoint,
    FILES_S3_REGION: s3.config.region,
    FILES_S3_BUCKET: s3.config.bucket,
    FILES_S3_ACCESS_KEY_ID: s3.config.accessKeyId,
    FILES_S3_SECRET_ACCESS_KEY: s3.config.secretAccessKey,
    FILES_S3_FORCE_PATH_STYLE: String(s3.config.forcePathStyle),
  };

  // Host networking: the container reaches this suite's Postgres and S3 server on loopback.
  const port = await freePort();
  const run = await sh(
    "docker",
    [
      "run",
      "--detach",
      "--name",
      containerName,
      "--network",
      "host",
      "--volume",
      `${jwksDir}:/keys:ro`,
      "--env",
      `API_DATABASE_URL=${inject("db").apiUrl}`,
      "--env",
      `API_PORT=${port}`,
      "--env",
      `OIDC_ISSUER=${DEV_ISSUER}`,
      "--env",
      `OIDC_AUDIENCE=${DEV_AUDIENCE}`,
      "--env",
      "OIDC_JWKS_FILE=/keys/jwks.json",
      ...Object.entries(SIGN_IN_ENV).flatMap(([name, value]) => ["--env", `${name}=${value}`]),
      // Named here and set in the environment of `docker`, so the key is in no argument list.
      ...Object.keys(files).flatMap((name) => ["--env", name]),
      image,
    ],
    60_000,
    files,
  );
  expect(run.code, run.stderr).toBe(0);
  started = true;
  base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(`${base}/healthz`)).ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  const logs = await sh("docker", ["logs", containerName]);
  throw new Error(`the image did not become healthy:\n${logs.stdout}\n${logs.stderr}`);
}, 960_000);

afterAll(async () => {
  if (started) await sh("docker", ["rm", "--force", containerName]);
  if (built) await sh("docker", ["image", "rm", "--force", image]);
  if (userId) {
    // The trip first: its booking holds the user who made it.
    await owner`DELETE FROM app.trip WHERE id IN
                  (SELECT trip_id FROM app.trip_member WHERE user_id = ${userId})`;
    await owner`DELETE FROM app.app_user WHERE id = ${userId}`;
  }
  await owner.end();
  await s3?.stop();
  for (const dir of [keyDir, jwksDir]) if (dir) await rm(dir, { recursive: true, force: true });
}, 120_000);

const bearer = () => ({ Authorization: `Bearer ${token}` });

describe("one image, one origin", () => {
  it("GET /healthz returns 200", async () => {
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
  });

  it("GET / returns the PWA index.html with Cache-Control: no-cache", async () => {
    const res = await fetch(`${base}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toMatch(/^text\/html/);
    expect(res.headers.get("Cache-Control")).toBe("no-cache");
    const body = await res.text();
    expect(body).toContain('<div id="root"></div>');
    const inImage = await dockerExec("cat", "/app/web/index.html");
    expect(body).toBe(inImage.stdout);
  });

  it("a hashed asset has a max-age of at least 31,536,000 seconds", async () => {
    const index = await (await fetch(`${base}/`)).text();
    const asset = index.match(/\/assets\/[\w.-]+-[\w-]{8,}\.js/)?.[0];
    expect(asset).toBeDefined();
    const res = await fetch(`${base}${asset}`);
    expect(res.status).toBe(200);
    const maxAge = Number(res.headers.get("Cache-Control")?.match(/max-age=(\d+)/)?.[1]);
    expect(maxAge).toBeGreaterThanOrEqual(31_536_000);
  });

  it("GET /some/client/route returns index.html, and an authenticated GET /v1/nope the API 404 problem", async () => {
    const index = await (await fetch(`${base}/`)).text();
    const route = await fetch(`${base}/some/client/route`);
    expect(route.status).toBe(200);
    expect(route.headers.get("Cache-Control")).toBe("no-cache");
    expect(await route.text()).toBe(index);

    const nope = await fetch(`${base}/v1/nope`, { headers: bearer() });
    expect(nope.status).toBe(404);
    expect(nope.headers.get("Content-Type")).toBe("application/problem+json");
    expect(await nope.json()).toMatchObject({ status: 404 });
  });

  it("a known authenticated /v1 endpoint answers on the same origin as the PWA", async () => {
    const page = await fetch(`${base}/`);
    expect(page.status).toBe(200);
    const me = await fetch(`${base}/v1/me`, { headers: bearer() });
    expect(new URL(me.url).origin).toBe(new URL(page.url).origin);
    expect(me.status).toBe(200);
    expect(await me.json()).toEqual({ userId });
    expect((await fetch(`${base}/v1/me`)).status).toBe(401);
  });

  it("the final image runs Node 24", async () => {
    const version = await dockerExec("node", "--version");
    expect(version.code).toBe(0);
    expect(version.stdout.trim()).toMatch(/^v24\./);
  });

  it("dev dependencies are absent from the final image", async () => {
    const manifest = JSON.parse(await readFile(join(apiDir, "package.json"), "utf8")) as {
      dependencies: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    const top = await dockerExec("ls", "-A", "/app/node_modules", "/app/node_modules/@types");
    const store = await dockerExec("ls", "-A", "/app/node_modules/.pnpm");
    expect(store.code).toBe(0);
    const names = `${top.stdout}\n${store.stdout}`;
    for (const name of Object.keys(manifest.devDependencies)) {
      const top = name.startsWith("@") ? (name.split("/")[1] ?? name) : name;
      const stored = name.replace("/", "+");
      expect(names.split(/\s+/), name).not.toContain(top);
      expect(store.stdout, name).not.toMatch(
        new RegExp(`(^|\\n)${stored.replace(/[.+]/g, "\\$&")}@`),
      );
    }
    // The production dependencies are there, and no build or test tool is.
    for (const name of Object.keys(manifest.dependencies)) {
      expect((await dockerExec("test", "-e", `/app/node_modules/${name}`)).code, name).toBe(0);
    }
    for (const tool of [
      "vite",
      "vitest",
      "typescript",
      "tsdown",
      "@playwright+test",
      "@biomejs+biome",
    ]) {
      expect(store.stdout, tool).not.toMatch(
        new RegExp(`(^|\\n)${tool.replace(/[.+]/g, "\\$&")}@`),
      );
    }
  });

  it("the running API process has a nonzero effective user ID", async () => {
    const status = await dockerExec("cat", "/proc/1/status");
    expect(status.code).toBe(0);
    const cmdline = await dockerExec("cat", "/proc/1/cmdline");
    expect(cmdline.stdout.split("\0").slice(0, 2)).toEqual(["node", "dist/main.js"]);
    const uid = status.stdout.match(/^Uid:\s+(\d+)\s+(\d+)/m);
    expect(uid).not.toBeNull();
    expect(Number(uid?.[2])).toBeGreaterThan(0);
  });
});

describe("the image works with S3", () => {
  it("uploads, downloads and removes a file in a private bucket", async () => {
    if (s3 === undefined) throw new Error("no S3 server");
    const { config } = s3;
    const post = (path: string, body: FormData | string) =>
      fetch(`${base}/v1/trips${path}`, {
        method: "POST",
        headers: {
          ...bearer(),
          "Idempotency-Key": newKey(),
          ...(typeof body === "string" ? { "Content-Type": "application/json" } : {}),
        },
        body,
      });
    const tripId = newId();
    const booking = bookingAdd("flight");
    expect((await post("", JSON.stringify({ id: tripId, title: "Trip" }))).status).toBe(201);
    const change = async (changes: unknown[]) =>
      expect((await post(`/${tripId}/changes`, JSON.stringify({ changes }))).status).toBe(200);
    await change([booking]);

    const id = newId();
    const sent = await post(
      `/${tripId}/bookings/${booking.id}/files`,
      formOf({ id, bytes: PNG, name: "screen.png" }),
    );
    expect(sent.status, await sent.clone().text()).toBe(201);
    const back = await fetch(`${base}/v1/trips/${tripId}/files/${id}`, { headers: bearer() });
    expect(back.status).toBe(200);
    expect(back.headers.get("Content-Type")).toBe("image/png");
    expect(new Uint8Array(await back.arrayBuffer())).toEqual(PNG);

    const store = new S3BlobStore(config);
    try {
      const [row] = await owner<{ key: string }[]>`
        SELECT r2_key AS key FROM app.document WHERE id = ${id}`;
      const key = row?.key ?? "";
      expect(await store.get(key)).toEqual(PNG);
      const anonymous = await fetch(`${config.endpoint}/${config.bucket}/${key}`);
      expect(anonymous.status).toBe(403);
      await anonymous.body?.cancel();

      await change([{ type: "file.remove", fileId: id }]);
      await expect.poll(async () => await store.get(key), { timeout: 10_000 }).toBeNull();
    } finally {
      store.destroy();
    }

    const logs = await sh("docker", ["logs", containerName]);
    expect(logs.stdout).toContain('"files":"s3"');
    for (const secret of [config.secretAccessKey, "booking-files", "screen.png"]) {
      expect(logs.stdout + logs.stderr, secret).not.toContain(secret);
    }
  });

  it("the image has no S3 package in its node_modules", async () => {
    const store = await dockerExec("ls", "-A", "/app/node_modules/.pnpm");
    expect(store.code).toBe(0);
    expect(store.stdout).not.toMatch(/(^|\n)(@aws|@smithy|aws-sdk)/);
    const top = await dockerExec("ls", "-A", "/app/node_modules");
    expect(top.stdout).not.toMatch(/(^|\n)(@aws|@smithy|aws-sdk)/);
    expect((await dockerExec("test", "-e", "/app/dist/s3-blob.js")).code).toBe(0);
  });
});
