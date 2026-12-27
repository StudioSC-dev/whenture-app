import { readdirSync } from "node:fs";
import { join, matchesGlob, resolve } from "node:path";
import type { PlaywrightTestConfig } from "@playwright/test";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  CLOUD_WORKERS,
  SIGN_IN_TRAVELERS,
  STRANGER,
  TRIP_PAIRS,
  tripTravelers,
} from "../e2e-cloud/trip-travelers.ts";
import cloud from "../playwright.cloud.config.ts";
import home from "../playwright.config.ts";
import { webRoot } from "./helpers/paths.ts";

/*
 * How the two browser suites run side by side: two workers, a pair of trip travelers for each, and
 * the sign-in file on its own. Nothing here starts a browser.
 */

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("browser suites", () => {
  test("both browser suites use two workers, keep each file in order and never retry", () => {
    const configs: [string, PlaywrightTestConfig][] = [
      ["cloud", cloud],
      ["home", home],
    ];
    for (const [name, config] of configs) {
      expect(config.workers, name).toBe(2);
      expect(config.retries, name).toBe(0);
      expect(config.fullyParallel, name).toBeUndefined();
      for (const project of config.projects ?? []) {
        for (const key of ["workers", "retries", "fullyParallel"] as const) {
          expect(project[key], `${name}, ${project.name}: ${key}`).toBeUndefined();
        }
      }
    }
  });

  test("every cloud worker has its own pair of trip travelers", () => {
    const trip = TRIP_PAIRS.flatMap(({ everyday, fresh }) => [everyday, fresh]);
    expect(trip).toHaveLength(2 * Number(cloud.workers));
    expect(cloud.workers).toBe(CLOUD_WORKERS);
    const others = [...SIGN_IN_TRAVELERS, STRANGER];
    for (const key of ["subject", "name", "email"] as const) {
      const values = trip.map((traveler) => traveler[key]);
      expect(new Set(values).size, key).toBe(values.length);
      for (const other of others) expect(values, key).not.toContain(other[key]);
    }
    // A button is found by part of a name, in any case.
    const names = [...trip, ...others].map((traveler) => traveler.name.toLowerCase());
    for (const [i, name] of names.entries()) {
      for (const [j, other] of names.entries()) {
        if (i !== j) expect(other, `${name} is part of ${other}`).not.toContain(name);
      }
    }
  });

  test("tripTravelers uses the Playwright worker slot", () => {
    vi.stubEnv("CLOUD_TRIP_TRAVELERS", JSON.stringify(TRIP_PAIRS));
    const first = tripTravelers({ parallelIndex: 0 });
    const second = tripTravelers({ parallelIndex: 1 });
    expect(first).toEqual(TRIP_PAIRS[0]);
    expect(second).toEqual(TRIP_PAIRS[1]);
    expect(first).not.toEqual(second);
    // A worker started in place of a failed one keeps its slot's pair.
    const replacement = { parallelIndex: 1, workerIndex: 4 };
    expect(tripTravelers(replacement)).toEqual(TRIP_PAIRS[1]);
    expect(() => tripTravelers({ parallelIndex: CLOUD_WORKERS })).toThrow("no trip travelers");
  });

  test("the sign-in file runs before the other cloud files and every file belongs to one project", () => {
    const dir = join(webRoot, "e2e-cloud");
    const files = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((file) =>
      file.endsWith(".spec.ts"),
    );
    const projects = cloud.projects ?? [];
    expect(projects.map((project) => project.name)).toEqual(["sign-in", "app"]);

    const matches = (patterns: unknown, file: string) =>
      [patterns ?? []].flat().some((pattern) => matchesGlob(join(dir, file), String(pattern)));
    const filesOf = (project: (typeof projects)[number]) =>
      files.filter(
        (file) =>
          matches(project.testMatch ?? cloud.testMatch, file) &&
          !matches(project.testIgnore ?? cloud.testIgnore, file),
      );
    const [signIn, app] = projects;
    if (!signIn || !app) throw new Error("two projects are needed");
    // Both projects look in the folder scanned here.
    for (const project of projects) {
      expect(resolve(webRoot, project.testDir ?? cloud.testDir ?? "."), project.name).toBe(
        resolve(dir),
      );
    }
    expect(filesOf(signIn)).toEqual(["sign-in.spec.ts"]);
    expect(app.dependencies).toEqual(["sign-in"]);
    expect(signIn.dependencies).toBeUndefined();
    expect([...filesOf(signIn), ...filesOf(app)].sort()).toEqual([...files].sort());
  });
});
