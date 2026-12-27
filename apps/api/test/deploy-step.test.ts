import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { DEV_AUDIENCE, DEV_ISSUER, signDevToken, writeDevKeys } from "../dev/issuer.ts";
import {
  API_ENV_NAMES,
  apiDir,
  envWithout,
  ownerSql,
  repoRoot,
  run,
  SIGN_IN_ENV,
} from "./helpers.ts";

/*
 * AC5: database setup is a deploy step (`node dist/migrate.js`, as the owner), never part of API
 * startup. Each scenario runs the built files, as the image does.
 */

const migrateJs = join(apiDir, "dist", "migrate.js");
const mainJs = join(apiDir, "dist", "main.js");

/** URL of the same server with another database. */
function withDatabase(url: string, database: string): string {
  const u = new URL(url);
  u.pathname = `/${database}`;
  return u.toString();
}

function runMigrate(ownerUrl: string) {
  return run(process.execPath, [migrateJs], {
    cwd: apiDir,
    env: { ...envWithout("OWNER_DATABASE_URL"), OWNER_DATABASE_URL: ownerUrl },
    timeout: 60_000,
  });
}

/** Every user table, as `schema.name`, sorted. */
async function tables(sql: ReturnType<typeof ownerSql>): Promise<string[]> {
  const rows = await sql<{ name: string }[]>`
    SELECT schemaname || '.' || tablename AS name FROM pg_tables
    WHERE schemaname NOT IN ('pg_catalog', 'information_schema') ORDER BY 1`;
  return rows.map((row) => row.name);
}

async function appliedMigrations(sql: ReturnType<typeof ownerSql>): Promise<number> {
  const [row] = await sql<{ n: number }[]>`
    SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations`;
  return row?.n ?? 0;
}

/** Calls of prices.ensure_partitions counted by the statistics system (track_functions = all). */
async function ensurePartitionsCalls(sql: ReturnType<typeof ownerSql>): Promise<number> {
  await sql`SELECT pg_stat_clear_snapshot()`;
  const [row] = await sql<{ calls: number }[]>`
    SELECT coalesce(sum(calls), 0)::int AS calls FROM pg_stat_user_functions
    WHERE schemaname = 'prices' AND funcname = 'ensure_partitions'`;
  return row?.calls ?? 0;
}

/** Polls until the counted calls exceed `than`, or gives up after a few seconds. */
async function callsAbove(sql: ReturnType<typeof ownerSql>, than: number): Promise<number> {
  let calls = await ensurePartitionsCalls(sql);
  for (let i = 0; i < 50 && calls <= than; i++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    calls = await ensurePartitionsCalls(sql);
  }
  return calls;
}

/** `prices.<table>_YYYY_MM` for the current UTC month and the three after it. */
function expectedPartitions(): string[] {
  const now = new Date();
  const names: string[] = [];
  for (let i = 0; i <= 3; i++) {
    const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + i, 1));
    const suffix = `${month.getUTCFullYear()}_${String(month.getUTCMonth() + 1).padStart(2, "0")}`;
    names.push(`prices.flight_price_obs_${suffix}`, `prices.hotel_price_obs_${suffix}`);
  }
  return names;
}

beforeAll(() => {
  const built = run("pnpm", ["--filter", "@whenture/api", "build"], { cwd: repoRoot });
  expect(built.status, built.stderr).toBe(0);
  expect(existsSync(migrateJs)).toBe(true);
}, 120_000);

describe("migrations are a deploy step", () => {
  const owner = ownerSql(inject("db").ownerUrl);
  const database = `deploy_step_${randomBytes(4).toString("hex")}`;
  const freshUrl = withDatabase(inject("db").ownerUrl, database);
  let fresh: ReturnType<typeof ownerSql>;

  beforeAll(async () => {
    await owner.unsafe(`CREATE DATABASE ${database}`);
    // Count function calls in the new database, so the scenario can see ensure_partitions run.
    await owner.unsafe(`ALTER DATABASE ${database} SET track_functions = 'all'`);
    fresh = ownerSql(freshUrl);
  });

  afterAll(async () => {
    await fresh.end();
    await owner.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
    await owner.end();
  });

  it("the command creates the expected tables and partitions as the owner, then a second run is a no-op", async () => {
    expect(await tables(fresh)).toEqual([]);

    const first = runMigrate(freshUrl);
    expect(first.status, first.stderr).toBe(0);
    expect(first.stdout).toContain("migrations and partitions applied");

    // The same tables as a database set up by `pnpm db:migrate` (the shared test database).
    const created = await tables(fresh);
    expect(created).toEqual(await tables(owner));
    for (const name of ["app.app_user", "app.user_identity", "app.trip", "prices.destination"]) {
      expect(created).toContain(name);
    }
    for (const partition of expectedPartitions()) expect(created).toContain(partition);
    const journal = JSON.parse(
      readFileSync(join(repoRoot, "packages/db/migrations/meta/_journal.json"), "utf8"),
    ) as { entries: unknown[] };
    expect(await appliedMigrations(fresh)).toBe(journal.entries.length);
    expect(await callsAbove(fresh, 0)).toBeGreaterThan(0);

    const second = runMigrate(freshUrl);
    expect(second.status, second.stderr).toBe(0);
    expect(await tables(fresh)).toEqual(created);
    expect(await appliedMigrations(fresh)).toBe(journal.entries.length);
  }, 120_000);

  it("a bad URL exits non-zero without printing the password", () => {
    const secret = "pw-not-to-print-31c9";
    const cases = [
      `postgres://nobody:${secret}@127.0.0.1:1/none`,
      withDatabase(inject("db").ownerUrl, `missing_${randomBytes(3).toString("hex")}`),
      `mysql://nobody:${secret}@127.0.0.1/none`,
    ];
    for (const url of cases) {
      const result = runMigrate(url);
      expect(result.status, url).not.toBe(0);
      expect(result.status, url).not.toBeNull();
      expect(`${result.stdout}${result.stderr}`).not.toContain(secret);
    }
    const unset = run(process.execPath, [migrateJs], {
      cwd: apiDir,
      env: envWithout("OWNER_DATABASE_URL"),
    });
    expect(unset.status).toBe(1);
    expect(unset.stderr).toContain("OWNER_DATABASE_URL: missing");
  }, 60_000);
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Whether a child process is still running (it has neither exited nor been ended by a signal). */
const running = (child: ChildProcess) => child.exitCode === null && child.signalCode === null;

/**
 * Stops `child` if it is still running: SIGTERM, then SIGKILL if it has not exited within a few
 * seconds. Used on every way out of a scenario, so a failed step never leaves the API running.
 * Resolves true when SIGKILL was needed.
 */
async function stopChild(child: ChildProcess, exited: Promise<unknown>): Promise<boolean> {
  if (!running(child)) return false;
  child.kill("SIGTERM");
  const stopped = await Promise.race([exited.then(() => true), sleep(5_000).then(() => false)]);
  if (!stopped && running(child)) {
    child.kill("SIGKILL");
    await exited;
    return true;
  }
  return false;
}

/** Runs `use` with a SQL client for `url`, and always closes the client afterwards. */
async function withSql<T>(url: string, use: (sql: ReturnType<typeof ownerSql>) => Promise<T>) {
  const sql = ownerSql(url);
  try {
    return await use(sql);
  } finally {
    await sql.end();
  }
}

/** Starts the built API, makes one signed request, stops it with SIGTERM; resolves on exit. */
async function startAndStopApi(apiUrl: string): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "whenture-startup-"));
  let child: ChildProcess | undefined;
  let exited: Promise<number | null> = Promise.resolve(null);
  try {
    const keys = await writeDevKeys(dir);
    const started = spawn(process.execPath, [mainJs], {
      cwd: apiDir,
      env: {
        ...envWithout(...API_ENV_NAMES),
        WHENTURE_PROFILE: "cloud",
        API_DATABASE_URL: apiUrl,
        API_PORT: "0",
        OIDC_ISSUER: DEV_ISSUER,
        OIDC_AUDIENCE: DEV_AUDIENCE,
        OIDC_JWKS_FILE: keys.jwksPath,
        ...SIGN_IN_ENV,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child = started;
    exited = new Promise<number | null>((resolve) => started.once("exit", resolve));
    const port = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no listening line")), 15_000);
      createInterface({ input: started.stdout }).on("line", (line) => {
        try {
          const entry = JSON.parse(line) as { msg?: string; port?: number };
          if (entry.msg === "listening" && typeof entry.port === "number") {
            clearTimeout(timer);
            resolve(entry.port);
          }
        } catch {}
      });
      started.once("exit", () => reject(new Error("exited before listening")));
    });
    // A signed request makes the API open its pool and query, so its sessions are counted too.
    const token = await signDevToken({ dir, subject: "sub-startup-nobody" });
    const res = await fetch(`http://127.0.0.1:${port}/v1/me`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(403);
    // The bounded stop: SIGTERM, then SIGKILL after 5 s. A child that needed SIGKILL fails here.
    const forced = await stopChild(started, exited);
    expect(forced, "forced shutdown: the API ignored SIGTERM and was stopped with SIGKILL").toBe(
      false,
    );
    expect(await exited).toBe(0);
  } finally {
    if (child) await stopChild(child, exited);
    await rm(dir, { recursive: true, force: true });
  }
}

/** The id of the running container that publishes the test database's host port. */
function databaseContainer(url: string): string {
  const port = new URL(url).port;
  const listed = run("docker", ["ps", "--no-trunc", "--format", "{{.ID}}\t{{.Ports}}"]);
  expect(listed.status, listed.stderr).toBe(0);
  const ids = listed.stdout
    .split("\n")
    .filter((line) => line.split("\t")[1]?.includes(`:${port}->5432/tcp`))
    .map((line) => line.split("\t")[0]);
  expect(ids, `one container publishes port ${port}`).toHaveLength(1);
  return ids[0] ?? "";
}

/** Prefix of every server log line while the scenario runs: time, pid, then the login. */
const LOG_LINE_PREFIX = "%m [%p] user=%u ";
const ENTRY_START = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3} \S+ \[\d+\] user=(\S*) /;

/**
 * The server log entries written by `login` since `since`, each with its continuation lines (a
 * statement that spans lines), read from the container's stderr where Postgres logs.
 */
function loginLogEntries(
  container: string,
  login: string,
  since: string,
  timeoutMs: number,
): string[] | undefined {
  const logs = run("docker", ["logs", "--since", since, container], {
    timeout: timeoutMs,
    killSignal: "SIGKILL",
  });
  // The read was cut off by its timeout: the caller's deadline has passed.
  if ((logs.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") return undefined;
  expect(logs.status, logs.stderr).toBe(0);
  const entries: { user: string; text: string }[] = [];
  for (const line of `${logs.stdout}${logs.stderr}`.split("\n")) {
    const start = ENTRY_START.exec(line);
    if (start) entries.push({ user: start[1] ?? "", text: line });
    else if (entries.length > 0 && line !== "") {
      const last = entries[entries.length - 1];
      if (last) last.text += `\n${line}`;
    }
  }
  return entries.filter((entry) => entry.user === login).map((entry) => entry.text);
}

/**
 * `loginLogEntries`, read again until an entry holds `marker`, failing once `deadlineMs` has
 * passed. Each read is given only the budget that remains and each sleep is cut to it, and no read
 * or sleep starts once it is spent. Docker copies the server's stderr into its log on its own
 * schedule, so the last statement can reach `docker logs` a moment after the statement itself has
 * returned.
 */
async function loginLogEntriesThrough(
  container: string,
  login: string,
  since: string,
  marker: string,
  deadlineMs = 15_000,
): Promise<string[]> {
  const deadline = Date.now() + deadlineMs;
  const missed = () =>
    new Error(`startup marker deadline of ${deadlineMs} ms passed before the log held ${marker}`);
  for (;;) {
    const budget = deadline - Date.now();
    if (budget <= 0) throw missed();
    const entries = loginLogEntries(container, login, since, budget);
    if (entries === undefined) throw missed();
    const left = deadline - Date.now();
    if (left <= 0) throw missed();
    if (entries.some((entry) => entry.includes(marker))) return entries;
    await sleep(Math.min(200, left));
  }
}

/** The entries strictly between the two marker statements, which the login runs itself. */
function between(entries: string[], begin: string, end: string): string[] {
  const from = entries.findIndex((entry) => entry.includes(begin));
  const to = entries.findIndex((entry) => entry.includes(end));
  expect(from, "begin marker logged").toBeGreaterThanOrEqual(0);
  expect(to, "end marker logged").toBeGreaterThan(from);
  return entries.slice(from + 1, to);
}

/** Database setup a starting API must not even attempt: migration DDL, the journal, partitions. */
const SETUP_ATTEMPTS: [string, RegExp][] = [
  ["migration DDL", /\b(CREATE|ALTER|DROP|TRUNCATE|COMMENT ON|GRANT|REVOKE)\b/i],
  ["drizzle journal", /drizzle|__drizzle_migrations/i],
  ["ensure_partitions", /ensure_partitions/i],
];

describe("API startup skips database setup", () => {
  const owner = ownerSql(inject("db").ownerUrl);
  const database = new URL(inject("db").ownerUrl).pathname.slice(1);
  const login = new URL(inject("db").apiUrl).username;

  beforeAll(async () => {
    await owner.unsafe(`ALTER DATABASE ${database} SET track_functions = 'all'`);
    // Log every statement the API login sends, and any statement of its that errors, with the
    // login on each line, so the scenario sees attempts as well as effects.
    await owner.unsafe(`ALTER ROLE ${login} SET log_statement = 'all'`);
    await owner.unsafe(`ALTER ROLE ${login} SET log_min_error_statement = 'error'`);
    await owner.unsafe(`ALTER SYSTEM SET log_line_prefix = '${LOG_LINE_PREFIX}'`);
    await owner`SELECT pg_reload_conf()`;
    // The reload is asynchronous: wait until a new session sees the prefix.
    let prefix = "";
    for (let i = 0; i < 50 && prefix !== LOG_LINE_PREFIX; i++) {
      if (i > 0) await new Promise((resolve) => setTimeout(resolve, 100));
      const fresh = ownerSql(inject("db").ownerUrl);
      const [row] = await fresh<{ log_line_prefix: string }[]>`SHOW log_line_prefix`;
      await fresh.end();
      prefix = row?.log_line_prefix ?? "";
    }
    expect(prefix).toBe(LOG_LINE_PREFIX);
  });

  afterAll(async () => {
    // The settings are shared with the rest of the suite: every reset is attempted, whatever an
    // earlier one did, and any failures are reported together at the end.
    const failures: unknown[] = [];
    const attempt = async (step: () => PromiseLike<unknown>) => {
      try {
        await step();
      } catch (error) {
        failures.push(error);
      }
    };
    await attempt(() => owner.unsafe(`ALTER DATABASE ${database} RESET track_functions`));
    await attempt(() => owner.unsafe(`ALTER ROLE ${login} RESET log_statement`));
    await attempt(() => owner.unsafe(`ALTER ROLE ${login} RESET log_min_error_statement`));
    await attempt(() => owner.unsafe("ALTER SYSTEM RESET log_line_prefix"));
    await attempt(() => owner`SELECT pg_reload_conf()`);
    await attempt(() => owner.end());
    if (failures.length > 0) {
      throw new AggregateError(failures, "resetting the shared database settings failed");
    }
  });

  it("the API login is a member of whenture_api, granted by the role SQL", async () => {
    const login = new URL(inject("db").apiUrl).username;
    const [row] = await owner<{ member: boolean; owner: boolean }[]>`
      SELECT pg_has_role(${login}, 'whenture_api', 'MEMBER') AS member,
             pg_has_role(${login}, current_user, 'MEMBER') AS owner`;
    expect(row).toEqual({ member: true, owner: false });
  });

  it("startup calls neither the migrations nor ensure_partitions and creates no tables", async () => {
    // The probe works: a counted call of ensure_partitions shows up.
    const before = await ensurePartitionsCalls(owner);
    await withSql(inject("db").ownerUrl, (probe) => probe`SELECT prices.ensure_partitions(0)`);
    const baseline = await callsAbove(owner, before);
    expect(baseline).toBeGreaterThan(before);

    const tablesBefore = await tables(owner);
    const migrationsBefore = await appliedMigrations(owner);

    const container = databaseContainer(inject("db").ownerUrl);
    const since = new Date(Date.now() - 5_000).toISOString();
    const tag = randomBytes(4).toString("hex");
    const begin = `startup-begin-${tag}`;
    const end = `startup-end-${tag}`;
    // The probe works: the log shows the API login's attempts, including one that errors.
    await withSql(inject("db").apiUrl, async (asApi) => {
      await asApi.unsafe(`SELECT 'probe-${tag}' AS probe`);
      await expect(asApi.unsafe(`SELECT 1 / 0 AS failing_probe_${tag}`)).rejects.toThrow();
      await asApi.unsafe(`SELECT '${begin}' AS marker`);
    });

    await startAndStopApi(inject("db").apiUrl);

    await withSql(inject("db").apiUrl, (after) => after.unsafe(`SELECT '${end}' AS marker`));

    // Everything up to the end marker, once Docker's log has caught up with it.
    const entries = await loginLogEntriesThrough(container, login, since, end);
    expect(entries.some((entry) => entry.includes(`probe-${tag}`))).toBe(true);
    const failing = entries.filter((entry) => entry.includes(`failing_probe_${tag}`));
    expect(failing.some((entry) => /\bSTATEMENT:/.test(entry))).toBe(true);
    expect(entries.some((entry) => /\bERROR:\s+division by zero/.test(entry))).toBe(true);

    // What the API login sent while the built API started, served one request and stopped.
    const startup = between(entries, begin, end);
    expect(startup.length, "the API's own statements are in the log").toBeGreaterThan(0);
    for (const [name, pattern] of SETUP_ATTEMPTS) {
      expect(
        startup.filter((entry) => pattern.test(entry)),
        `${name} attempted by the API login`,
      ).toEqual([]);
    }

    // The API's sessions have ended, so their counts are in; give the collector a moment anyway.
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(await ensurePartitionsCalls(owner)).toBe(baseline);
    expect(await tables(owner)).toEqual(tablesBefore);
    expect(await appliedMigrations(owner)).toBe(migrationsBefore);
  }, 60_000);
});
