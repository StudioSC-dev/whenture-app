import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOidcJwksIdentity, parseOidcJwksConfig } from "@whenture/adapters/oidc-jwks";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DEV_AUDIENCE,
  DEV_DIR,
  DEV_ISSUER,
  JWKS_FILE,
  PRIVATE_KEY_FILE,
  PUBLIC_KEY_FILE,
  signDevToken,
  writeDevKeys,
} from "../dev/issuer.ts";
import { decodeJwt, envWithout, repoRoot, run } from "./helpers.ts";

const JWT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

function verifierFor(jwksPath: string) {
  return createOidcJwksIdentity(
    parseOidcJwksConfig({
      OIDC_ISSUER: DEV_ISSUER,
      OIDC_AUDIENCE: DEV_AUDIENCE,
      OIDC_JWKS_FILE: jwksPath,
    }),
  );
}

it("dev-token-verifies", async () => {
  const dir = await mkdtemp(join(tmpdir(), "whenture-dev-issuer-"));
  try {
    const files = await writeDevKeys(dir);
    const token = await signDevToken({ dir, subject: "sub-temp", email: "dev@example.test" });
    const identity = await verifierFor(files.jwksPath);
    expect(await identity.verify(token)).toEqual({
      issuer: "https://dev.whenture.local",
      subject: "sub-temp",
      email: "dev@example.test",
    });
    expect((await stat(files.privateKeyPath)).mode & 0o077).toBe(0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/**
 * The dev commands write into apps/api/.dev/. Whatever a developer has there is kept in memory,
 * the folder is removed for the tests, and the original files are put back afterwards.
 */
const saved = new Map<string, { data: Buffer; mode: number }>();
let hadDevDir = false;

beforeAll(async () => {
  hadDevDir = existsSync(DEV_DIR);
  if (hadDevDir) {
    for (const name of await readdir(DEV_DIR)) {
      const path = join(DEV_DIR, name);
      const info = await stat(path);
      if (info.isFile()) saved.set(name, { data: await readFile(path), mode: info.mode & 0o777 });
    }
  }
  await rm(DEV_DIR, { recursive: true, force: true });
});

afterAll(async () => {
  await rm(DEV_DIR, { recursive: true, force: true });
  if (!hadDevDir) return;
  await mkdir(DEV_DIR, { recursive: true, mode: 0o700 });
  for (const [name, { data, mode }] of saved) {
    await writeFile(join(DEV_DIR, name), data, { mode });
  }
});

function pnpmApi(args: string[], env: NodeJS.ProcessEnv) {
  return run("pnpm", ["--filter", "@whenture/api", ...args], { cwd: repoRoot, env });
}

const devEnv = () => ({ ...envWithout("WHENTURE_ENV"), WHENTURE_ENV: "dev" });

describe("dev-commands-refuse", () => {
  it.each([
    { name: "dev:keys with WHENTURE_ENV unset", args: ["dev:keys"], env: undefined },
    { name: "dev:keys with WHENTURE_ENV=production", args: ["dev:keys"], env: "production" },
    {
      name: "dev:token with WHENTURE_ENV unset",
      args: ["dev:token", "--sub", "someone"],
      env: undefined,
    },
    {
      name: "dev:token with WHENTURE_ENV=production",
      args: ["dev:token", "--sub", "someone"],
      env: "production",
    },
  ])("$name", ({ args, env }) => {
    const base = envWithout("WHENTURE_ENV");
    const result = pnpmApi(args, env === undefined ? base : { ...base, WHENTURE_ENV: env });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("WHENTURE_ENV must be set to dev");
    expect(result.stdout).not.toMatch(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\./);
    expect(existsSync(DEV_DIR)).toBe(false);
  });
});

it("dev-commands-round-trip", async () => {
  const keys = pnpmApi(["dev:keys"], devEnv());
  expect(keys.status, keys.stderr).toBe(0);

  const names = readdirSync(DEV_DIR).sort();
  expect(names).toEqual([JWKS_FILE, PRIVATE_KEY_FILE, PUBLIC_KEY_FILE].sort());
  const read = (name: string) =>
    JSON.parse(readFileSync(join(DEV_DIR, name), "utf8")) as Record<string, unknown>;
  const privateJwk = read(PRIVATE_KEY_FILE);
  const publicJwk = read(PUBLIC_KEY_FILE);
  const jwks = read(JWKS_FILE) as { keys: Record<string, unknown>[] };
  expect(privateJwk).toMatchObject({ kty: "EC", crv: "P-256", alg: "ES256", use: "sig" });
  expect(typeof privateJwk.d).toBe("string");
  expect(publicJwk).toMatchObject({ kty: "EC", crv: "P-256", alg: "ES256", kid: privateJwk.kid });
  expect(publicJwk.d).toBeUndefined();
  expect(jwks.keys).toEqual([publicJwk]);

  const identity = await verifierFor(join(DEV_DIR, JWKS_FILE));
  const tokenFrom = (args: string[]) => {
    const result = pnpmApi(["dev:token", ...args], devEnv());
    expect(result.status, result.stderr).toBe(0);
    const token = result.stdout.trim().split("\n").at(-1) ?? "";
    expect(token).toMatch(JWT);
    return token;
  };

  const plain = tokenFrom(["--sub", "sub-plain"]);
  expect(await identity.verify(plain)).toEqual({
    issuer: DEV_ISSUER,
    subject: "sub-plain",
    email: null,
  });
  const plainParts = decodeJwt(plain);
  expect(plainParts.header).toMatchObject({ alg: "ES256", kid: privateJwk.kid });
  expect(Number(plainParts.payload.exp) - Number(plainParts.payload.iat)).toBe(15 * 60);
  expect(plainParts.payload.email).toBeUndefined();

  const full = tokenFrom(["--sub", "sub-full", "--email", "dev@example.test", "--ttl", "2h"]);
  expect(await identity.verify(full)).toEqual({
    issuer: DEV_ISSUER,
    subject: "sub-full",
    email: "dev@example.test",
  });
  const fullParts = decodeJwt(full);
  expect(Number(fullParts.payload.exp) - Number(fullParts.payload.iat)).toBe(2 * 3600);

  const missingSub = pnpmApi(["dev:token"], devEnv());
  expect(missingSub.status).not.toBe(0);
  expect(missingSub.stderr).toContain("--sub");
});

it("dev-keys-ignored", () => {
  const ignored = run("git", ["check-ignore", "apps/api/.dev/"]);
  expect(ignored.status, ignored.stderr).toBe(0);
  const tracked = run("git", ["ls-files", "apps/api/.dev"]);
  expect(tracked.status).toBe(0);
  expect(tracked.stdout.trim()).toBe("");
  const keyFiles = run("git", ["ls-files", "--", "*.jwk.json", "*jwks.json"]);
  expect(keyFiles.stdout.trim()).toBe("");
});
