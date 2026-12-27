import { applyRoles } from "../src/setup.ts";
import { ownerDatabaseUrl } from "./env.ts";

await applyRoles(ownerDatabaseUrl());
console.log("roles applied");
