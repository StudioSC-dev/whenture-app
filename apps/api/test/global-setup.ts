import { startTestDatabase } from "@whenture/db/testing";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  export interface ProvidedContext {
    db: { ownerUrl: string; apiUrl: string };
  }
}

/** One Postgres 18 container (migrations, partitions, roles, an API login) for all files. */
export default async function setup(project: TestProject) {
  const db = await startTestDatabase();
  project.provide("db", { ownerUrl: db.ownerUrl, apiUrl: db.apiUrl });
  return async () => {
    await db.stop();
  };
}
