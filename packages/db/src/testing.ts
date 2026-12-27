import { randomBytes } from "node:crypto";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { applyMigrations, applyRoles, ownerClient } from "./setup.ts";

/** Connection URLs for a throwaway database; plain strings, so Vitest's `provide` can pass them. */
export type TestDatabaseUrls = {
  /** The owner (superuser in the container): migrations, fixtures, cleanup. */
  ownerUrl: string;
  /** A login user in whenture_scraper. */
  scraperUrl: string;
  /** A login user in whenture_analytics. */
  analyticsUrl: string;
};

/** The URLs above plus a login user in whenture_api. */
export type ApiTestDatabaseUrls = TestDatabaseUrls & {
  apiUrl: string;
};

export type TestDatabase = ApiTestDatabaseUrls & {
  /** Stops and removes the container. */
  stop(): Promise<void>;
};

export type StartTestDatabaseOptions = {
  /** @default "postgres:18" */
  image?: string;
};

const password = () => randomBytes(12).toString("hex");

function withLogin(url: string, user: string, pass: string): string {
  const u = new URL(url);
  u.username = user;
  u.password = pass;
  return u.toString();
}

/**
 * Starts a Postgres 18 container with the Whenture database fully set up, the same way
 * `pnpm db:migrate` then `pnpm db:roles` do: migrations, partitions, roles. Adds one login user
 * each for the scraper, analytics and API roles. Data lives on tmpfs; call `stop()` when done.
 */
export async function startTestDatabase(
  options: StartTestDatabaseOptions = {},
): Promise<TestDatabase> {
  const container: StartedPostgreSqlContainer = await new PostgreSqlContainer(
    options.image ?? "postgres:18",
  )
    .withDatabase("whenture")
    .withUsername("whenture_owner")
    .withPassword(password())
    .withTmpFs({ "/var/lib/postgresql": "rw" })
    .start();

  try {
    const ownerUrl = container.getConnectionUri();
    await applyMigrations(ownerUrl);
    await applyRoles(ownerUrl);

    const scraperPassword = password();
    const analyticsPassword = password();
    const apiPassword = password();
    const sql = ownerClient(ownerUrl);
    try {
      await sql.unsafe(
        `CREATE ROLE scraper_test LOGIN PASSWORD '${scraperPassword}' IN ROLE whenture_scraper`,
      );
      await sql.unsafe(
        `CREATE ROLE analytics_test LOGIN PASSWORD '${analyticsPassword}' IN ROLE whenture_analytics`,
      );
      await sql.unsafe(`CREATE ROLE api_test LOGIN PASSWORD '${apiPassword}' IN ROLE whenture_api`);
    } finally {
      await sql.end();
    }

    return {
      ownerUrl,
      scraperUrl: withLogin(ownerUrl, "scraper_test", scraperPassword),
      analyticsUrl: withLogin(ownerUrl, "analytics_test", analyticsPassword),
      apiUrl: withLogin(ownerUrl, "api_test", apiPassword),
      stop: async () => {
        await container.stop();
      },
    };
  } catch (error) {
    await container.stop();
    throw error;
  }
}
