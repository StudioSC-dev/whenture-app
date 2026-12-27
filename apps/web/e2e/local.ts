import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { PostgreSqlContainer } from "@testcontainers/postgresql";

/*
 * Local end-to-end run: starts a throwaway Postgres 18 (Testcontainers), migrates, gives roles,
 * seeds the watchlist and mock prices, provisions the api_dev login, builds and starts the API,
 * mints a bearer, builds the web app and runs the Playwright suite. The CI `web` job does the
 * same steps in YAML. Extra arguments go to `playwright test`.
 */

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const SUBJECT = "web-e2e";

function pnpm(args: string[], env: NodeJS.ProcessEnv, capture = false): string {
  const out = execFileSync("pnpm", args, {
    cwd: repoRoot,
    env,
    stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit",
    encoding: "utf8",
  });
  return capture ? out.trim() : "";
}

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

async function waitForHealth(url: string): Promise<void> {
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`${url} did not become healthy`);
}

const ownerPassword = randomBytes(12).toString("hex");
const apiPassword = randomBytes(12).toString("hex");
const container = await new PostgreSqlContainer("postgres:18")
  .withDatabase("whenture")
  .withUsername("whenture_owner")
  .withPassword(ownerPassword)
  .start();
let api: ChildProcess | undefined;
let exitCode = 1;
try {
  const host = container.getHost() === "localhost" ? "127.0.0.1" : container.getHost();
  const port = container.getPort();
  const apiPort = await freePort();
  const dev: NodeJS.ProcessEnv = {
    ...process.env,
    WHENTURE_ENV: "dev",
    OWNER_DATABASE_URL: `postgres://whenture_owner:${ownerPassword}@${host}:${port}/whenture`,
    API_DEV_PASSWORD: apiPassword,
  };
  for (const script of ["db:migrate", "db:roles", "db:seed", "db:seed-mock"]) pnpm([script], dev);
  pnpm(["db:dev-api", "--subject", SUBJECT], dev);
  pnpm(["--filter", "@whenture/api", "dev:keys"], dev);
  pnpm(["--filter", "@whenture/api", "build"], dev);
  pnpm(["--filter", "@whenture/web", "build"], dev);

  api = spawn(process.execPath, ["apps/api/dist/main.js"], {
    cwd: repoRoot,
    stdio: "inherit",
    env: {
      ...process.env,
      API_DATABASE_URL: `postgres://api_dev:${apiPassword}@${host}:${port}/whenture`,
      API_PORT: String(apiPort),
      OIDC_ISSUER: "https://dev.whenture.local",
      OIDC_AUDIENCE: "whenture-api",
      OIDC_JWKS_FILE: `${repoRoot}apps/api/.dev/jwks.json`,
      LOG_LEVEL: "warn",
      // The made-up flights, with caps the scenarios never reach.
      FLIGHTS_PROVIDER: "fake",
      FLIGHT_LOOKUPS_SOFT_DAILY: "10000",
      FLIGHT_LOOKUPS_HARD_WEEKLY: "10000",
    },
  });
  await waitForHealth(`http://127.0.0.1:${apiPort}/healthz`);
  const bearer = pnpm(
    ["--silent", "--filter", "@whenture/api", "dev:token", "--sub", SUBJECT, "--ttl", "1h"],
    dev,
    true,
  );

  const result = spawnSync(
    "pnpm",
    ["--filter", "@whenture/web", "test:e2e", ...process.argv.slice(2)],
    {
      cwd: repoRoot,
      stdio: "inherit",
      env: {
        ...process.env,
        E2E_BEARER: bearer,
        WEB_API_PROXY_TARGET: `http://127.0.0.1:${apiPort}`,
      },
    },
  );
  exitCode = result.status ?? 1;
} finally {
  api?.kill("SIGTERM");
  await container.stop();
}
process.exit(exitCode);
