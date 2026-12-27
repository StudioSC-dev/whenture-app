import { startTestDatabase, type TestDatabaseUrls } from "@whenture/db/testing";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  export interface ProvidedContext {
    db: TestDatabaseUrls;
  }
}

/** One Postgres 18 container (migrations, partitions, roles, a scraper login) for all files. */
export default async function setup(project: TestProject) {
  const db = await startTestDatabase();
  project.provide("db", {
    ownerUrl: db.ownerUrl,
    scraperUrl: db.scraperUrl,
    analyticsUrl: db.analyticsUrl,
  });
  return async () => {
    await db.stop();
  };
}
