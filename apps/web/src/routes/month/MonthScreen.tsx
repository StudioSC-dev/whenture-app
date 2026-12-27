import { Link, useSearch } from "@tanstack/react-router";
import {
  type ReactNode,
  type RefObject,
  useContext,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  Button,
  CalendarCell,
  type CalendarCellRenderProps,
  CalendarGrid,
  CalendarGridBody,
  CalendarGridHeader,
  CalendarHeaderCell,
  I18nProvider,
  RangeCalendar,
  RangeCalendarStateContext,
} from "react-aria-components";
import { Temporal } from "temporal-polyfill";
import type { MonthResponse } from "../../api/month.ts";
import { calendarDate } from "./calendar-date.ts";
import {
  adjacentMonth,
  calendarSupported,
  longMonth,
  monthBounds,
  nightsBetween,
  shortDate,
} from "./dates.ts";
import {
  dateDescription,
  type Filter,
  flightsLabel,
  NO_PRICE,
  rangeSummary,
  stayLength,
  storedQuoteNote,
  tripLine,
  withheldLine,
} from "./labels.ts";
import { formatCompact, formatFull } from "./money.ts";
import { isEndpointDrag, type Range, resolvePick } from "./selection.ts";
import { type MonthDay, priceTiers, type Quote, type Tier } from "./tiers.ts";
import { rangeTotal } from "./totals.ts";

const MONTH_ROUTE = "/destinations/$destinationId/month";

/** Fills and text colours per tier: tokens only. */
const TIER_STYLE: Record<Tier, string> = {
  cheaper: "bg-good-tint-alt text-good",
  typical: "bg-warn-tint text-warn",
  pricier: "bg-bad-tint text-bad",
  none: "bg-surface-muted text-ink",
};

/**
 * The month heading, shared by the loaded screen and the route's error states. It takes focus
 * (programmatically only) when the month link that opened its month is disabled in it.
 */
export function MonthHeading({
  destinationId,
  month,
  ref,
}: {
  destinationId: string;
  month: string;
  ref?: RefObject<HTMLHeadingElement | null>;
}) {
  return (
    <h1
      ref={ref}
      tabIndex={-1}
      className="text-3xl font-bold tracking-tight text-ink outline-ink outline-offset-4 focus-visible:outline-3"
      data-testid="month-heading"
      data-destination-id={destinationId}
      data-month={month}
    >
      {longMonth(month)}
    </h1>
  );
}

function Chevron({ direction }: { direction: "left" | "right" }) {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d={direction === "left" ? "M15 5l-7 7 7 7" : "M9 5l7 7-7 7"}
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

const ICON_LINK =
  "flex size-10 items-center justify-center rounded-[10px] border border-border bg-surface text-ink outline-ink outline-offset-2 hover:bg-surface-hover focus-visible:outline-3";

/**
 * Previous or next month, with the same origin and cabin. Past the route's supported months
 * (`0000-01` to `9999-12`) the link is disabled: no href, `aria-disabled`, nothing to follow.
 */
function MonthStep({
  destinationId,
  month,
  delta,
}: {
  destinationId: string;
  month: string;
  delta: -1 | 1;
}) {
  const search = useSearch({ from: MONTH_ROUTE });
  const target = adjacentMonth(month, delta);
  const label = delta === -1 ? "Previous month" : "Next month";
  return (
    <Link
      to={MONTH_ROUTE}
      params={{ destinationId }}
      search={{ ...search, month: target ?? month }}
      disabled={target === null}
      preload={false}
      aria-label={label}
      title={target === null ? `${label}: none` : `${label}, ${longMonth(target)}`}
      className={`${ICON_LINK} aria-disabled:cursor-not-allowed aria-disabled:opacity-40 aria-disabled:hover:bg-surface`}
      data-testid={delta === -1 ? "previous-month" : "next-month"}
    >
      <Chevron direction={delta === -1 ? "left" : "right"} />
    </Link>
  );
}

/** The top row: back to the year view, and the previous and next months. */
function TopRow({
  destinationId,
  month,
  ref,
}: {
  destinationId: string;
  month: string;
  ref: RefObject<HTMLElement | null>;
}) {
  return (
    <nav
      ref={ref}
      aria-label="Month navigation"
      className="flex flex-wrap items-center justify-between gap-3"
    >
      <Link
        to="/"
        preload={false}
        className="inline-flex min-h-11 items-center gap-1.5 text-sm font-semibold text-ink-soft outline-ink outline-offset-2 hover:text-ink focus-visible:outline-3"
      >
        <Chevron direction="left" />
        Year view
      </Link>
      <div className="flex items-center gap-2">
        <MonthStep destinationId={destinationId} month={month} delta={-1} />
        <span className="min-w-28 text-center text-sm font-semibold text-ink">
          {longMonth(month)}
        </span>
        <MonthStep destinationId={destinationId} month={month} delta={1} />
      </div>
    </nav>
  );
}

function LegendDot({ className }: { className: string }) {
  return <span aria-hidden="true" className={`inline-block size-2.5 rounded-[3px] ${className}`} />;
}

function Legend() {
  return (
    <div
      className="mb-3.5 flex flex-wrap items-center gap-x-3.5 gap-y-1.5 text-[12.5px] text-ink-soft"
      data-testid="month-legend"
    >
      <span className="inline-flex items-center gap-1.5">
        <LegendDot className="bg-good-dot" />
        <span data-testid="legend-item">Cheaper</span>
      </span>
      <span className="inline-flex items-center gap-1.5">
        <LegendDot className="bg-warn-dot" />
        <span data-testid="legend-item">Typical</span>
      </span>
      <span className="inline-flex items-center gap-1.5">
        <LegendDot className="bg-bad-dot" />
        <span data-testid="legend-item">Pricier</span>
      </span>
      <span className="text-ink-dim" data-testid="legend-item">
        <strong className="text-ink">Bold</strong>: preferred · grey: cheapest possible
      </span>
      <span className="text-ink-dim" data-testid="legend-item">
        10n: stay length in nights · ?n: unknown
      </span>
    </div>
  );
}

/**
 * One price line in a date: the compact price, then the stay length, or "No price". A long amount
 * wraps inside the date (at any character) rather than running past it.
 */
function PriceLine({ filter, quote }: { filter: Filter; quote: Quote | null }) {
  const className =
    filter === "preferred"
      ? "text-[10px] leading-tight font-bold sm:text-sm"
      : "text-[9.5px] leading-tight font-medium text-ink-soft sm:text-[11.5px]";
  if (quote === null) {
    return (
      <span data-line={filter} className={`${className} opacity-80`}>
        {NO_PRICE}
      </span>
    );
  }
  return (
    <span data-line={filter} className={`${className} max-w-full [overflow-wrap:anywhere]`}>
      <span>{formatCompact(quote.priceMinor, quote.currency)}</span>{" "}
      <span className="whitespace-nowrap">{stayLength(quote)}</span>
    </span>
  );
}

function rangeBorder(cell: CalendarCellRenderProps): string {
  if (cell.isSelectionStart || cell.isSelectionEnd) return "border-ink ring-1 ring-ink ring-inset";
  if (cell.isSelected) return "border-dashed border-ink-dim";
  return "border-transparent";
}

/**
 * Points the date's focusable element (React Aria's cell button, the content root's parent) at the
 * date's description. React Aria does not pass `aria-describedby` through `CalendarCell`, and it
 * rewrites its own value when the selection changes, so this runs after every render and keeps
 * React Aria's ids.
 */
function useDescribedBy(root: RefObject<HTMLDivElement | null>, id: string) {
  useLayoutEffect(() => {
    const button = root.current?.parentElement;
    if (!button) return;
    const ids = (button.getAttribute("aria-describedby") ?? "").split(/\s+/).filter(Boolean);
    if (!ids.includes(id)) button.setAttribute("aria-describedby", [...ids, id].join(" "));
  });
}

function DayContent({
  cell,
  day,
  tier,
}: {
  cell: CalendarCellRenderProps;
  day: MonthDay | undefined;
  tier: Tier;
}) {
  const date = calendarDate.to(cell.date);
  const root = useRef<HTMLDivElement>(null);
  const descriptionId = useId();
  useDescribedBy(root, descriptionId);
  return (
    <div
      ref={root}
      data-date={date.toString()}
      data-tier={tier}
      className={`flex h-full min-h-16 min-w-0 flex-col items-start gap-0.5 overflow-hidden rounded-[10px] border px-1 pt-1.5 pb-2 text-left sm:min-h-[92px] sm:px-2 sm:pt-2 ${TIER_STYLE[tier]} ${rangeBorder(cell)}`}
    >
      <span className="text-[11px] font-semibold text-ink-soft sm:text-xs" data-testid="day-number">
        {date.day}
      </span>
      <PriceLine filter="preferred" quote={day?.preferred ?? null} />
      <PriceLine filter="cheapest" quote={day?.cheapest ?? null} />
      <span id={descriptionId} hidden>
        {dateDescription(day, tier)}
      </span>
    </div>
  );
}

/**
 * Keeps React Aria's anchor date (a departure picked, no return yet) and the screen's departure in
 * step, as ISO strings so the effect runs only when a date itself changes. A new anchor is a new
 * departure. React Aria drops its anchor when focus or a press leaves the calendar
 * (`commitBehavior="reset"`); the departure stays until a return is picked or the dates are
 * cleared, so the anchor is put back, and Tab then Enter on "Clear dates" still finds it there.
 * Escape inside the calendar is the one explicit cancel: it drops both, so nothing is put back.
 */
function DepartureSync({
  departure,
  range,
  onDeparture,
  onCancel,
  children,
}: {
  departure: string | null;
  range: Range | null;
  onDeparture: (date: string) => void;
  onCancel: () => void;
  children: ReactNode;
}) {
  const state = useContext(RangeCalendarStateContext);
  const anchor = state?.anchorDate ? calendarDate.to(state.anchorDate).toString() : null;
  const setAnchorDate = state?.setAnchorDate;
  // Dragging an endpoint of a completed range anchors the other endpoint; that is not a departure.
  const editing = isEndpointDrag({
    anchor,
    departure,
    range,
    dragging: state?.isDragging ?? false,
  });
  useLayoutEffect(() => {
    if (editing) return;
    if (anchor !== null && anchor !== departure) onDeparture(anchor);
    else if (anchor === null && departure !== null && setAnchorDate) {
      setAnchorDate(calendarDate.from(Temporal.PlainDate.from(departure)));
    }
  }, [anchor, departure, editing, onDeparture, setAnchorDate]);
  return (
    <div
      className="contents"
      onKeyDownCapture={(event) => {
        if (event.key !== "Escape" || departure === null) return;
        onCancel();
        setAnchorDate?.(null);
      }}
    >
      {children}
    </div>
  );
}

function Calendar({
  month,
  data,
  range,
  departure,
  autoFocus,
  onRange,
  onDeparture,
  onCancel,
}: {
  month: string;
  data: MonthResponse;
  range: Range | null;
  departure: string | null;
  autoFocus: boolean;
  onRange: (range: Range) => void;
  onDeparture: (date: string) => void;
  onCancel: () => void;
}) {
  const { first, last } = monthBounds(month);
  const byDate = new Map(data.days.map((day) => [day.date, day]));
  const tiers = priceTiers(data.days);
  return (
    <I18nProvider locale="en-US">
      <RangeCalendar
        aria-label={`Price calendar, ${longMonth(month)}`}
        data-testid="month-days"
        data-day-count={data.days.length}
        minValue={calendarDate.from(first)}
        maxValue={calendarDate.from(last)}
        defaultFocusedValue={calendarDate.from(first)}
        autoFocus={autoFocus}
        firstDayOfWeek="sun"
        // A press outside the calendar drops a half-picked departure; it never picks a range.
        commitBehavior="reset"
        value={
          range === null
            ? null
            : { start: calendarDate.from(range.start), end: calendarDate.from(range.end) }
        }
        onChange={(value) => {
          const pick = resolvePick(departure, {
            start: calendarDate.to(value.start),
            end: calendarDate.to(value.end),
          });
          if (pick.kind === "departure") onDeparture(pick.date);
          else onRange(pick.range);
        }}
        className="w-full"
      >
        <DepartureSync
          departure={departure}
          range={range}
          onDeparture={onDeparture}
          onCancel={onCancel}
        >
          <CalendarGrid
            weekdayStyle="short"
            className="w-full table-fixed border-separate border-spacing-0.5 sm:border-spacing-1.5"
          >
            <CalendarGridHeader>
              {(weekday) => (
                <CalendarHeaderCell
                  data-testid="month-weekday"
                  className="pb-1 text-center text-[11px] font-bold tracking-wider text-ink-muted uppercase"
                >
                  {weekday}
                </CalendarHeaderCell>
              )}
            </CalendarGridHeader>
            <CalendarGridBody>
              {(date) => (
                <CalendarCell
                  date={date}
                  className={({ isOutsideMonth }) =>
                    `block h-full rounded-[11px] outline-ink outline-offset-2 data-[focus-visible]:outline-3 ${isOutsideMonth ? "invisible" : "cursor-pointer"}`
                  }
                >
                  {(cell) => {
                    if (cell.isOutsideMonth) return null;
                    const iso = calendarDate.to(cell.date).toString();
                    return (
                      <DayContent
                        cell={cell}
                        day={byDate.get(iso)}
                        tier={tiers.get(iso) ?? "none"}
                      />
                    );
                  }}
                </CalendarCell>
              )}
            </CalendarGridBody>
          </CalendarGrid>
        </DepartureSync>
      </RangeCalendar>
    </I18nProvider>
  );
}

function FlightsTotal({
  filter,
  quote,
  departure,
  nights,
}: {
  filter: Filter;
  quote: Quote | null;
  departure: Temporal.PlainDate;
  nights: number;
}) {
  const total = rangeTotal(quote, nights);
  const testId = `flights-total-${filter}`;
  if (total.state === "withheld") {
    return (
      <p data-testid={testId} data-state="withheld" className="text-sm text-ink-muted">
        {withheldLine(filter, departure, nights)}
      </p>
    );
  }
  return (
    <div
      data-testid={testId}
      data-state="shown"
      className="grid grid-cols-[1fr_auto] items-start gap-x-3"
    >
      <span className="text-sm font-semibold text-ink">{flightsLabel(filter)}</span>
      <span
        className={`row-span-2 text-right whitespace-nowrap text-ink ${filter === "preferred" ? "text-[15px] font-bold" : "text-sm font-semibold"}`}
        data-testid="flights-amount"
      >
        {formatFull(total.totalMinor, total.currency)}
      </span>
      <span className="mt-0.5 text-[12.5px] text-ink-muted">{storedQuoteNote(total.nights)}</span>
    </div>
  );
}

function RangePanel({
  range,
  anchor,
  byDate,
  onClear,
}: {
  range: Range | null;
  anchor: Temporal.PlainDate | null;
  byDate: Map<string, MonthDay>;
  onClear: () => void;
}) {
  let body: ReactNode;
  if (anchor !== null) {
    body = (
      <>
        <p className="text-lg font-bold text-ink" data-testid="range-departure">
          Departing {shortDate(anchor)}
        </p>
        <p className="text-[13.5px] text-ink-soft">Pick a return date</p>
      </>
    );
  } else if (range !== null) {
    const nights = nightsBetween(range.start, range.end);
    const day = byDate.get(range.start.toString());
    body = (
      <>
        <p className="text-lg font-bold text-ink" data-testid="range-summary">
          {rangeSummary(range.start, range.end, nights)}
        </p>
        <div className="flex flex-col gap-3.5 border-t border-border pt-3.5">
          <FlightsTotal
            filter="preferred"
            quote={day?.preferred ?? null}
            departure={range.start}
            nights={nights}
          />
          <FlightsTotal
            filter="cheapest"
            quote={day?.cheapest ?? null}
            departure={range.start}
            nights={nights}
          />
        </div>
      </>
    );
  } else {
    body = (
      <p className="text-lg font-bold text-ink" data-testid="range-prompt">
        Pick a departure date
      </p>
    );
  }
  return (
    <section
      aria-label="Your dates"
      data-testid="range-panel"
      className="flex min-w-0 flex-[1_1_300px] flex-col gap-3.5 rounded-2xl border border-border bg-surface p-5"
    >
      <h2 className="text-xs font-bold tracking-wider text-ink-muted uppercase">Your dates</h2>
      <div aria-live="polite" className="flex flex-col gap-3.5">
        {body}
      </div>
      {anchor !== null || range !== null ? (
        <Button
          onPress={onClear}
          className="self-start text-[13px] font-bold text-ink underline outline-ink outline-offset-2 data-[focus-visible]:outline-3 min-h-9 cursor-pointer"
        >
          Clear dates
        </Button>
      ) : null}
    </section>
  );
}

/**
 * The calendar and the picked dates for one month. The screen keys it by destination and month, so
 * another month opens with no dates picked while the header and its links stay mounted.
 */
function MonthBody({ month, data }: { month: string; data: MonthResponse }) {
  const [range, setRange] = useState<Range | null>(null);
  // A departure picked with no return yet, as an ISO date.
  const [departure, setDeparture] = useState<string | null>(null);
  const anchor = departure === null ? null : Temporal.PlainDate.from(departure);
  // Clearing remounts the calendar, which also drops the anchor inside React Aria, and focuses
  // its first date so the keyboard carries on from the calendar.
  const [calendarKey, setCalendarKey] = useState(0);
  const empty = data.days.every((day) => day.preferred === null && day.cheapest === null);
  const byDate = new Map(data.days.map((day) => [day.date, day]));
  return (
    <>
      {empty ? (
        <p
          className="rounded-2xl border border-dashed border-border-dashed bg-surface px-4 py-3 text-sm text-ink-soft"
          data-testid="month-empty"
        >
          No stored prices for this month yet.
        </p>
      ) : null}
      <div className="flex flex-wrap items-start gap-5">
        <section
          aria-label="Price calendar"
          data-testid="month-calendar"
          className="min-w-0 flex-[999_1_560px] rounded-2xl border border-border bg-surface p-2 sm:p-[18px]"
        >
          <Legend />
          <Calendar
            key={calendarKey}
            month={month}
            data={data}
            range={range}
            departure={departure}
            autoFocus={calendarKey > 0}
            onRange={(picked) => {
              setRange(picked);
              setDeparture(null);
            }}
            onDeparture={setDeparture}
            onCancel={() => setDeparture(null)}
          />
          <p className="mt-3 text-xs text-ink-dim" data-testid="month-caption">
            Each date: round-trip price per traveler, departing that day, for the stay length shown.
          </p>
        </section>
        <RangePanel
          range={range}
          anchor={anchor}
          byDate={byDate}
          onClear={() => {
            setRange(null);
            setDeparture(null);
            setCalendarKey((key) => key + 1);
          }}
        />
      </div>
    </>
  );
}

/**
 * The month screen: the route's one month response as a price calendar (preferred over cheapest,
 * Option D) and a date range with the flights total for two travelers when a stored quote matches.
 * Picking and clearing dates is local state; nothing here requests anything. The header stays
 * mounted from month to month, so a followed month link keeps focus; a link that is disabled in the
 * new month (the first or last supported month) hands focus to the heading instead.
 */
export function MonthScreen({
  destinationId,
  month,
  data,
}: {
  destinationId: string;
  month: string;
  data: MonthResponse;
}) {
  const navRef = useRef<HTMLElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const shownMonth = useRef(month);
  // Runs in the commit that shows another month, before the browser drops focus from a link that
  // lost its href.
  useLayoutEffect(() => {
    if (shownMonth.current === month) return;
    shownMonth.current = month;
    const active = document.activeElement;
    if (
      active instanceof HTMLElement &&
      navRef.current?.contains(active) &&
      active.getAttribute("aria-disabled") === "true"
    ) {
      headingRef.current?.focus();
    }
  }, [month]);
  return (
    <main className="flex min-w-0 flex-col gap-5">
      <TopRow destinationId={destinationId} month={month} ref={navRef} />
      <div>
        <MonthHeading destinationId={destinationId} month={month} ref={headingRef} />
        <p className="mt-1.5 text-sm text-ink-muted" data-testid="month-trip">
          {tripLine(data.origin, data.cabin)}
        </p>
      </div>
      {calendarSupported(month) ? (
        <MonthBody key={`${destinationId}/${month}`} month={month} data={data} />
      ) : (
        // Year 0 is reachable by URL, but has no calendar: say so instead of showing wrong dates.
        <p
          className="rounded-2xl border border-dashed border-border-dashed bg-surface px-4 py-3 text-sm text-ink-soft"
          data-testid="month-unsupported"
        >
          The calendar covers the years 1 to 9999. Pick a later month.
        </p>
      )}
    </main>
  );
}
