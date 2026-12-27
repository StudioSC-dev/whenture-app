import { defineConfig } from "drizzle-kit";

// Generation only reads the schema; migrations are applied by `pnpm db:migrate`
// (scripts/migrate.ts), never by drizzle-kit and never at app startup.
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/schema.ts",
  out: "./migrations",
});
