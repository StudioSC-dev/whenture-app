import type { ReactNode } from "react";
import type { Itinerary } from "../../api/trips.ts";
import {
  type Booking,
  type BookingEnd,
  type BookingPart,
  endWords,
  printedTime,
} from "./booking-labels.ts";
import { dayDate } from "./labels.ts";
import { priceText } from "./price.ts";
import { CARD } from "./ui.tsx";

function Fact({ name, children }: { name: string; children: ReactNode }) {
  return (
    <div>
      <dt className="text-sm text-ink-dim">{name}</dt>
      <dd className="text-ink wrap-anywhere">{children}</dd>
    </div>
  );
}

/** One end of a part. Its zone is always named here: no day is on screen to tell it by. */
function EndDetails({
  words,
  end,
  from,
}: {
  words: string;
  end: BookingEnd;
  from?: string | undefined;
}) {
  const { date, name, airport, terminal, address } = end;
  const place = [airport, name].filter(Boolean).join(", ");
  return (
    <div>
      <p className="text-sm font-semibold text-ink-soft">{words}</p>
      <p className="font-semibold text-ink">
        {dayDate(date)}, {date.slice(0, 4)}
      </p>
      <p className="text-ink first-letter:uppercase">{printedTime(end, null, from)}</p>
      {place ? <p className="text-ink-soft wrap-anywhere">{place}</p> : null}
      {terminal ? <p className="text-ink-soft wrap-anywhere">Terminal {terminal}</p> : null}
      {address ? <p className="text-ink-soft wrap-anywhere">{address}</p> : null}
    </div>
  );
}

/** When and where, one card for each flight, train or stay. */
export function PartCards({ type, parts }: { type: string; parts: readonly BookingPart[] }) {
  const words = endWords(type);
  return (
    <ol aria-label="Dates and times" className="flex flex-col gap-3">
      {parts.map(({ number, start, end }, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: a part has no id, and the list is only shown
        <li key={index} className={`${CARD} flex flex-col gap-3 p-4`}>
          {number ? <p className="text-lg font-semibold text-ink wrap-anywhere">{number}</p> : null}
          <EndDetails words={words.start} end={start} />
          {end ? <EndDetails words={words.end} end={end} from={start.date} /> : null}
        </li>
      ))}
    </ol>
  );
}

/** Everything else a booking holds. What isn't known is left out. */
export function BookingFacts({ booking, plan }: { booking: Booking; plan: Itinerary }) {
  const { provider, confirmationCode, price, paid, note, stopIds } = booking;
  const stops = plan.stops.filter(({ id }) => stopIds.includes(id));
  return (
    <dl className={`${CARD} flex flex-col gap-3 p-4`}>
      {provider ? <Fact name="Booked with">{provider}</Fact> : null}
      {confirmationCode ? <Fact name="Confirmation code">{confirmationCode}</Fact> : null}
      <Fact name="Total price for everyone">
        {price === null
          ? "Not entered"
          : `${price.currency} ${priceText(price.amountMinor, price.currency)}`}
      </Fact>
      <Fact name="Payment">{paid ? "Already paid" : "Not paid yet"}</Fact>
      {note ? (
        <Fact name="Note">
          <span className="whitespace-pre-line">{note}</span>
        </Fact>
      ) : null}
      <Fact name="Planned stops it covers">
        {stops.length === 0
          ? "None"
          : stops.map(({ id, title, date }) => (
              <span key={id} className="block">
                {title}, {date === null ? "no day yet" : dayDate(date)}
              </span>
            ))}
      </Fact>
    </dl>
  );
}
