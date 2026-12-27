import {
  ItineraryResponse,
  MonthResponse,
  TripListResponse,
  TripWriteResponse,
  YearResponse,
} from "@whenture/contracts";

/*
 * The pure half of the budget run (code stack section 5, API brief section 7): limits, the
 * statistics, the sequential measurement loop and one check per budget. Nothing here opens a
 * database, a port or a process, so the unit tests drive it with fixtures and a fake fetch.
 */

/** The limits. Each is a strict upper bound: a budget passes when the value is under it. */
export interface Limits {
  /** Month view query, median execution time in ms. */
  monthQueryMs: number;
  /** Year view query, median execution time in ms. */
  yearQueryMs: number;
  /** Trip itinerary query (Q5), median execution time in ms. */
  itineraryQueryMs: number;
  /** Trip cost by category query (Q6), median execution time in ms. */
  costQueryMs: number;
  /** Trip list query (`tripsForUser`), median execution time in ms. */
  tripListQueryMs: number;
  /** Trip bookings query (`tripBookings`), median execution time in ms. */
  bookingsQueryMs: number;
  /** Year view handler time p95 in ms, at the 50-destination test size. */
  yearHandlerP95Ms: number;
  /** Month view handler time p95 in ms. */
  monthHandlerP95Ms: number;
  /** `GET /v1/trips` handler time p95 in ms. */
  tripListHandlerP95Ms: number;
  /** `GET /v1/trips/{tripId}` handler time p95 in ms (the code stack's "trip read" target). */
  tripHandlerP95Ms: number;
  /** `POST /v1/trips/{tripId}/changes` with one `stop.update` handler time p95 in ms. */
  tripWriteHandlerP95Ms: number;
  /** Idle resident set size in MB (1 MB = 1024 kB, as `/proc/<pid>/status` counts). */
  idleRssMb: number;
  /** Spawn to the first 200 from `/healthz`, best of 3, in ms. */
  coldStartMs: number;
}

export const DEFAULT_LIMITS: Limits = {
  monthQueryMs: 5,
  yearQueryMs: 5,
  itineraryQueryMs: 5,
  costQueryMs: 5,
  tripListQueryMs: 5,
  bookingsQueryMs: 5,
  yearHandlerP95Ms: 25,
  monthHandlerP95Ms: 10,
  tripListHandlerP95Ms: 10,
  tripHandlerP95Ms: 10,
  tripWriteHandlerP95Ms: 20,
  idleRssMb: 128,
  coldStartMs: 300,
};

/** Environment variables that override a limit. Only the budget run reads them. */
export const LIMIT_ENV: Record<keyof Limits, string> = {
  monthQueryMs: "BUDGET_MONTH_QUERY_MS",
  yearQueryMs: "BUDGET_YEAR_QUERY_MS",
  itineraryQueryMs: "BUDGET_ITINERARY_QUERY_MS",
  costQueryMs: "BUDGET_COST_QUERY_MS",
  tripListQueryMs: "BUDGET_TRIP_LIST_QUERY_MS",
  bookingsQueryMs: "BUDGET_BOOKINGS_QUERY_MS",
  yearHandlerP95Ms: "BUDGET_YEAR_HANDLER_P95_MS",
  monthHandlerP95Ms: "BUDGET_MONTH_HANDLER_P95_MS",
  tripListHandlerP95Ms: "BUDGET_TRIP_LIST_HANDLER_P95_MS",
  tripHandlerP95Ms: "BUDGET_TRIP_HANDLER_P95_MS",
  tripWriteHandlerP95Ms: "BUDGET_TRIP_WRITE_HANDLER_P95_MS",
  idleRssMb: "BUDGET_IDLE_RSS_MB",
  coldStartMs: "BUDGET_COLD_START_MS",
};

/** The default limits with any override from `env` applied. Throws on a value that is not > 0. */
export function readLimits(env: Readonly<Record<string, string | undefined>>): Limits {
  const limits = { ...DEFAULT_LIMITS };
  for (const key of Object.keys(LIMIT_ENV) as (keyof Limits)[]) {
    const raw = env[LIMIT_ENV[key]];
    if (raw === undefined || raw.trim() === "") continue;
    const value = Number(raw);
    if (!Number.isFinite(value) || value <= 0) {
      throw new Error(`${LIMIT_ENV[key]} must be a number above 0, got "${raw}"`);
    }
    limits[key] = value;
  }
  return limits;
}

/** True when `measured` is a real number under `limit`. */
export function underLimit(measured: number, limit: number): boolean {
  return Number.isFinite(measured) && measured < limit;
}

function sorted(values: readonly number[]): number[] {
  if (values.length === 0) throw new Error("no values");
  return [...values].sort((a, b) => a - b);
}

/** The median; the mean of the two middle values for an even count. */
export function median(values: readonly number[]): number {
  const s = sorted(values);
  const mid = Math.floor(s.length / 2);
  const upper = s[mid] as number;
  return s.length % 2 === 1 ? upper : ((s[mid - 1] as number) + upper) / 2;
}

/** Nearest-rank percentile: the smallest value with at least `p` percent of values at or below. */
export function percentile(values: readonly number[], p: number): number {
  if (!(p > 0 && p <= 100)) throw new Error(`percentile must be in (0, 100], got ${p}`);
  const s = sorted(values);
  return s[Math.ceil((p / 100) * s.length) - 1] as number;
}

/** The `app` duration from a `Server-Timing` header, or NaN when it has none. */
export function parseServerTiming(header: string | null): number {
  if (header === null) return Number.NaN;
  const match = /(?:^|,)\s*app\s*;\s*dur=([0-9]+(?:\.[0-9]+)?)/.exec(header);
  return match ? Number(match[1]) : Number.NaN;
}

// ---------------------------------------------------------------------------------------------
// Query plans

/** `Execution Time` from the output of `EXPLAIN (ANALYZE, FORMAT JSON)`. */
export function executionTime(explain: unknown): number {
  const top = Array.isArray(explain) ? explain[0] : explain;
  if (typeof top === "object" && top !== null && "Execution Time" in top) {
    const value = (top as Record<string, unknown>)["Execution Time"];
    if (typeof value === "number") return value;
  }
  throw new Error("EXPLAIN output has no Execution Time");
}

/** How many `Seq Scan` nodes on `relation` the plan holds, at any depth (CTEs and subplans too). */
export function countSeqScans(plan: unknown, relation: string): number {
  if (Array.isArray(plan))
    return plan.reduce((n: number, item) => n + countSeqScans(item, relation), 0);
  if (typeof plan !== "object" || plan === null) return 0;
  const node = plan as Record<string, unknown>;
  const here = node["Node Type"] === "Seq Scan" && node["Relation Name"] === relation ? 1 : 0;
  return Object.values(node).reduce((n: number, value) => n + countSeqScans(value, relation), here);
}

const INDEX_NODE_TYPES = new Set(["Index Scan", "Index Only Scan", "Bitmap Index Scan"]);

/** The index names of every index-scan node in the plan, at any depth. */
export function indexScanNames(plan: unknown): string[] {
  if (Array.isArray(plan)) return plan.flatMap(indexScanNames);
  if (typeof plan !== "object" || plan === null) return [];
  const node = plan as Record<string, unknown>;
  const here =
    INDEX_NODE_TYPES.has(node["Node Type"] as string) && typeof node["Index Name"] === "string"
      ? [node["Index Name"]]
      : [];
  return [...here, ...Object.values(node).flatMap(indexScanNames)];
}

// ---------------------------------------------------------------------------------------------
// Results

export interface BudgetResult {
  ok: boolean;
  /** One printable line: verdict, budget, measured value and limit. */
  line: string;
}

function result(
  ok: boolean,
  budget: string,
  detail: string,
  problems: readonly string[],
): BudgetResult {
  const tail = problems.length === 0 ? "" : `; ${problems.join("; ")}`;
  return { ok, line: `${ok ? "PASS" : "FAIL"} ${budget}: ${detail}${tail}` };
}

const ms = (value: number) => `${value.toFixed(2)} ms`;

export const SEQ_SCAN_RELATION = "flight_price_latest";

/**
 * A query budget: the median `Execution Time` of the measured runs is under the limit. With
 * `noSeqScanOn`, every measured plan must also be free of a sequential scan of that table.
 */
export function checkQuery(input: {
  budget: string;
  explains: readonly unknown[];
  limitMs: number;
  noSeqScanOn?: string;
}): BudgetResult {
  const problems: string[] = [];
  let value = Number.NaN;
  try {
    value = median(input.explains.map(executionTime));
  } catch (error) {
    problems.push(`no execution time (${(error as Error).message})`);
  }
  if (input.noSeqScanOn !== undefined) {
    const scans = input.explains.reduce(
      (n: number, plan) => n + countSeqScans(plan, input.noSeqScanOn as string),
      0,
    );
    if (scans > 0) problems.push(`sequential scan of ${input.noSeqScanOn} in the plan`);
  }
  const ok = problems.length === 0 && underLimit(value, input.limitMs);
  const scanNote =
    input.noSeqScanOn === undefined || problems.some((p) => p.startsWith("sequential"))
      ? ""
      : `, no seq scan of ${input.noSeqScanOn}`;
  return result(
    ok,
    input.budget,
    `${ms(value)} median execution of ${input.explains.length} runs (limit under ${ms(input.limitMs)})${scanNote}`,
    problems,
  );
}

/**
 * A trip query budget: the median `Execution Time` is under the limit, and every measured plan
 * reads `table` through an index whose first column is `trip_id` and holds no sequential scan of
 * `table`. `leadingColumns` maps each index name of `table` to its first column; an index scan on
 * any other index (or one not listed) does not count, and neither does a plan that also scans
 * the table sequentially.
 */
export function checkTripQuery(input: {
  budget: string;
  explains: readonly unknown[];
  limitMs: number;
  table: string;
  leadingColumns: Readonly<Record<string, string>>;
}): BudgetResult {
  const problems: string[] = [];
  let value = Number.NaN;
  try {
    value = median(input.explains.map(executionTime));
  } catch (error) {
    problems.push(`no execution time (${(error as Error).message})`);
  }
  const tripIndexes = new Set<string>();
  let withoutTripIndex = 0;
  let seqScans = 0;
  for (const plan of input.explains) {
    const used = indexScanNames(plan).filter((name) => input.leadingColumns[name] === "trip_id");
    for (const name of used) tripIndexes.add(name);
    if (used.length === 0) withoutTripIndex++;
    seqScans += countSeqScans(plan, input.table);
  }
  if (input.explains.length === 0 || withoutTripIndex > 0) {
    problems.push(`plan does not use an index on ${input.table} that starts with trip_id`);
  }
  if (seqScans > 0) problems.push(`sequential scan of ${input.table} in the plan`);
  const ok = problems.length === 0 && underLimit(value, input.limitMs);
  const planNote =
    problems.length === 0
      ? `, trip_id index ${[...tripIndexes].sort().join(", ")}, no seq scan`
      : "";
  return result(
    ok,
    input.budget,
    `${ms(value)} median execution of ${input.explains.length} runs (limit under ${ms(input.limitMs)})${planNote}`,
    problems,
  );
}

/**
 * The trip list query budget: the median `Execution Time` is under the limit, every measured plan
 * reads `trip_member` through an index whose first column is `user_id`, and no plan scans `trip`
 * or `trip_member` sequentially. `leadingColumns` maps each index name of `trip_member` to its
 * first column. A plan that fails a check fails the budget whatever its median.
 */
export function checkTripListQuery(input: {
  budget: string;
  explains: readonly unknown[];
  limitMs: number;
  leadingColumns: Readonly<Record<string, string>>;
}): BudgetResult {
  const problems: string[] = [];
  let value = Number.NaN;
  try {
    value = median(input.explains.map(executionTime));
  } catch (error) {
    problems.push(`no execution time (${(error as Error).message})`);
  }
  const userIndexes = new Set<string>();
  let withoutUserIndex = 0;
  const seqScans = { trip: 0, trip_member: 0 };
  for (const plan of input.explains) {
    const used = indexScanNames(plan).filter((name) => input.leadingColumns[name] === "user_id");
    for (const name of used) userIndexes.add(name);
    if (used.length === 0) withoutUserIndex++;
    seqScans.trip += countSeqScans(plan, "trip");
    seqScans.trip_member += countSeqScans(plan, "trip_member");
  }
  if (input.explains.length === 0 || withoutUserIndex > 0) {
    problems.push("plan does not use an index on trip_member that starts with user_id");
  }
  for (const table of ["trip", "trip_member"] as const) {
    if (seqScans[table] > 0) problems.push(`sequential scan of ${table} in the plan`);
  }
  const ok = problems.length === 0 && underLimit(value, input.limitMs);
  const planNote =
    problems.length === 0
      ? `, user_id index ${[...userIndexes].sort().join(", ")}, no seq scan`
      : "";
  return result(
    ok,
    input.budget,
    `${ms(value)} median execution of ${input.explains.length} runs (limit under ${ms(input.limitMs)})${planNote}`,
    problems,
  );
}

/** The printable report of a run: one line per result, a verdict line, and the exit code. */
export function summarize(results: readonly BudgetResult[]): { lines: string[]; exitCode: 0 | 1 } {
  const failed = results.filter((r) => !r.ok).length;
  const verdict =
    failed === 0
      ? `budgets: all ${results.length} passed`
      : `budgets: ${failed} of ${results.length} failed`;
  return { lines: [...results.map((r) => r.line), verdict], exitCode: failed === 0 ? 0 : 1 };
}

// ---------------------------------------------------------------------------------------------
// Handler time

/** The parts of a fetch `Response` the loop reads; the real `fetch` satisfies it. */
export interface MeasuredResponse {
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}

export type Fetcher = (
  url: string,
  init: { method?: string; headers: Record<string, string>; body?: string },
) => Promise<MeasuredResponse>;

export interface RouteRun {
  /** Status and body of the very first response (the first warm-up request). */
  firstStatus: number;
  firstBody: string;
  /** One entry per measured request, in order. */
  statuses: number[];
  /** `Server-Timing: app;dur=` of each measured response; NaN when the header is missing. */
  serverMs: number[];
  /** Client-side round trip of each measured request, for information only. */
  clientMs: number[];
}

/** A JSON POST body, sent with a fresh `Idempotency-Key` from `key(i)` for request `i`. */
export interface PostRequest {
  body: string;
  key: (i: number) => string;
}

/**
 * Sends `warmup` then `measured` requests one at a time: each request starts only after the
 * previous response body has been read in full. Warm-up responses are not measured. With `post`
 * every request is a JSON POST carrying its own `Idempotency-Key`; otherwise each is a GET.
 */
export async function runRoute(input: {
  fetch: Fetcher;
  url: string;
  headers: Record<string, string>;
  warmup: number;
  measured: number;
  clock?: () => number;
  post?: PostRequest;
}): Promise<RouteRun> {
  const clock = input.clock ?? (() => performance.now());
  const run: RouteRun = { firstStatus: 0, firstBody: "", statuses: [], serverMs: [], clientMs: [] };
  for (let i = 0; i < input.warmup + input.measured; i++) {
    const started = clock();
    const post = input.post;
    const response = await input.fetch(
      input.url,
      post === undefined
        ? { headers: input.headers }
        : {
            method: "POST",
            headers: {
              ...input.headers,
              "Content-Type": "application/json",
              "Idempotency-Key": post.key(i),
            },
            body: post.body,
          },
    );
    const body = await response.text();
    const elapsed = clock() - started;
    if (i === 0) {
      run.firstStatus = response.status;
      run.firstBody = body;
    }
    if (i < input.warmup) continue;
    run.statuses.push(response.status);
    run.serverMs.push(parseServerTiming(response.headers.get("Server-Timing")));
    run.clientMs.push(elapsed);
  }
  return run;
}

export type Route = "year" | "month" | "trip list" | "trip" | "trip write";

/** The budget name of each route's handler time. */
const ROUTE_LABELS: Record<Route, string> = {
  year: "year view",
  month: "month view",
  "trip list": "trip list",
  trip: "trip itinerary",
  "trip write": "trip write",
};

/** Why the first response of a route is not usable, or null when it is. */
export function firstResponseProblem(route: Route, status: number, body: string): string | null {
  if (status !== 200) return `first response was ${status}, not 200`;
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return "first response is not JSON";
  }
  if (route === "trip list") {
    const parsed = TripListResponse.safeParse(json);
    if (!parsed.success) return "first response does not parse with TripListResponse";
    return parsed.data.trips.length > 0 ? null : "first trip list response has no trip";
  }
  if (route === "trip") {
    const parsed = ItineraryResponse.safeParse(json);
    if (!parsed.success) return "first response does not parse with ItineraryResponse";
    if (parsed.data.stops.length === 0) return "first itinerary response has no stop";
    return parsed.data.legs.length > 0 ? null : "first itinerary response has no leg";
  }
  if (route === "trip write") {
    const parsed = TripWriteResponse.safeParse(json);
    return parsed.success ? null : "first response does not parse with TripWriteResponse";
  }
  if (route === "year") {
    const parsed = YearResponse.safeParse(json);
    if (!parsed.success) return "first response does not parse with YearResponse";
    const scored = parsed.data.destinations.some((d) => d.months.some((m) => m.score !== null));
    return scored ? null : "first year response has no scored month";
  }
  const parsed = MonthResponse.safeParse(json);
  if (!parsed.success) return "first response does not parse with MonthResponse";
  const priced = parsed.data.days.some((d) => d.preferred !== null || d.cheapest !== null);
  return priced ? null : "first month response has no priced day";
}

/**
 * The handler budget for one route: every measured response is a 200 carrying `Server-Timing`,
 * the first response parses with its contract schema and has data, and the p95 of the server
 * time is under the limit. Client-side p95 is printed for information only.
 */
export function checkHandler(input: {
  route: Route;
  run: RouteRun;
  limitMs: number;
}): BudgetResult {
  const { run } = input;
  const problems: string[] = [];
  const first = firstResponseProblem(input.route, run.firstStatus, run.firstBody);
  if (first !== null) problems.push(first);
  const bad = run.statuses.filter((s) => s !== 200).length;
  if (bad > 0) problems.push(`${bad} of ${run.statuses.length} measured responses were not 200`);
  const untimed = run.serverMs.filter((v) => !Number.isFinite(v)).length;
  if (untimed > 0) problems.push(`${untimed} responses had no Server-Timing app;dur`);
  if (run.serverMs.length === 0) problems.push("no measured responses");
  const p95 = run.serverMs.length === 0 || untimed > 0 ? Number.NaN : percentile(run.serverMs, 95);
  const clientP95 = run.clientMs.length === 0 ? Number.NaN : percentile(run.clientMs, 95);
  const ok = problems.length === 0 && underLimit(p95, input.limitMs);
  return result(
    ok,
    `handler time, ${ROUTE_LABELS[input.route]}`,
    `p95 ${ms(p95)} server time over ${run.serverMs.length} sequential requests (limit under ${ms(input.limitMs)}); client p95 ${ms(clientP95)}, information only`,
    problems,
  );
}

// ---------------------------------------------------------------------------------------------
// Process

/** `VmRSS` from the text of `/proc/<pid>/status`, in MB (kB / 1024). NaN when it is missing. */
export function rssMbFromStatus(status: string): number {
  const match = /^VmRSS:\s+([0-9]+)\s+kB$/m.exec(status);
  return match ? Number(match[1]) / 1024 : Number.NaN;
}

export function checkIdleMemory(input: { rssMb: number; limitMb: number }): BudgetResult {
  return result(
    underLimit(input.rssMb, input.limitMb),
    "idle memory",
    `RSS ${input.rssMb.toFixed(1)} MB 2 s after the first request (limit under ${input.limitMb} MB)`,
    [],
  );
}

export function checkColdStart(input: {
  runsMs: readonly number[];
  limitMs: number;
}): BudgetResult {
  const best = input.runsMs.length === 0 ? Number.NaN : Math.min(...input.runsMs);
  const runs = input.runsMs.map((v) => v.toFixed(0)).join(", ");
  return result(
    underLimit(best, input.limitMs),
    "cold start",
    `best ${ms(best)} of ${input.runsMs.length} runs [${runs}] spawn to first 200 from /healthz (limit under ${ms(input.limitMs)})`,
    [],
  );
}
