import { readFile } from "node:fs/promises";

const MB = 1024 * 1024;

/** Where memory figures come from; injected so the decisions are unit tested. */
export type MemoryReaders = {
  /** Host MemAvailable in MB, or null when /proc/meminfo can't be read (not Linux). */
  hostAvailableMb(): Promise<number | null>;
  /** The container's memory.current in MB, or null without cgroup v2 (a dev laptop). */
  containerUsageMb(): Promise<number | null>;
  /** This Node process's resident set, the fallback when there is no cgroup file. */
  processRssMb(): number;
};

/** Pure: MemAvailable from /proc/meminfo text, in MB. */
export function parseMemAvailableMb(meminfo: string): number | null {
  const match = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(meminfo);
  return match?.[1] === undefined ? null : Math.floor(Number(match[1]) / 1024);
}

/** Pure: a cgroup v2 byte counter (memory.current) in MB. */
export function parseCgroupBytesMb(text: string): number | null {
  const trimmed = text.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  return Math.round(Number(trimmed) / MB);
}

async function readOrNull(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return null;
  }
}

export function fileMemoryReaders(
  paths = {
    meminfo: "/proc/meminfo",
    cgroupCurrent: "/sys/fs/cgroup/memory.current",
  },
): MemoryReaders {
  return {
    async hostAvailableMb() {
      const text = await readOrNull(paths.meminfo);
      return text === null ? null : parseMemAvailableMb(text);
    },
    async containerUsageMb() {
      const text = await readOrNull(paths.cgroupCurrent);
      return text === null ? null : parseCgroupBytesMb(text);
    },
    processRssMb() {
      return Math.round(process.memoryUsage.rss() / MB);
    },
  };
}

export type HostDecision =
  | { action: "run"; availableMb: number | null; minFreeMb: number; reason: string }
  | { action: "wait"; availableMb: number; minFreeMb: number; reason: string };

/**
 * Pure: run the next job only when the host has at least SCRAPER_MIN_HOST_FREE_MB available, so
 * interactive work on the box wins. An unreadable figure (not Linux) never blocks.
 */
export function hostMemoryDecision(availableMb: number | null, minFreeMb: number): HostDecision {
  if (availableMb === null) {
    return { action: "run", availableMb, minFreeMb, reason: "host memory unknown" };
  }
  if (availableMb < minFreeMb) {
    return { action: "wait", availableMb, minFreeMb, reason: "host memory low" };
  }
  return { action: "run", availableMb, minFreeMb, reason: "host memory ok" };
}

export type UsageReading = { mb: number; source: "cgroup" | "process" };

/** Pure: the container figure when there is one, otherwise this process's RSS. */
export function pickUsage(cgroupMb: number | null, rssMb: number): UsageReading {
  return cgroupMb === null ? { mb: rssMb, source: "process" } : { mb: cgroupMb, source: "cgroup" };
}

export class MemoryGuard {
  readonly #readers: MemoryReaders;
  readonly minFreeMb: number;

  constructor(readers: MemoryReaders, minFreeMb: number) {
    this.#readers = readers;
    this.minFreeMb = minFreeMb;
  }

  async checkHost(): Promise<HostDecision> {
    return hostMemoryDecision(await this.#readers.hostAvailableMb(), this.minFreeMb);
  }

  async usage(): Promise<UsageReading> {
    return pickUsage(await this.#readers.containerUsageMb(), this.#readers.processRssMb());
  }

  /** The container's figure only (null on a laptop): what the browser restart rule reads. */
  containerUsageMb(): Promise<number | null> {
    return this.#readers.containerUsageMb();
  }

  /** Tracks the highest usage seen while a job runs. */
  peakTracker(): PeakTracker {
    return new PeakTracker(() => this.usage());
  }
}

export class PeakTracker {
  readonly #read: () => Promise<UsageReading>;
  #peak: UsageReading | null = null;

  constructor(read: () => Promise<UsageReading>) {
    this.#read = read;
  }

  async sample(): Promise<void> {
    try {
      const reading = await this.#read();
      if (this.#peak === null || reading.mb > this.#peak.mb) this.#peak = reading;
    } catch {
      // A failed read leaves the peak as it was.
    }
  }

  get peak(): UsageReading | null {
    return this.#peak;
  }
}
