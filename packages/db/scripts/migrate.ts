import { applyMigrations } from "../src/setup.ts";
import { ownerDatabaseUrl } from "./env.ts";

await applyMigrations(ownerDatabaseUrl());
console.log("migrations and partitions applied");
