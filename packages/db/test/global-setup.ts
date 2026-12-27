import type { TestProject } from "vitest/node";
import { type ApiTestDatabaseUrls, startTestDatabase } from "../src/testing.ts";

declare module "vitest" {
  export interface ProvidedContext {
    db: ApiTestDatabaseUrls;
  }
}

export default async function setup(project: TestProject) {
  const db = await startTestDatabase();
  project.provide("db", {
    ownerUrl: db.ownerUrl,
    scraperUrl: db.scraperUrl,
    analyticsUrl: db.analyticsUrl,
    apiUrl: db.apiUrl,
  });
  return async () => {
    await db.stop();
  };
}
