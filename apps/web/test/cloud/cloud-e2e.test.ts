import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { gzipSync } from "node:zlib";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { API_NAVIGATION_DENYLIST } from "@whenture/config/api-paths";
import { afterAll, beforeAll, describe, expect, inject, test } from "vitest";
import {
  SIGN_IN_TRAVELERS,
  STRANGER,
  TRIP_PAIRS,
  type TripPair,
} from "../../e2e-cloud/trip-travelers.ts";
import { listFiles, read } from "../helpers/files.ts";
import {
  ALLOWANCE_BYTES,
  BASE_BYTES,
  FIRST_VIEW_FONTS,
  firstPaintInventory,
  firstPaintReport,
  fontName,
  referencedFonts,
  totalBytes,
} from "../helpers/first-paint.ts";
import { startTestIssuer, type TestIssuer, type TestTraveler } from "../helpers/oidc-issuer.ts";
import { repoRoot, webRoot } from "../helpers/paths.ts";

/*
 * The cloud build end to end: a throwaway Postgres 18 set up with the committed migrations and
 * role SQL, a local OpenID Connect issuer (test/helpers/oidc-issuer.ts), two cloud builds of the
 * web app (one without WHENTURE_ENV, one with WHENTURE_ENV=dev) and the API under the cloud
 * profile serving each build on one origin. The Playwright scenarios in e2e-cloud/ then run
 * against them (the trip screen, sign-in and the service worker). Everything started here is stopped and removed afterwards.
 */

const CLIENT_ID = "whenture-web-test";
/** Holds characters that form encoding changes, so a secret sent as it is would be refused. */
const CLIENT_SECRET = "cloud-e2e/secret+with: 50%";
/** Every worker's trip travelers, flat. */
const TRIP_TRAVELERS: TestTraveler[] = TRIP_PAIRS.flatMap(({ everyday, fresh }) => [
  everyday,
  fresh,
]);
const apiDir = join(repoRoot, "apps/api");

/** Runs a command to completion without blocking the event loop (the issuer serves meanwhile). */
function run(
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; inherit?: boolean },
): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: options.inherit ? "inherit" : ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout?.on("data", (chunk) => {
      output += chunk;
    });
    child.stderr?.on("data", (chunk) => {
      output += chunk;
    });
    child.once("error", reject);
    child.once("exit", (code) => resolve({ code, output }));
  });
}

/** The environment without anything that would change how the API or a build is configured. */
function cleanEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (/^(API_|OIDC_|FEATURE_|FILES_|WEB_|VITE_|E2E_|CLOUD_)/.test(name)) delete env[name];
    if (["WHENTURE_PROFILE", "WHENTURE_ENV", "NODE_ENV", "OWNER_DATABASE_URL"].includes(name)) {
      delete env[name];
    }
  }
  return env;
}

async function buildCloud(outDir: string, extra: NodeJS.ProcessEnv) {
  const result = await run(
    "pnpm",
    ["exec", "vite", "build", "--outDir", outDir, "--emptyOutDir", "--logLevel", "error"],
    {
      cwd: webRoot,
      env: {
        ...cleanEnv(),
        NODE_ENV: "production",
        WHENTURE_PROFILE: "cloud",
        ...extra,
      },
    },
  );
  expect(result.code, result.output).toBe(0);
}

interface StartedApi {
  child: ChildProcess;
  origin: string;
  /** Everything it has printed. */
  output(): string;
}

/** A port nothing listens on. The API must know its own origin before it starts. */
async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() =>
        address !== null && typeof address === "object"
          ? resolve(address.port)
          : reject(new Error("no free port")),
      );
    });
  });
}

/** The API from source under the cloud profile, serving `webRoot`; resolves once it listens. */
async function startCloudApi(
  databaseUrl: string,
  issuer: string,
  root: string,
  filesRoot: string,
): Promise<StartedApi> {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ["src/main.ts"], {
    cwd: apiDir,
    env: {
      ...cleanEnv(),
      WHENTURE_PROFILE: "cloud",
      WEB_ROOT: root,
      API_DATABASE_URL: databaseUrl,
      API_PORT: String(port),
      APP_ORIGIN: origin,
      OIDC_CLIENT_ID: CLIENT_ID,
      OIDC_CLIENT_SECRET: CLIENT_SECRET,
      OIDC_ISSUER: issuer,
      OIDC_AUDIENCE: CLIENT_ID,
      OIDC_JWKS_URL: `${issuer}/jwks.json`,
      FILES_STORE: "fs",
      FILES_FS_ROOT: filesRoot,
      // The made-up flights, with caps the scenarios never reach.
      FLIGHTS_PROVIDER: "fake",
      FLIGHT_LOOKUPS_SOFT_DAILY: "10000",
      FLIGHT_LOOKUPS_HARD_WEEKLY: "10000",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stderr?.on("data", (chunk) => {
    output += chunk;
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`API did not listen: ${output}`)), 30_000);
    createInterface({ input: child.stdout as NodeJS.ReadableStream }).on("line", (line) => {
      output += `${line}\n`;
      if (!line.includes('"msg":"listening"')) return;
      clearTimeout(timer);
      resolve();
    });
    child.once("exit", () => {
      clearTimeout(timer);
      reject(new Error(`API exited before listening: ${output}`));
    });
  });
  return { child, origin, output: () => output };
}

let container: StartedPostgreSqlContainer | undefined;
let issuer: TestIssuer | undefined;
let scratch: string | undefined;
const apis: StartedApi[] = [];
let cloudDir = "";
let cloudDevDir = "";
let app: StartedApi;
let devApp: StartedApi;
/** Each traveler's `app_user` id, by issuer subject. */
const userIds = new Map<string, string>();

async function psql(sql: string): Promise<string> {
  if (!container) throw new Error("no database");
  const result = await container.exec([
    "psql",
    "-U",
    "whenture_owner",
    "-d",
    "whenture",
    "-v",
    "ON_ERROR_STOP=1",
    "-tAc",
    sql,
  ]);
  expect(result.exitCode, result.output).toBe(0);
  return result.output.trim();
}

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), "whenture-cloud-e2e-"));
  cloudDir = join(scratch, "web-cloud");
  cloudDevDir = join(scratch, "web-cloud-dev");

  const ownerPassword = randomBytes(12).toString("hex");
  const apiPassword = randomBytes(12).toString("hex");
  container = await new PostgreSqlContainer("postgres:18")
    .withDatabase("whenture")
    .withUsername("whenture_owner")
    .withPassword(ownerPassword)
    .start();
  const host = container.getHost() === "localhost" ? "127.0.0.1" : container.getHost();
  const port = container.getPort();
  const ownerUrl = `postgres://whenture_owner:${ownerPassword}@${host}:${port}/whenture`;
  for (const script of ["db:migrate", "db:roles"]) {
    const result = await run("pnpm", [script], {
      cwd: repoRoot,
      env: { ...cleanEnv(), OWNER_DATABASE_URL: ownerUrl },
    });
    expect(result.code, result.output).toBe(0);
  }

  issuer = await startTestIssuer({
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    travelers: [...SIGN_IN_TRAVELERS, ...TRIP_TRAVELERS, STRANGER],
  });
  // The API login, a member of whenture_api through the committed role SQL, and the travelers.
  await psql(`CREATE ROLE api_cloud_e2e LOGIN PASSWORD '${apiPassword}' IN ROLE whenture_api`);
  for (const traveler of [...SIGN_IN_TRAVELERS, ...TRIP_TRAVELERS]) {
    userIds.set(
      traveler.subject,
      await psql(`WITH u AS (INSERT INTO app.app_user DEFAULT VALUES RETURNING id),
        i AS (INSERT INTO app.user_identity (user_id, issuer, subject)
              SELECT id, '${issuer.url}', '${traveler.subject}' FROM u)
        SELECT id FROM u`),
    );
  }

  await buildCloud(cloudDir, {});
  await buildCloud(cloudDevDir, { WHENTURE_ENV: "dev" });

  const apiUrl = `postgres://api_cloud_e2e:${apiPassword}@${host}:${port}/whenture`;
  const filesRoot = join(scratch, "files");
  app = await startCloudApi(apiUrl, issuer.url, cloudDir, filesRoot);
  apis.push(app);
  devApp = await startCloudApi(apiUrl, issuer.url, cloudDevDir, filesRoot);
  apis.push(devApp);
  issuer.allowOrigin(app.origin);
  issuer.allowOrigin(devApp.origin);
}, 300_000);

afterAll(async () => {
  for (const api of apis) api.child.kill("SIGTERM");
  await issuer?.close();
  await container?.stop();
  if (scratch) await rm(scratch, { recursive: true, force: true });
}, 60_000);

/** A traveler as the scenarios read them. */
function withUserId(traveler: TestTraveler) {
  return { ...traveler, userId: userIds.get(traveler.subject) };
}

/** The pairs as the trip scenarios read them: the list's index is the worker's slot. */
function pairsWithUserIds(pairs: TripPair<TestTraveler>[]) {
  return pairs.map(({ everyday, fresh }) => ({
    everyday: withUserId(everyday),
    fresh: withUserId(fresh),
  }));
}

/** Every text file of a build, joined. */
function bundleText(dir: string): string {
  return listFiles(dir)
    .filter((file) => /\.(js|html|css|webmanifest|json)$/.test(file))
    .map(read)
    .join("\n");
}

/** A line of the airport table (docs/adr/0006-airport-table.md), as it is built. */
const AIRPORT_MARKER = "MNL|Ninoy Aquino International Airport|Manila|PH|Asia/Manila";
const PRICE_MARKERS = [
  "/v1/year",
  "/v1/destinations/",
  "/destinations/$destinationId/month",
  "places-home",
];
/** The trip routes and API paths, and text from each trip screen and each trip module. */
const TRIP_MARKERS = [
  "/trips/new",
  "/trips/$tripId",
  "/v1/trips",
  "Your trips",
  "No dates yet",
  "Create trip",
  "Choose a time zone",
  "Trip not found",
  "No day yet",
  "Add stop",
  "Out of time order",
  "You can't undo this",
  "We can't tell if this was saved",
  "/trips/$tripId/edit",
  "Edit trip",
  "The old and new dates together cover",
  "days you are removing",
  "/trips/$tripId/bookings",
  "/trips/$tripId/bookings/new",
  "/trips/$tripId/bookings/$bookingId/edit",
  "Booking not found",
  "No bookings yet",
  "Not confirmed yet",
  "Outside your trip dates",
  "Whenture never books or pays",
  "Planned stops this booking covers",
  "Nothing is cancelled with the provider",
  "must be after the check-in day",
  "Choose its planned stops again",
  "Restored what you typed",
  "You were adding",
  "Discarded what you typed",
  "whenture.drafts",
  "/booking/new/",
  "Everyone on this trip can open these files",
  "Add this file?",
  "Files can't be added right now",
  "This file can't be opened right now",
  "Share or save",
  "Look up flight",
  AIRPORT_MARKER,
  "/trips/$tripId/prep",
  "/trips/$tripId/costs",
  "when-later",
  "prep-later",
  "costs-later",
  "places-cloud",
  "Trip sections",
  "New trip",
];

/** Each `.js` or `.html` file of a build that holds a marker, as `<file>: <marker>`. */
function filesWithMarkers(dir: string, markers: readonly string[]): string[] {
  return listFiles(dir)
    .filter((file) => /\.(js|html)$/.test(file))
    .flatMap((file) => {
      const text = read(file);
      return markers
        .filter((marker) => text.includes(marker))
        .map((marker) => `${file}: ${marker}`);
    });
}

describe("cloud profile has no price surface: the web build", () => {
  test("the cloud bundles contain no price route, price request or price screen", () => {
    for (const dir of [cloudDir, cloudDevDir]) {
      const text = bundleText(dir);
      expect(text).toContain("No trips yet");
      for (const marker of TRIP_MARKERS) expect(text, `${dir}: ${marker}`).toContain(marker);
      for (const marker of PRICE_MARKERS) expect(text, `${dir}: ${marker}`).not.toContain(marker);
    }
  });

  test("home profile unchanged: the default build still has the price screens and no server sign-in", () => {
    const text = bundleText(inject("buildDir"));
    for (const marker of PRICE_MARKERS) expect(text, marker).toContain(marker);
    expect(text).not.toContain("No trips yet");
    expect(text).not.toContain("Continue to sign-in");
    expect(text).not.toContain("Opening Whenture");
  });

  test("home profile unchanged: no file of the default build has a trip route or trip screen text", () => {
    const files = listFiles(inject("buildDir")).filter((file) => /\.(js|html)$/.test(file));
    expect(files.some((file) => file.endsWith(".js"))).toBe(true);
    expect(filesWithMarkers(inject("buildDir"), TRIP_MARKERS)).toEqual([]);
    // Whatever its type, no file holds a line of the airport table or the flight lookup.
    for (const file of listFiles(inject("buildDir"))) {
      expect(readFileSync(file).includes(AIRPORT_MARKER), file).toBe(false);
      expect(readFileSync(file).includes("Look up flight"), file).toBe(false);
    }
  });

  test("a marker in any emitted chunk of a made-up build is found", async () => {
    const { mkdir, writeFile } = await import("node:fs/promises");
    const dir = await mkdtemp(join(tmpdir(), "whenture-markers-"));
    try {
      await mkdir(join(dir, "assets/deep"), { recursive: true });
      await writeFile(
        join(dir, "index.html"),
        '<script type="module" src="/assets/index.js"></script>',
      );
      await writeFile(join(dir, "assets/index.js"), 'import "./deep/chunk.js";');
      await writeFile(join(dir, "assets/deep/chunk.js"), 'export const page = "prep-later";');
      await writeFile(join(dir, "assets/deep/style.css"), '.x { content: "when-later" }');
      expect(filesWithMarkers(dir, TRIP_MARKERS)).toEqual([
        `${join(dir, "assets/deep/chunk.js")}: prep-later`,
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("the cloud worker leaves every API path to the API; the home worker keeps its original rule", () => {
    for (const dir of [cloudDir, cloudDevDir]) {
      const sw = read(join(dir, "sw.js"));
      expect(sw, dir).toContain(`{denylist:[${String(API_NAVIGATION_DENYLIST)}]}`);
      expect(sw, dir).toContain('createHandlerBoundToURL("index.html")');
    }
    expect(read(join(inject("buildDir"), "sw.js"))).toContain("{denylist:[/^\\/v1\\//]}");
  });

  test("the bearer paste is compiled only into the cloud build made with WHENTURE_ENV=dev", () => {
    expect(bundleText(cloudDir)).not.toContain("Bearer token");
    expect(bundleText(cloudDevDir)).toContain("Bearer token");
  });

  test("the airport table is one file, outside the entry file, the preloads and the precache list", () => {
    for (const dir of [cloudDir, cloudDevDir]) {
      const table = airportFile(dir);
      expect(table, dir).toMatch(/\/assets\/airport-table-[^/]+\.js$/);
      expect(read(table), dir).toContain("Copyright (c) 2014 mwgg");
      const html = read(join(dir, "index.html"));
      const entry = /<script[^>]+src="\/(assets\/[^"]+\.js)"/.exec(html)?.[1];
      expect(entry, dir).toBeDefined();
      const reached = staticImports(join(dir, entry ?? ""));
      expect(reached.size, dir).toBeGreaterThan(0);
      expect([...reached], dir).not.toContain(table);
      expect(html, dir).not.toContain(basename(table));
      expect(read(join(dir, "sw.js")), dir).not.toContain(basename(table));
    }
  });

  test("the airport table is at most 150,000 bytes gzipped", () => {
    for (const dir of [cloudDir, cloudDevDir]) {
      const size = gzipSync(readFileSync(airportFile(dir)), { level: 9 }).length;
      expect(size, dir).toBeLessThanOrEqual(150_000);
    }
  });

  test("each cloud build's first-paint assets stay within base plus 160,000 bytes", () => {
    expect(ALLOWANCE_BYTES).toBe(160_000);
    for (const [build, dir] of [
      ["cloud", cloudDir],
      ["cloud-dev", cloudDevDir],
    ] as const) {
      for (const [state, fonts] of Object.entries(FIRST_VIEW_FONTS[build])) {
        const inventory = firstPaintInventory(dir, fonts);
        const report = firstPaintReport(build, state, dir, inventory);
        console.log(report);
        expect(totalBytes(inventory), report).toBeLessThanOrEqual(
          BASE_BYTES[build] + ALLOWANCE_BYTES,
        );
      }
    }
  });

  test("the built CSS of each build declares exactly the approved faces from its own origin", () => {
    for (const dir of [inject("buildDir"), cloudDir, cloudDevDir]) {
      const css = builtCss(dir);
      expectApprovedFaces(css, dir);

      // A missing face, and a face that repeats another's source, both fail
      const [first = "", second = ""] = css.match(/@font-face\s*\{[^}]*\}/g) ?? [];
      expect(() => expectApprovedFaces(css.replace(first, ""), dir)).toThrow();
      const source = (face: string) => /url\([^)]*\)/.exec(face)?.[0] ?? "";
      const repeated = css.replace(second, second.replace(source(second), source(first)));
      expect(repeated).not.toBe(css);
      expect(() => expectApprovedFaces(repeated, dir)).toThrow();
      const elsewhere = css.replace(source(first), "url(https://fonts.example/a.woff2)");
      expect(() => expectApprovedFaces(elsewhere, dir)).toThrow();
    }
  });

  test("each cloud build's precache holds exactly the Plex woff2 files, no woff and not the airport table", () => {
    for (const dir of [cloudDir, cloudDevDir]) {
      const entries = precacheEntries(read(join(dir, "sw.js")));
      expectPlexPrecache(entries);
      const fonts = entries.filter((url) => url.endsWith(".woff2"));
      expect([...fonts].sort(), dir).toEqual(referencedFonts(dir));

      // A missing file, a repeated file, a woff and the airport table all fail
      const [first = ""] = fonts;
      expect(() => expectPlexPrecache(entries.filter((url) => url !== first))).toThrow();
      expect(() => expectPlexPrecache([...entries, first])).toThrow();
      expect(() => expectPlexPrecache([...entries, first.replace("woff2", "woff")])).toThrow();
      expect(() => expectPlexPrecache([...entries, "assets/airport-table-x.js"])).toThrow();
    }
  });
});

/** Fontsource's ranges for the two files of each weight (its 400.css, 500.css and 600.css). */
const FACE_RANGES = {
  latin:
    "U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD",
  "latin-ext":
    "U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C0,U+2113,U+2C60-2C7F,U+A720-A7FF",
};
/** The six faces of IBM Plex Sans, in the stylesheet's order. */
const FACES = [400, 500, 600].flatMap((weight) =>
  (["latin-ext", "latin"] as const).map((subset) => ({
    weight: String(weight),
    style: "normal",
    file: `ibm-plex-sans-${subset}-${weight}-normal`,
    range: rangeBounds(FACE_RANGES[subset]),
  })),
);

/** `U+0-FF`, `U+00??` and `U+131` as first and last code points, so a minified range compares. */
function rangeBounds(range: string): string[] {
  return range.split(",").map((part) => {
    const [first = "", last] = part.trim().replace(/^u\+/i, "").split("-");
    const bound = (text: string, filler: string) =>
      Number.parseInt(text.replaceAll("?", filler), 16);
    return `${bound(first, "0")}-${bound(last ?? first, "F")}`;
  });
}

/** Every built stylesheet of a build, without comments. */
function builtCss(dir: string): string {
  return listFiles(dir)
    .filter((file) => file.endsWith(".css"))
    .map((file) => read(file).replace(/\/\*[\s\S]*?\*\//g, ""))
    .join("\n");
}

/** Checks the faces a stylesheet declares; its sources are looked up in the build at `dir`. */
function expectApprovedFaces(css: string, dir: string): void {
  const loads = [...css.matchAll(/(?:url\(\s*|@import\s*)["']?([^"')\s]+)/g)].map(
    (m) => m[1] ?? "",
  );
  expect(loads.filter((url) => /^(?:[a-z]+:)?\/\//i.test(url))).toEqual([]);
  expect(css).not.toMatch(/\.woff\b/);

  const sources: string[] = [];
  const faces = [...css.matchAll(/@font-face\s*\{([^}]*)\}/g)].map(([, body = ""]) => {
    const value = (name: string) =>
      new RegExp(`(?:^|;)\\s*${name}\\s*:\\s*([^;]+)`).exec(body)?.[1]?.trim() ?? "";
    expect(value("font-family").replaceAll(/["']/g, "")).toBe("IBM Plex Sans");
    const src = /^url\(["']?(\/assets\/[^"')]+\.woff2)["']?\)\s*format\(["']?woff2["']?\)$/.exec(
      value("src"),
    )?.[1];
    if (!src) throw new Error(`a face has another source: ${value("src")}`);
    sources.push(src);
    const file = fontName(src);
    const installed = join(
      webRoot,
      "node_modules/@fontsource/ibm-plex-sans/files",
      `${file}.woff2`,
    );
    expect(readFileSync(join(dir, src)).equals(readFileSync(installed)), src).toBe(true);
    return {
      weight: value("font-weight"),
      style: value("font-style"),
      file,
      range: rangeBounds(value("unicode-range")),
    };
  });
  expect(faces).toEqual(FACES);
  expect(new Set(sources).size).toBe(sources.length);
}

/** The entries of a worker's precache list, repeats included. */
function precacheEntries(sw: string): string[] {
  const list = /precacheAndRoute\(\[([\s\S]*?)\]\s*,/.exec(sw)?.[1];
  if (list === undefined) throw new Error("the worker has no precache list");
  return [...list.matchAll(/\burl"?\s*:\s*"([^"]+)"/g)].map((match) => match[1] ?? "");
}

/** Checks a worker's precache list: the six Plex files once each, no other font, no airports. */
function expectPlexPrecache(entries: string[]): void {
  const fonts = entries.filter((url) => /\.(?:woff2?|ttf|otf)$/.test(url));
  expect(fonts.map(fontName).sort()).toEqual(FACES.map(({ file }) => file).sort());
  expect(entries.filter((url) => url.includes("airport-table"))).toEqual([]);
}

/** The one file of a build that holds the airport table. */
function airportFile(dir: string): string {
  const files = listFiles(dir).filter((file) => readFileSync(file).includes(AIRPORT_MARKER));
  expect(files, dir).toHaveLength(1);
  return files[0] ?? "";
}

/** A JavaScript file and every file it reaches through static imports and re-exports. */
function staticImports(file: string, reached = new Set<string>()): Set<string> {
  if (reached.has(file)) return reached;
  reached.add(file);
  const text = read(file);
  for (const [, path] of text.matchAll(
    /\b(?:import|export)\s*(?:[^"'`()]*?\bfrom\s*)?["'`](\.{1,2}\/[^"'`]+)["'`]/g,
  )) {
    if (path) staticImports(join(dirname(file), path), reached);
  }
  return reached;
}

describe("cloud Playwright scenarios", () => {
  test("cloud price screens are unavailable, signed-in empty trip screen and installed app sign-in pass", async () => {
    if (!issuer || !scratch) throw new Error("setup did not finish");
    const result = await run(
      "pnpm",
      ["exec", "playwright", "test", "-c", "playwright.cloud.config.ts"],
      {
        cwd: webRoot,
        inherit: true,
        env: {
          ...cleanEnv(),
          CLOUD_APP_URL: app.origin,
          CLOUD_DEV_APP_URL: devApp.origin,
          CLOUD_ISSUER_URL: issuer.url,
          CLOUD_CLIENT_ID: CLIENT_ID,
          CLOUD_TRAVELERS: JSON.stringify(SIGN_IN_TRAVELERS.map(withUserId)),
          CLOUD_TRIP_TRAVELERS: JSON.stringify(pairsWithUserIds(TRIP_PAIRS)),
          CLOUD_STRANGER: STRANGER.name,
          CLOUD_E2E_OUTPUT: join(scratch, "playwright"),
        },
      },
    );
    expect(result.code).toBe(0);
    // What the real API and the real adapter printed across all of it.
    const printed = app.output() + devApp.output();
    expect(printed).toContain('"route":"/v1/auth/callback"');
    const secrets = [CLIENT_SECRET, encodeURIComponent(CLIENT_SECRET), STRANGER.subject];
    for (const { subject, email } of [...SIGN_IN_TRAVELERS, ...TRIP_TRAVELERS])
      secrets.push(subject, email);
    for (const secret of secrets) expect(printed).not.toContain(secret);
    expect(printed).not.toMatch(/code=|state=|__Host-/);
  }, 900_000);
});
