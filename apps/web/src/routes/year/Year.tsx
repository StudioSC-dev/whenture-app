import { Link, useNavigate } from "@tanstack/react-router";
import type { Score } from "@whenture/contracts";
import { type ReactNode, useSyncExternalStore } from "react";
import { Switch } from "react-aria-components";
import { tokenStore } from "../../auth/token-store.ts";
import { RouteError } from "../RouteError.tsx";
import { YEAR_LINK_CABIN, YEAR_LINK_ORIGIN } from "./constants.ts";
import type { YearResponse } from "./year-api.ts";
import {
  type GridCell,
  gridRows,
  headerMonth,
  NO_ESTIMATE_LABEL,
  SCORE_LABELS,
  shortMonth,
} from "./year-grid.ts";
import type { YearLoad } from "./year-loader.ts";
import { YearInputError } from "./year-search.ts";

const SCORE_FILL: Record<Score, string> = {
  good: "bg-good-solid",
  ok: "bg-warn-solid",
  avoid: "bg-bad-solid",
};

/** A missing or null score: a muted cell with a dashed outline. */
const NO_ESTIMATE_FILL = "border border-dashed border-border-dashed bg-surface-muted";

function cellFill(score: Score | null): string {
  return score === null ? NO_ESTIMATE_FILL : SCORE_FILL[score];
}

/** The page frame every year state shares: the heading and its intro line. */
function YearPage({ children }: { children: ReactNode }) {
  return (
    <main className="flex min-w-0 flex-col gap-6">
      <div>
        <h1
          className="mb-1.5 text-3xl font-bold tracking-tight text-ink"
          data-testid="year-heading"
        >
          Good time to go
        </h1>
        <p className="text-ink-muted">
          Your shortlist, scored month by month. Pick any month to open its price calendar.
        </p>
      </div>
      {children}
    </main>
  );
}

/** The early-estimate marker: a small ringed dot in the cell's corner. */
function EarlyMarker({ testId, className }: { testId?: string; className: string }) {
  return (
    <span
      aria-hidden="true"
      data-testid={testId}
      className={`block size-2.5 rounded-full border border-ink bg-surface ${className}`}
    />
  );
}

function LegendItem({ swatch, children }: { swatch: ReactNode; children: ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      {swatch}
      {children}
    </span>
  );
}

function Legend() {
  return (
    <div
      className="flex flex-wrap items-center gap-x-5 gap-y-2 text-sm text-ink-soft"
      data-testid="year-legend"
    >
      <LegendItem swatch={<span className="size-2.5 rounded-sm bg-good-solid" />}>
        {SCORE_LABELS.good}
      </LegendItem>
      <LegendItem swatch={<span className="size-2.5 rounded-sm bg-warn-solid" />}>
        {SCORE_LABELS.ok}
      </LegendItem>
      <LegendItem swatch={<span className="size-2.5 rounded-sm bg-bad-solid" />}>
        {SCORE_LABELS.avoid}
      </LegendItem>
      <LegendItem swatch={<span className={`size-2.5 rounded-sm ${NO_ESTIMATE_FILL}`} />}>
        {NO_ESTIMATE_LABEL}
      </LegendItem>
      <span className="inline-flex items-center gap-1.5" data-testid="legend-early-estimate">
        <span className="relative size-4 rounded-sm bg-surface-muted">
          <EarlyMarker className="absolute top-[3px] right-[3px]" />
        </span>
        Early estimate: little price history yet
      </span>
    </div>
  );
}

function ShowLocal({ local }: { local: boolean }) {
  const navigate = useNavigate();
  return (
    <Switch
      isSelected={local}
      onChange={(on) => {
        void navigate({ to: "/", search: on ? { local: true } : {} });
      }}
      className="group inline-flex min-h-9 cursor-pointer items-center gap-2 text-sm font-semibold text-ink"
    >
      <span
        aria-hidden="true"
        className="relative h-6 w-10 shrink-0 rounded-full bg-track-off outline-ink outline-offset-2 transition-colors group-data-[focus-visible]:outline-3 group-data-[selected]:bg-good-solid"
      >
        <span className="absolute top-[3px] left-[3px] size-[18px] rounded-full bg-knob transition-transform group-data-[selected]:translate-x-4" />
      </span>
      Show local
    </Switch>
  );
}

function Controls({ local, from, legend }: { local: boolean; from: string; legend: boolean }) {
  return (
    <div className="flex flex-wrap items-center gap-x-5 gap-y-3">
      {legend ? <Legend /> : null}
      <span className="ms-auto inline-flex items-center gap-4 text-sm">
        <ShowLocal local={local} />
        <span className="text-ink-faint" data-testid="year-today">
          Today: {shortMonth(from)}
        </span>
      </span>
    </div>
  );
}

function Cell({
  destinationId,
  cell,
  today,
}: {
  destinationId: string;
  cell: GridCell;
  today: boolean;
}) {
  return (
    <Link
      to="/destinations/$destinationId/month"
      params={{ destinationId }}
      search={{ month: cell.month, origin: YEAR_LINK_ORIGIN, cabin: YEAR_LINK_CABIN }}
      preload={false}
      aria-label={cell.label}
      title={cell.label}
      data-testid="year-cell"
      data-month={cell.month}
      data-score={cell.score ?? "none"}
      data-missing={cell.missing ? "true" : undefined}
      className={`relative block aspect-square min-h-8 w-full rounded-lg outline-ink outline-offset-2 transition-transform hover:scale-110 focus-visible:outline-3 ${cellFill(cell.score)} ${today ? "ring-2 ring-ink ring-inset" : ""}`}
    >
      {cell.earlyEstimate ? (
        <EarlyMarker testId="early-estimate-marker" className="absolute top-1.5 right-1.5" />
      ) : null}
    </Link>
  );
}

function Grid({ data }: { data: YearResponse }) {
  const rows = gridRows(data);
  return (
    <div
      className="overflow-x-auto rounded-2xl border border-border bg-surface"
      data-testid="year-grid-scroll"
    >
      <table
        className="w-full min-w-[46rem] table-fixed border-separate border-spacing-x-1.5 border-spacing-y-3 px-4 pt-1 pb-3"
        data-testid="year-grid"
      >
        <caption className="sr-only">Destinations scored month by month</caption>
        <colgroup>
          <col className="w-36" />
          {data.months.map((month) => (
            <col key={month} />
          ))}
        </colgroup>
        <thead>
          <tr>
            <td />
            {data.months.map((month) => {
              const today = month === data.from;
              return (
                <th
                  key={month}
                  scope="col"
                  data-testid="year-month-header"
                  data-month={month}
                  aria-current={today ? "date" : undefined}
                  className={`pt-2 text-center text-[11px] font-bold tracking-wider uppercase ${today ? "text-today" : "text-ink-faint"}`}
                >
                  {headerMonth(month)}
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.id} data-testid="year-row" data-destination-id={row.id}>
              <th scope="row" className="pr-2 text-left text-sm leading-tight font-bold text-ink">
                {row.name}
              </th>
              {row.cells.map((cell) => (
                <td key={cell.month}>
                  <Cell destinationId={row.id} cell={cell} today={cell.month === data.from} />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Stable keys for the placeholder's rows and columns. */
const PLACEHOLDER_ROWS = ["r1", "r2", "r3", "r4"];
const PLACEHOLDER_COLUMNS = Array.from({ length: 12 }, (_, index) => `c${index + 1}`);

function Placeholder() {
  return (
    <div
      className="overflow-hidden rounded-2xl border border-border bg-surface px-4 py-4"
      data-testid="year-loading"
      aria-busy="true"
      aria-label="Loading the year view"
      role="status"
    >
      <div className="grid grid-cols-[6rem_repeat(12,minmax(0,1fr))] gap-x-1.5 gap-y-3 motion-safe:animate-pulse">
        {PLACEHOLDER_ROWS.map((row) => (
          <div key={row} className="contents">
            <span className="h-4 self-center rounded-md bg-surface-muted" />
            {PLACEHOLDER_COLUMNS.map((column) => (
              <span key={column} className="aspect-square rounded-lg bg-surface-muted" />
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}

/** The loading state: a grid-shaped placeholder under the heading. */
export function YearLoading() {
  return (
    <YearPage>
      <Placeholder />
    </YearPage>
  );
}

/** Route shell: the heading and the state the loader produced. */
export function YearView({ load, local }: { load: YearLoad; local: boolean }) {
  const session = useSyncExternalStore(tokenStore.subscribe, tokenStore.generation);
  // The router keeps the previous loader data on screen while a reload is pending (after sign-in,
  // or a new bearer); a result from another session must not show, so the placeholder does.
  if (load.session !== session || load.kind === "signed_out") return <YearLoading />;
  if (load.kind === "error") {
    return (
      <YearPage>
        <RouteError state={load.state} />
      </YearPage>
    );
  }
  const empty = load.data.destinations.length === 0;
  return (
    <YearPage>
      <Controls local={local} from={load.data.from} legend={!empty} />
      {empty ? (
        <p
          className="rounded-2xl border border-dashed border-border-dashed bg-surface p-6 text-ink-soft"
          data-testid="year-empty"
        >
          No destinations on your shortlist yet.
        </p>
      ) : (
        <Grid data={load.data} />
      )}
    </YearPage>
  );
}

/** The route's error component: an invalid `local` gets the typed invalid_input state. */
export function YearRouteError({ error }: { error: unknown }) {
  const input = [error, error instanceof Error ? error.cause : undefined].find(
    (candidate): candidate is YearInputError => candidate instanceof YearInputError,
  );
  return (
    <YearPage>
      {input ? (
        <RouteError state={{ kind: "invalid_input", fields: input.fields }} />
      ) : (
        <RouteError state={{ kind: "request_error" }} />
      )}
    </YearPage>
  );
}
