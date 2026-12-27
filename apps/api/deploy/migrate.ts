import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { loadEnv, z } from "@whenture/config/env";
import { createDb } from "@whenture/db";
import { migrate } from "drizzle-orm/postgres-js/migrator";

/*
 * The deploy step that sets up the database: `node dist/migrate.js` (built by `pnpm --filter
 * @whenture/api build`, and in the image). It applies the committed migrations, then
 * sql/partitions.sql (the partition function and the current month plus three ahead), as the
 * owner login in OWNER_DATABASE_URL, and exits 0. Both steps are idempotent, so a second run
 * changes nothing. Any failure prints one line and exits 1. The API process never runs this.
 *
 * The build copies packages/db/migrations and packages/db/sql/partitions.sql into dist/db/, next
 * to this file, so the command needs nothing else from the repository.
 */

const migrationsFolder = fileURLToPath(new URL("./db/migrations", import.meta.url));
const partitionsFile = new URL("./db/partitions.sql", import.meta.url);

const env = loadEnv(
  z.object({
    OWNER_DATABASE_URL: z
      .string()
      .regex(/^postgres(ql)?:\/\//, "must be a postgres:// or postgresql:// URL"),
  }),
);

const db = createDb(env.OWNER_DATABASE_URL, { max: 1, role: "owner" });
try {
  await migrate(db, { migrationsFolder });
  await db.$client.unsafe(await readFile(partitionsFile, "utf8"));
  console.log("migrations and partitions applied");
} catch (error) {
  // The message only: a connection error never carries the password, and the URL is not printed.
  console.error(`migration failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  await db.$client.end({ timeout: 5 });
}
