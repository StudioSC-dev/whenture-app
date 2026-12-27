import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createDb, type Db } from "@whenture/db";
import { startTestDatabase, type TestDatabase } from "@whenture/db/testing";
import postgres from "postgres";
import { DEV_AUDIENCE, DEV_ISSUER, signDevToken, writeDevKeys } from "../dev/issuer.ts";
import { monthQuery, yearQuery } from "../src/features/prices/queries.ts";
import {
  type BudgetResult,
  checkColdStart,
  checkHandler,
  checkIdleMemory,
  checkQuery,
  type Limits,
  readLimits,
  rssMbFromStatus,
  runRoute,
  SEQ_SCAN_RELATION,
  summarize,
} from "./budget-checks.ts";
import {
  explainRuns,
  measureBookingsBudget,
  measureTripBudgets,
  measureTripListBudget,
  TRIP_ID,
} from "./trip-budgets.ts";

/*
 * `pnpm --filter @whenture/api budgets` (API brief section 7). The package script builds
 * `dist/main.js` first; this file measures the budgets against a Testcontainers Postgres 18
 * loaded with `perf.sql` then `perf-api.sql`, prints one line per budget, and exits 1 when any
 * fails. The container, the key folder and every spawned process are removed on the way out.
 */

const apiDir = fileURLToPath(new URL("../", import.meta.url));
const mainJs = join(apiDir, "dist", "main.js");
const seedDir = fileURLToPath(new URL("../../../packages/db/seed/", import.meta.url));

/** The identity `perf-api.sql` seeds. */
const PERF_SUBJECT = "perf-user";
/** Destination 1 and its MNL route (route id ...8000-000000000001) with economy prices. */
const MONTH_PARAMS = {
  destinationId: "00000000-0000-7000-b000-000000000001",
  origin: "MNL",
  cabin: "economy",
  month: "2027-02",
};
/** All 50 seeded destinations (10 of them local). */
const YEAR_PARAMS = { from: "2027-01", local: true };

const HANDLER_WARMUP = 200;
const HANDLER_MEASURED = 1000;
const COLD_START_RUNS = 3;
const IDLE_WAIT_MS = 2000;

const progress = (message: string) => process.stderr.write(`budgets: ${message}\n`);

const children = new Set<ChildProcess>();
process.once("exit", () => {
  for (const child of children) child.kill("SIGKILL");
});

interface Server {
  child: ChildProcess;
  base: string;
  /** `performance.now()` just before the spawn. */
  spawnedAt: number;
}

/** Spawns `node dist/main.js` on a free loopback port and resolves once it logs `listening`. */
async function startServer(env: NodeJS.ProcessEnv): Promise<Server> {
  const spawnedAt = performance.now();
  const child = spawn(process.execPath, [mainJs], {
    cwd: apiDir,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.add(child);
  child.once("exit", () => children.delete(child));
  const stderr: string[] = [];
  child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk.toString()));
  const port = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`no listening line: ${stderr.join("")}`)),
      15_000,
    );
    // Read every stdout line (one per request), so the pipe never fills up.
    createInterface({ input: child.stdout as NodeJS.ReadableStream }).on("line", (line) => {
      let entry: { msg?: unknown; port?: unknown };
      try {
        entry = JSON.parse(line) as { msg?: unknown; port?: unknown };
      } catch {
        return;
      }
      if (entry.msg === "listening" && typeof entry.port === "number") {
        clearTimeout(timer);
        resolve(entry.port);
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`dist/main.js exited (${code}) before listening: ${stderr.join("")}`));
    });
  });
  return { child, base: `http://127.0.0.1:${port}`, spawnedAt };
}

/** SIGTERM, then SIGKILL after 5 s. */
async function stopServer(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), 5_000);
  await exited;
  clearTimeout(timer);
}

/** Everything `run` needs from the outside; the real entry builds it, a test fakes it. */
export interface BudgetDeps {
  limits: Limits;
  /** Runs the `EXPLAIN (ANALYZE)` statements, as the API login. */
  db: Pick<Db, "execute">;
  /** The handler time, idle memory and cold start budgets, which need a built server. */
  serverBudgets: () => Promise<BudgetResult[]>;
  print?: (line: string) => void;
}

/**
 * The whole report: month and year view queries, the two trip queries, the trip list query,
 * the bookings query, then the server budgets,
 * printed one line each and returned as the exit code. This is the path CI runs.
 */
export async function run(deps: BudgetDeps): Promise<number> {
  const { limits, db } = deps;
  const results: BudgetResult[] = [];
  progress("query budgets (EXPLAIN ANALYZE as the API login)");
  results.push(
    checkQuery({
      budget: "month view query",
      explains: await explainRuns(db, monthQuery(MONTH_PARAMS)),
      limitMs: limits.monthQueryMs,
      noSeqScanOn: SEQ_SCAN_RELATION,
    }),
  );
  results.push(
    checkQuery({
      budget: "year view query",
      explains: await explainRuns(db, yearQuery(YEAR_PARAMS)),
      limitMs: limits.yearQueryMs,
    }),
  );
  results.push(...(await measureTripBudgets(db, limits)));
  results.push(await measureTripListBudget(db, limits));
  results.push(await measureBookingsBudget(db, limits));
  results.push(...(await deps.serverBudgets()));
  return report(results, deps.print);
}

/** Runs `produce` and sets `process.exitCode` from it; an error prints and exits 1. */
export async function runAndExit(produce: () => Promise<number>): Promise<void> {
  try {
    process.exitCode = await produce();
  } catch (error) {
    console.error(`budgets: error: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

async function measureServer(
  database: TestDatabase,
  keyDir: string,
  jwksPath: string,
  limits: Limits,
): Promise<BudgetResult[]> {
  const results: BudgetResult[] = [];

  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    API_DATABASE_URL: database.apiUrl,
    API_PORT: "0",
    API_HOST: "127.0.0.1",
    LOG_LEVEL: "info",
    OIDC_ISSUER: DEV_ISSUER,
    OIDC_AUDIENCE: DEV_AUDIENCE,
    OIDC_JWKS_FILE: jwksPath,
  };

  progress(`cold start (${COLD_START_RUNS} spawns of dist/main.js)`);
  const coldRuns: number[] = [];
  for (let i = 0; i < COLD_START_RUNS; i++) {
    const server = await startServer(env);
    try {
      let status = 0;
      while (status !== 200) {
        status = (await fetch(`${server.base}/healthz`)).status;
      }
      coldRuns.push(performance.now() - server.spawnedAt);
    } finally {
      await stopServer(server.child);
    }
  }

  progress("handler time and idle memory");
  const token = await signDevToken({ dir: keyDir, subject: PERF_SUBJECT, ttl: "1h" });
  const headers = { Authorization: `Bearer ${token}` };
  const tripsUrl = (base: string) => `${base}/v1/trips`;
  const tripUrl = (base: string) => `${base}/v1/trips/${TRIP_ID}`;
  const changesUrl = (base: string) => `${base}/v1/trips/${TRIP_ID}/changes`;
  const yearUrl = (base: string) => `${base}/v1/year?from=${YEAR_PARAMS.from}&local=true`;
  const monthUrl = (base: string) =>
    `${base}/v1/destinations/${MONTH_PARAMS.destinationId}/month?month=${MONTH_PARAMS.month}&cabin=${MONTH_PARAMS.cabin}&origin=${MONTH_PARAMS.origin}`;

  const server = await startServer(env);
  try {
    const first = await fetch(yearUrl(server.base), { headers });
    await first.text();
    if (first.status !== 200) throw new Error(`first signed-in request returned ${first.status}`);
    await sleep(IDLE_WAIT_MS);
    const status = await readFile(`/proc/${server.child.pid}/status`, "utf8");
    const idle = checkIdleMemory({ rssMb: rssMbFromStatus(status), limitMb: limits.idleRssMb });

    for (const [route, url] of [
      ["year", yearUrl(server.base)],
      ["month", monthUrl(server.base)],
    ] as const) {
      const run = await runRoute({
        fetch,
        url,
        headers,
        warmup: HANDLER_WARMUP,
        measured: HANDLER_MEASURED,
      });
      const limitMs = route === "year" ? limits.yearHandlerP95Ms : limits.monthHandlerP95Ms;
      results.push(checkHandler({ route, run, limitMs }));
    }
    for (const [route, url, limitMs] of [
      ["trip list", tripsUrl(server.base), limits.tripListHandlerP95Ms],
      ["trip", tripUrl(server.base), limits.tripHandlerP95Ms],
    ] as const) {
      const run = await runRoute({
        fetch,
        url,
        headers,
        warmup: HANDLER_WARMUP,
        measured: HANDLER_MEASURED,
      });
      results.push(checkHandler({ route, run, limitMs }));
    }
    // One stop.update of a note on the trip's first stop per request, each with its own
    // Idempotency-Key. perf.sql gives stops generated ids, so the read names the stop.
    const read = await fetch(tripUrl(server.base), { headers });
    const stopId = ((await read.json()) as { stops?: { id: string }[] }).stops?.[0]?.id;
    if (stopId === undefined) throw new Error("the budget trip has no stop to update");
    const stopNoteChange = { changes: [{ type: "stop.update", stopId, note: "budget run" }] };
    const write = await runRoute({
      fetch,
      url: changesUrl(server.base),
      headers,
      warmup: HANDLER_WARMUP,
      measured: HANDLER_MEASURED,
      post: { body: JSON.stringify(stopNoteChange), key: (i) => `budget-write-${i}` },
    });
    results.push(
      checkHandler({ route: "trip write", run: write, limitMs: limits.tripWriteHandlerP95Ms }),
    );
    results.push(idle);
  } finally {
    await stopServer(server.child);
  }
  results.push(checkColdStart({ runsMs: coldRuns, limitMs: limits.coldStartMs }));
  return results;
}

let database: TestDatabase | undefined;
let keyDir: string | undefined;
let cleaning: Promise<void> | undefined;

/** Stops every spawned server, removes the key folder and stops the container. Runs once. */
function cleanup(): Promise<void> {
  cleaning ??= (async () => {
    for (const child of children) await stopServer(child);
    if (keyDir !== undefined) await rm(keyDir, { recursive: true, force: true });
    if (database !== undefined) await database.stop();
  })();
  return cleaning;
}

/** Prints one line per budget and the verdict; returns the exit code (1 when any budget failed). */
export function report(
  results: readonly BudgetResult[],
  print: (line: string) => void = console.log,
): number {
  const summary = summarize(results);
  for (const line of summary.lines) print(line);
  return summary.exitCode;
}

async function main(): Promise<number> {
  const limits = readLimits(process.env);
  if (!existsSync(mainJs)) {
    throw new Error("apps/api/dist/main.js is missing: run pnpm --filter @whenture/api build");
  }
  progress("starting Postgres 18 and loading perf.sql, perf-api.sql");
  try {
    database = await startTestDatabase();
    const owner = postgres(database.ownerUrl, { max: 1, onnotice: () => {} });
    try {
      for (const file of ["perf.sql", "perf-api.sql"]) {
        await owner.unsafe(await readFile(join(seedDir, file), "utf8"));
      }
    } finally {
      await owner.end();
    }
    keyDir = await mkdtemp(join(tmpdir(), "whenture-budgets-"));
    const keys = await writeDevKeys(keyDir);
    const jwksPath = keys.jwksPath;
    const db = createDb(database.apiUrl, { role: "api", max: 1 });
    try {
      return await run({
        limits,
        db,
        serverBudgets: () =>
          measureServer(database as TestDatabase, keyDir as string, jwksPath, limits),
      });
    } finally {
      await db.$client.end({ timeout: 5 });
    }
  } finally {
    await cleanup();
  }
}

if (import.meta.main) {
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      progress(`${signal}: cleaning up`);
      cleanup().finally(() => process.exit(1));
    });
  }

  void runAndExit(main);
}
