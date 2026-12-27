import { seedWatchlist } from "../seed/watchlist.ts";
import { createDb } from "../src/client.ts";
import { applyMigrations, applyRoles, dropAll } from "../src/setup.ts";
import { ownerDatabaseUrl, resetRefusal } from "./env.ts";

const url = ownerDatabaseUrl();
const refusal = resetRefusal(url, process.env);
if (refusal) {
  console.error(`db:reset: ${refusal}`);
  process.exit(1);
}

await dropAll(url);
await applyMigrations(url);
await applyRoles(url);
const db = createDb(url, { max: 1, role: "owner" });
try {
  await seedWatchlist(db);
} finally {
  await db.$client.end();
}
console.log("database reset: migrations, partitions, roles and watchlist applied");
