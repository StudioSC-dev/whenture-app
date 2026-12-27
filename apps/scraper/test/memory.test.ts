import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  fileMemoryReaders,
  hostMemoryDecision,
  MemoryGuard,
  type MemoryReaders,
  PeakTracker,
  parseCgroupBytesMb,
  parseMemAvailableMb,
  pickUsage,
} from "../src/jobs/memory.ts";

function fakeReaders(v: {
  host?: number | null;
  cgroup?: number | null;
  rss?: number;
}): MemoryReaders {
  return {
    hostAvailableMb: async () => (v.host === undefined ? 8000 : v.host),
    containerUsageMb: async () => (v.cgroup === undefined ? 300 : v.cgroup),
    processRssMb: () => v.rss ?? 120,
  };
}

const MEMINFO = `MemTotal:       16301832 kB
MemFree:          512000 kB
MemAvailable:    6953128 kB
Buffers:          102400 kB
`;

describe("readers", () => {
  it("parses MemAvailable and a cgroup byte count", () => {
    expect(parseMemAvailableMb(MEMINFO)).toBe(6790);
    expect(parseMemAvailableMb("MemTotal: 1 kB\n")).toBeNull();
    expect(parseCgroupBytesMb("1258291200\n")).toBe(1200);
    expect(parseCgroupBytesMb("max\n")).toBeNull();
  });

  const dir = mkdtemp(join(tmpdir(), "scraper-mem-"));
  afterAll(async () => {
    await rm(await dir, { recursive: true, force: true });
  });

  it("reads the files, and returns null for a missing cgroup file (a dev laptop)", async () => {
    const root = await dir;
    await writeFile(join(root, "meminfo"), MEMINFO);
    const readers = fileMemoryReaders({
      meminfo: join(root, "meminfo"),
      cgroupCurrent: join(root, "no-such-file"),
    });
    expect(await readers.hostAvailableMb()).toBe(6790);
    expect(await readers.containerUsageMb()).toBeNull();
    expect(readers.processRssMb()).toBeGreaterThan(0);
  });
});

describe("host memory decision", () => {
  it("waits under SCRAPER_MIN_HOST_FREE_MB and runs at or above it", () => {
    expect(hostMemoryDecision(2047, 2048)).toMatchObject({
      action: "wait",
      reason: "host memory low",
    });
    expect(hostMemoryDecision(2048, 2048)).toMatchObject({
      action: "run",
      reason: "host memory ok",
    });
  });

  it("never blocks when the host figure can't be read", () => {
    expect(hostMemoryDecision(null, 2048)).toMatchObject({
      action: "run",
      reason: "host memory unknown",
    });
  });

  it("decides from the injected reader", async () => {
    expect((await new MemoryGuard(fakeReaders({ host: 900 }), 2048).checkHost()).action).toBe(
      "wait",
    );
    expect((await new MemoryGuard(fakeReaders({ host: 4096 }), 2048).checkHost()).action).toBe(
      "run",
    );
  });
});

describe("container usage and peak", () => {
  it("uses the cgroup figure, falling back to process RSS without one", async () => {
    expect(pickUsage(700, 120)).toEqual({ mb: 700, source: "cgroup" });
    expect(pickUsage(null, 120)).toEqual({ mb: 120, source: "process" });
    const laptop = new MemoryGuard(fakeReaders({ cgroup: null, rss: 95 }), 2048);
    expect(await laptop.usage()).toEqual({ mb: 95, source: "process" });
    expect(await laptop.containerUsageMb()).toBeNull();
  });

  it("keeps the highest reading of a job", async () => {
    const readings = [400, 900, 650];
    const tracker = new PeakTracker(async () => ({ mb: readings.shift() ?? 0, source: "cgroup" }));
    expect(tracker.peak).toBeNull();
    for (let i = 0; i < 3; i++) await tracker.sample();
    expect(tracker.peak).toEqual({ mb: 900, source: "cgroup" });
  });

  it("ignores a failed read", async () => {
    const tracker = new PeakTracker(async () => {
      throw new Error("gone");
    });
    await tracker.sample();
    expect(tracker.peak).toBeNull();
  });
});
