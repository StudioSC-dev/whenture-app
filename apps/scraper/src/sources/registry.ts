import { extraSources } from "./extra.ts";
import { stubSource } from "./stub/index.ts";
import type { CaptureTarget, PriceSource, SourceId } from "./types.ts";

export type SourceOptions = {
  /** SCRAPER_PACING_SCALE, for sources that pause between page actions. */
  pacingScale?: number;
};

/** A source added to the stub: its default instance, its factory and its capture steps. */
export type ExtraSource = {
  readonly source: PriceSource;
  /** Builds the source with the process's options; absent: `source` as it is. */
  readonly create?: (opts: SourceOptions) => PriceSource;
  /** Capture mode for the source; absent: no `capture` command for it. */
  readonly capture?: CaptureTarget;
};

export type Registry = {
  getSource(id: SourceId): PriceSource | undefined;
  registeredSources(): SourceId[];
  /** The sources a `run` process uses (SCRAPER_SOURCES), in order; throws on one with no implementation. */
  resolveSources(ids: readonly SourceId[], opts?: SourceOptions): PriceSource[];
  /** Command-line names use hyphens (`some-source`); ids use underscores (`some_source`). */
  sourceIdFromCliName(name: string): SourceId | undefined;
  getCaptureTarget(id: SourceId): CaptureTarget | undefined;
  captureCliNames(): string[];
};

/**
 * Source id to implementation: the stub (for `run` mode tests and dry runs, SCRAPER_SOURCES=stub)
 * plus the extra sources given.
 */
export function buildRegistry(extras: readonly ExtraSource[]): Registry {
  const sources: Partial<Record<SourceId, PriceSource>> = { stub: stubSource };
  /** Builds a source with the process's options; sources without options use their default. */
  const factories: Partial<Record<SourceId, (opts: SourceOptions) => PriceSource>> = {};
  const captureTargets: Partial<Record<SourceId, CaptureTarget>> = {};
  for (const extra of extras) {
    const id = extra.source.id;
    sources[id] = extra.source;
    if (extra.create !== undefined) factories[id] = extra.create;
    if (extra.capture !== undefined) captureTargets[id] = extra.capture;
  }

  const registeredSources = () => Object.keys(sources) as SourceId[];
  return {
    getSource: (id) => sources[id],
    registeredSources,
    resolveSources: (ids, opts = {}) =>
      ids.map((id) => {
        const source = factories[id]?.(opts) ?? sources[id];
        if (source === undefined) {
          throw new Error(
            `SCRAPER_SOURCES: no implementation for ${id} (have: ${registeredSources().join(", ")})`,
          );
        }
        return source;
      }),
    sourceIdFromCliName: (name) => {
      const id = name.replaceAll("-", "_");
      return id in captureTargets ? (id as SourceId) : undefined;
    },
    getCaptureTarget: (id) => captureTargets[id],
    captureCliNames: () => Object.keys(captureTargets).map((id) => id.replaceAll("_", "-")),
  };
}

/** The process's registry: the stub plus `extraSources` (sources/extra.ts). */
const registry = buildRegistry(extraSources);

export const {
  getSource,
  registeredSources,
  resolveSources,
  sourceIdFromCliName,
  getCaptureTarget,
  captureCliNames,
} = registry;
