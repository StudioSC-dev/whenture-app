import { type SpawnSyncReturns, spawn, spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { BlobStore } from "@whenture/ports";
import { FakeRouting, FakeSignIn, MemoryBlobStore } from "@whenture/ports/fakes";
import pino from "pino";
import postgres from "postgres";
import { DEV_AUDIENCE, DEV_ISSUER, signDevToken, writeDevKeys } from "../dev/issuer.ts";
import { type ApiApp, type AppDeps, type AppOptions, createApp } from "../src/app.ts";

export const apiDir = fileURLToPath(new URL("../", import.meta.url));
export const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));

/** A pino logger that writes into memory, so a test can read every line. */
export function captureLog() {
  const chunks: string[] = [];
  const log = pino({ level: "info" }, { write: (chunk: string) => chunks.push(chunk) });
  return {
    log,
    text: () => chunks.join(""),
    lines: () =>
      chunks
        .join("")
        .split("\n")
        .filter((line) => line.trim() !== "")
        .map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}

/** The origin of every cloud app a test builds. */
export const APP_ORIGIN = "https://app.example.test";

/** `files` is an in-memory store unless one is given; `null` turns files off. */
export function buildApp(
  deps: Pick<AppDeps, "db" | "identity"> &
    Partial<Omit<AppDeps, "db" | "identity" | "log" | "files">> & { files?: BlobStore | null },
  options: AppOptions = {},
): { app: ApiApp; logs: ReturnType<typeof captureLog> } {
  const logs = captureLog();
  const { files = new MemoryBlobStore(), ...rest } = deps;
  const app = createApp(
    {
      ...rest,
      log: logs.log,
      now: deps.now ?? (() => new Date()),
      routing: deps.routing ?? new FakeRouting(),
      ...(files === null ? {} : { files }),
      signIn: deps.signIn ?? { service: new FakeSignIn(), appOrigin: APP_ORIGIN },
    },
    options,
  );
  return { app, logs };
}

/** Owner connection for fixtures. The API itself only ever uses the whenture_api login. */
export function ownerSql(url: string) {
  return postgres(url, { max: 1, onnotice: () => {} });
}

/** Inserts an app_user and its user_identity; returns the user id. */
export async function insertUser(
  sql: postgres.Sql,
  identity: { issuer: string; subject: string; deleted?: boolean },
): Promise<string> {
  const [user] = await sql<{ id: string }[]>`
    INSERT INTO app.app_user (deleted_at)
    VALUES (${identity.deleted ? sql`now()` : null})
    RETURNING id`;
  if (!user) throw new Error("no user inserted");
  await sql`
    INSERT INTO app.user_identity (user_id, issuer, subject)
    VALUES (${user.id}, ${identity.issuer}, ${identity.subject})`;
  return user.id;
}

/** Runs a command and returns its result; never throws on a non-zero exit. */
export function run(
  command: string,
  args: readonly string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    timeout?: number;
    killSignal?: NodeJS.Signals;
  } = {},
): SpawnSyncReturns<string> {
  return spawnSync(command, args, {
    cwd: options.cwd ?? repoRoot,
    env: options.env ?? process.env,
    encoding: "utf8",
    timeout: options.timeout ?? 60_000,
    ...(options.killSignal ? { killSignal: options.killSignal } : {}),
  });
}

/** The process environment without the given variables. */
export function envWithout(...names: string[]): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of names) delete env[name];
  return env;
}

/** Header and payload of a JWT, decoded without verifying. */
export function decodeJwt(token: string): {
  header: Record<string, unknown>;
  payload: Record<string, unknown>;
} {
  const [header, payload] = token.split(".");
  const part = (value: string | undefined) =>
    JSON.parse(Buffer.from(value ?? "", "base64url").toString("utf8")) as Record<string, unknown>;
  return { header: part(header), payload: part(payload) };
}

/** Every variable the API reads, so a spawned process starts from a known environment. */
export const API_ENV_NAMES = [
  "WHENTURE_PROFILE",
  "API_DATABASE_URL",
  "API_DB_POOL_MAX",
  "API_PORT",
  "API_HOST",
  "LOG_LEVEL",
  "OIDC_ISSUER",
  "OIDC_AUDIENCE",
  "OIDC_JWKS_URL",
  "OIDC_JWKS_FILE",
  "APP_ORIGIN",
  "OIDC_CLIENT_ID",
  "OIDC_CLIENT_SECRET",
  "WEB_ROOT",
  "FEATURE_TT_EXPENSES",
  "FEATURE_HERMES_MCP",
  "FEATURE_COMMENTS",
  "PLACES_PROVIDER",
  "NOMINATIM_BASE_URL",
  "OVERPASS_BASE_URL",
  "FILES_STORE",
  "FILES_FS_ROOT",
  "FILES_S3_ENDPOINT",
  "FILES_S3_REGION",
  "FILES_S3_BUCKET",
  "FILES_S3_ACCESS_KEY_ID",
  "FILES_S3_SECRET_ACCESS_KEY",
  "FILES_S3_FORCE_PATH_STYLE",
  "FLIGHTS_PROVIDER",
  "AERODATABOX_RAPIDAPI_KEY",
  "AERODATABOX_BASE_URL",
  "FLIGHT_LOOKUPS_SOFT_DAILY",
  "FLIGHT_LOOKUPS_HARD_WEEKLY",
];

/** Good values for the settings the cloud profile requires. */
export const SIGN_IN_ENV = {
  APP_ORIGIN,
  OIDC_CLIENT_ID: "whenture-api-test",
  OIDC_CLIENT_SECRET: "client-secret-of-the-api-tests",
};

/**
 * Starts `node src/main.ts` against `databaseUrl` with a valid environment plus `extra`. Resolves
 * with whether it logged `listening` and, if it exited first, its exit code and stderr. A
 * listening process is stopped with SIGTERM.
 */
export async function startApi(databaseUrl: string, extra: Record<string, string>) {
  const dir = await mkdtemp(join(tmpdir(), "whenture-start-"));
  try {
    const keys = await writeDevKeys(dir);
    const child = spawn(process.execPath, ["src/main.ts"], {
      cwd: apiDir,
      env: {
        ...envWithout(...API_ENV_NAMES),
        API_DATABASE_URL: databaseUrl,
        API_PORT: "0",
        OIDC_ISSUER: DEV_ISSUER,
        OIDC_AUDIENCE: DEV_AUDIENCE,
        OIDC_JWKS_FILE: keys.jwksPath,
        ...extra,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stderr: string[] = [];
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk.toString()));
    const lines = createInterface({ input: child.stdout });
    return await new Promise<{ listening: boolean; code: number | null; stderr: string }>(
      (resolve) => {
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          resolve({ listening: false, code: null, stderr: stderr.join("") });
        }, 20_000);
        let listening = false;
        lines.on("line", (line) => {
          if (!line.includes('"msg":"listening"')) return;
          listening = true;
          child.kill("SIGTERM");
        });
        child.once("exit", (code) => {
          clearTimeout(timer);
          resolve({ listening, code: listening ? null : code, stderr: stderr.join("") });
        });
      },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export interface RunningApi {
  base: string;
  /** The `listening` log line. */
  listening: Record<string, unknown>;
  /** A bearer for `subject` of the dev issuer. */
  bearer(subject: string): Promise<Record<string, string>>;
  stop(): Promise<void>;
}

/**
 * Starts the API in its own process against `databaseUrl`, with a valid environment plus `extra`,
 * from `main` (the source unless given), and resolves once it listens.
 */
export async function runApi(
  databaseUrl: string,
  extra: Record<string, string> = {},
  main = "src/main.ts",
): Promise<RunningApi> {
  const dir = await mkdtemp(join(tmpdir(), "whenture-run-"));
  const keys = await writeDevKeys(dir);
  const child = spawn(process.execPath, [main], {
    cwd: apiDir,
    env: {
      ...envWithout(...API_ENV_NAMES),
      API_DATABASE_URL: databaseUrl,
      API_PORT: "0",
      OIDC_ISSUER: DEV_ISSUER,
      OIDC_AUDIENCE: DEV_AUDIENCE,
      OIDC_JWKS_FILE: keys.jwksPath,
      ...extra,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  const stop = async () => {
    child.kill("SIGTERM");
    await exited;
    await rm(dir, { recursive: true, force: true });
  };
  const stderr: string[] = [];
  child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk.toString()));
  try {
    const listening = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no start: ${stderr.join("")}`)), 20_000);
      child.once("exit", () => reject(new Error(`exited: ${stderr.join("")}`)));
      createInterface({ input: child.stdout }).on("line", (line) => {
        if (!line.includes('"msg":"listening"')) return;
        clearTimeout(timer);
        resolve(JSON.parse(line) as Record<string, unknown>);
      });
    });
    return {
      base: `http://127.0.0.1:${listening.port}`,
      listening,
      bearer: async (subject) => ({
        Authorization: `Bearer ${await signDevToken({ dir, subject })}`,
      }),
      stop,
    };
  } catch (error) {
    await stop();
    throw error;
  }
}
