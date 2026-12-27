import { Link } from "@tanstack/react-router";
import { useLayoutEffect, useRef } from "react";
import type { Itinerary } from "../../api/trips.ts";
import { type ShownDay, stopsOn, UNSCHEDULED } from "./days.ts";
import { dayChip, stopCount } from "./labels.ts";
import { FOCUS_RING } from "./ui.tsx";

const CHIP = `flex min-h-18 min-w-17 shrink-0 touch-manipulation flex-col items-center justify-center rounded-2xl border px-3 py-2 ${FOCUS_RING}`;
const CHIP_OTHER = "border-border bg-surface text-ink hover:bg-surface-hover";
const CHIP_SHOWN = "border-ink bg-ink text-surface";

/** A sideways-scrolling strip of day links, ending in "No day yet" while any stop has no day. */
export function DayStrip({ plan, shown }: { plan: Itinerary; shown: ShownDay }) {
  const strip = useRef<HTMLDivElement>(null);
  const current = shown.kind === "day" ? shown.date : shown.kind;

  // Keep the shown day in view. Only the strip moves, never the page.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the shown day is what moves it
  useLayoutEffect(() => {
    const box = strip.current;
    const link = box?.querySelector<HTMLElement>('[data-shown="true"]');
    if (box && link) box.scrollLeft = link.offsetLeft - (box.clientWidth - link.offsetWidth) / 2;
  }, [current]);

  const unscheduled = stopsOn(plan, null).length;
  return (
    <nav aria-label="Days" className="-mx-6">
      <div ref={strip} className="relative flex scrollbar-none gap-2 overflow-x-auto px-6 py-1">
        {plan.days.map(({ date }) => {
          const { weekday, day } = dayChip(date);
          const stops = stopsOn(plan, date).length;
          return (
            <DayLink
              key={date}
              tripId={plan.trip.id}
              day={date}
              shown={date === current}
              label={stops === 0 ? `${weekday} ${day}` : `${weekday} ${day}, ${stopCount(stops)}`}
            >
              <span className="text-sm">{weekday}</span>
              <span className="text-lg leading-tight font-bold">{day}</span>
              <span className="h-4 text-xs">{stops === 0 ? "" : stopCount(stops)}</span>
            </DayLink>
          );
        })}
        {unscheduled > 0 ? (
          <DayLink
            tripId={plan.trip.id}
            day={UNSCHEDULED}
            shown={current === UNSCHEDULED}
            label={`No day yet, ${stopCount(unscheduled)}`}
          >
            <span className="font-bold whitespace-nowrap">No day yet</span>
            <span className="h-4 text-xs">{stopCount(unscheduled)}</span>
          </DayLink>
        ) : null}
      </div>
    </nav>
  );
}

function DayLink({
  tripId,
  day,
  shown,
  label,
  children,
}: {
  tripId: string;
  day: string;
  shown: boolean;
  label: string;
  children: React.ReactNode;
}) {
  return (
    <Link
      to="/trips/$tripId"
      params={{ tripId }}
      search={{ day }}
      // Back goes to the list, not through every day that was looked at.
      replace
      resetScroll={false}
      aria-label={label}
      aria-current={shown ? "page" : undefined}
      data-shown={shown}
      className={`${CHIP} ${shown ? CHIP_SHOWN : CHIP_OTHER}`}
    >
      {children}
    </Link>
  );
}
