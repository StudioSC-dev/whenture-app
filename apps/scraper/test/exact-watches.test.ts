import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "playwright";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { MainDeps } from "../src/app.ts";
import type { Logger } from "../src/log.ts";
import { stubSource } from "../src/sources/stub/index.ts";
import type { CaptureTarget } from "../src/sources/types.ts";
import {
  type ExactDateWatch,
  ExactWatchesError,
  loadExactDateWatches,
} from "../src/watchlist/exact-dates.ts";
import { EXPECTED_CAPTURE_NAMES, EXPECTED_SOURCES, OVERLAY } from "./overlay.ts";

const EXAMPLE = fileURLToPath(new URL("../watchlist.example.json", import.meta.url));
const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "exact-watches-"));

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const valid: ExactDateWatch = {
  destination: "Hong Kong",
  origin: "MNL",
  airports: ["HKG"],
  departDate: "2030-03-06",
  returnDate: "2030-03-12",
  cabins: ["economy"],
  timesPerDay: 2,
  priority: 1,
};

function file(name: string, content: string): string {
  const path = join(dir, name);
  writeFileSync(path, content);
  return path;
}

function capturing(): { log: Logger; lines: { msg: string; fields?: Record<string, unknown> }[] } {
  const lines: { msg: string; fields?: Record<string, unknown> }[] = [];
  return {
    log: (msg, fields) => lines.push(fields === undefined ? { msg } : { msg, fields }),
    lines,
  };
}

function loadError(path: string): string {
  try {
    loadExactDateWatches(path, () => {});
  } catch (error) {
    expect(error).toBeInstanceOf(ExactWatchesError);
    return (error as Error).message;
  }
  throw new Error(`expected ${path} to be rejected`);
}

/** A `run` environment that is complete except for the watch file; the database is never reached. */
function runEnv(extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    DATABASE_URL: "postgres://scraper:x@127.0.0.1:1/whenture",
    BLOB_STORE: "fs",
    BLOB_FS_ROOT: join(dir, "raw"),
    SCRAPER_ID: "test-1",
    SCRAPER_MIN_HOST_FREE_MB: "1",
    SCRAPER_BROWSER_LIMIT_MB: "1200",
    SCRAPER_MAX_JOBS_PER_BROWSER: "20",
    SCRAPER_SOURCES: "stub",
    ...extra,
  };
  return env;
}

function runMode(env: Record<string, string>) {
  return spawnSync(process.execPath, [MAIN, "run"], { env, encoding: "utf8", timeout: 20_000 });
}

describe("the watch file", () => {
  it("loads a valid file and logs one line with the number of watches and the path", () => {
    const { log, lines } = capturing();
    const watches = loadExactDateWatches(EXAMPLE, log);
    expect(watches).toHaveLength(2);
    expect(lines).toEqual([
      { msg: "exact-date watches loaded", fields: { count: 2, file: EXAMPLE } },
    ]);
  });

  it("stops on a missing file, naming it", () => {
    const path = join(dir, "absent.json");
    expect(loadError(path)).toMatch(`cannot read ${path} (ENOENT)`);
  });

  it.skipIf(process.getuid?.() === 0)("stops on an unreadable file (mode 000), naming it", () => {
    const path = file("unreadable.json", JSON.stringify([valid]));
    chmodSync(path, 0o000);
    expect(loadError(path)).toMatch(`cannot read ${path} (EACCES)`);
  });

  it("stops on malformed JSON, naming the file", () => {
    const path = file("malformed.json", '[{"origin": "MNL",');
    expect(loadError(path)).toMatch(`${path} is not valid JSON`);
  });

  it("stops on a field that fails validation, naming the file and the field", () => {
    const badDate = file(
      "bad-date.json",
      JSON.stringify([valid, { ...valid, departDate: "2030-02-30" }]),
    );
    expect(loadError(badDate)).toMatch(
      new RegExp(`${badDate} has an invalid watch: \\[1\\]\\.departDate: `),
    );
    const badCabin = file("bad-cabin.json", JSON.stringify([{ ...valid, cabins: ["coach"] }]));
    expect(loadError(badCabin)).toMatch(/\[0\]\.cabins\[0\]: /);
    const extra = file("extra-field.json", JSON.stringify([{ ...valid, note: "x" }]));
    expect(loadError(extra)).toMatch(/\[0\]: .*note/);
    const notArray = file("object.json", JSON.stringify(valid));
    expect(loadError(notArray)).toMatch(/\(file\): /);
    const backwards = file(
      "backwards.json",
      JSON.stringify([{ ...valid, departDate: "2030-03-12", returnDate: "2030-03-06" }]),
    );
    expect(loadError(backwards)).toMatch(/\[0\]\.returnDate: must not be before departDate/);
  });
});

describe("run mode startup", () => {
  it("stops with a non-zero exit naming SCRAPER_EXACT_WATCHES_FILE when it is unset", () => {
    const result = runMode(runEnv({}));
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/SCRAPER_EXACT_WATCHES_FILE: missing/);
    expect(result.stdout).not.toMatch(/scraper starting/);
  });

  it("stops with a non-zero exit naming the file before anything is scheduled", () => {
    const missing = join(dir, "not-there.json");
    const result = runMode(runEnv({ SCRAPER_EXACT_WATCHES_FILE: missing }));
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(`cannot read ${missing}`);
    expect(result.stdout).not.toMatch(/scraper starting/);
  });
});

describe("capture mode", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.doUnmock("../src/watchlist/exact-dates.ts");
    vi.doUnmock("../src/sources/extra.ts");
    vi.restoreAllMocks();
    vi.resetModules();
  });

  const query = { from: "MNL", to: "HKG", depart: "2030-03-06" };

  function argv(cliName: string): string[] {
    return ["capture", cliName, "--from", query.from, "--to", query.to, "--depart", query.depart];
  }

  /** A page that records nothing: the registered `run` is mocked, so nothing drives it. */
  function fakePage() {
    const page = { on: vi.fn(), off: vi.fn() } as unknown as Page;
    const close = vi.fn(async () => {});
    return { page, close, openPage: vi.fn(async () => ({ page, close })) };
  }

  /**
   * Loads `main` and its registry fresh, with SCRAPER_EXACT_WATCHES_FILE unset, the watch loader
   * spied on and the store on a temporary folder.
   */
  async function load() {
    vi.stubEnv("SCRAPER_EXACT_WATCHES_FILE", undefined);
    vi.stubEnv("BLOB_STORE", "fs");
    vi.stubEnv("BLOB_FS_ROOT", join(dir, "capture"));
    const loader = vi.fn();
    vi.doMock("../src/watchlist/exact-dates.ts", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../src/watchlist/exact-dates.ts")>()),
      loadExactDateWatches: loader,
    }));
    const { main } = await import("../src/app.ts");
    const registry = await import("../src/sources/registry.ts");
    return { main, registry, loader };
  }

  async function run(
    main: (argv: readonly string[], deps: MainDeps) => Promise<number>,
    args: string[],
    deps: MainDeps,
  ) {
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((m: unknown) => {
      errors.push(String(m));
    });
    vi.spyOn(console, "log").mockImplementation(() => {});
    const code = await main(args, deps);
    return { code, stderr: errors.join("\n") };
  }

  it("the registry holds exactly the sources this tree should have", async () => {
    const { registry } = await load();
    expect(registry.registeredSources()).toEqual(EXPECTED_SOURCES);
    expect(registry.captureCliNames()).toEqual(EXPECTED_CAPTURE_NAMES);
  });

  it.skipIf(OVERLAY)(
    "public tree: without the watch file reaches source resolution and rejects google-flights",
    async () => {
      const { main, loader } = await load();
      const fake = fakePage();
      const { code, stderr } = await run(main, argv("google-flights"), { openPage: fake.openPage });
      expect(code).toBe(2);
      expect(stderr).toMatch(/unknown source "google-flights"/);
      expect(stderr).not.toMatch(/SCRAPER_EXACT_WATCHES_FILE/);
      expect(loader).not.toHaveBeenCalled();
      expect(fake.openPage).not.toHaveBeenCalled();
    },
  );

  it.skipIf(OVERLAY)(
    "public tree: without the watch file runs a registered capture target on the page",
    async () => {
      const capture: CaptureTarget = {
        source: "booking",
        startUrl: () => "https://booking.invalid/",
        run: vi.fn(async () => {}),
      };
      vi.doMock("../src/sources/extra.ts", () => ({
        extraSources: [{ source: { ...stubSource, id: "booking" }, capture }],
      }));
      const { main, loader } = await load();
      const fake = fakePage();
      const { code, stderr } = await run(main, argv("booking"), { openPage: fake.openPage });
      expect(stderr).not.toMatch(/SCRAPER_EXACT_WATCHES_FILE/);
      expect(code).toBe(0);
      expect(loader).not.toHaveBeenCalled();
      expect(capture.run).toHaveBeenCalledTimes(1);
      expect(vi.mocked(capture.run).mock.calls[0]?.[0]).toBe(fake.page);
      expect(vi.mocked(capture.run).mock.calls[0]?.[1]).toMatchObject(query);
      expect(fake.close).toHaveBeenCalledTimes(1);
    },
  );

  it.runIf(OVERLAY)(
    "overlay tree: without the watch file runs the registered Google Flights steps on the page",
    async () => {
      const { main, registry, loader } = await load();
      const target = registry.getCaptureTarget("google_flights");
      expect(target?.source).toBe("google_flights");
      if (target === undefined) return;
      const steps = vi.spyOn(target, "run").mockResolvedValue(undefined);
      const fake = fakePage();
      const { code, stderr } = await run(main, argv("google-flights"), { openPage: fake.openPage });
      expect(stderr).not.toMatch(/SCRAPER_EXACT_WATCHES_FILE/);
      expect(code).toBe(0);
      expect(loader).not.toHaveBeenCalled();
      expect(steps).toHaveBeenCalledTimes(1);
      expect(steps.mock.calls[0]?.[0]).toBe(fake.page);
      expect(steps.mock.calls[0]?.[1]).toMatchObject(query);
      expect(fake.close).toHaveBeenCalledTimes(1);
    },
  );
});
