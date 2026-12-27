# 0002: How a booking is stored, linked and counted

Date: 2026-12-19. Status: accepted.

## Problem

A trip needs its reservations: flights, hotels, trains, restaurants, activities and others. Each must keep its times as printed on the ticket, cover the stops it is for, and replace the estimate in the budget exactly once. The schema already had `booking`, `flight_segment`, `booking_traveler`, `stop.booking_id` and the cost source `booking`, and nothing wrote them.

## Decision

**Typed details, not `flight_segment`.** One booking is one row. Its title, parts, price, paid and note are in `booking.details` with `details_version` 1, checked by one zod schema (`BookingDetails`) when written and when read. A part has a start and an optional end, each with a local date, a local time if known, and an IANA zone. Every type has the same shape; the rules that differ by type are in the trip service. A connecting or return ticket is one booking with its flights in order, because it has one code and one price.

**One link to the plan.** `stop.booking_id` is the only link. A booking can cover several stops and a stop has at most one booking. Cancelling or removing a booking clears every link to it, those of removed stops included, so a restored stop never points at a dead booking.

**A tolerance for clock changes.** Printed times are stored unchanged. Only the order check turns them into moments, and a local time can mean two when the clock goes back, or none when it skips. `localInstants` in `packages/core` gives the earliest and the latest moment, using the offsets on both sides of the change. A pair is refused only when no reading puts it in order. Each neighbouring pair is checked on its own: this catches typing mistakes and doesn't prove that one reading fits the whole chain.

**The price replaces estimates through the link.** A live, confirmed booking with a price has one live `cost_item`: source `booking`, `source_id` the booking's id, no `estimate_key`. It replaces the estimates of all live stops linked to the booking, only when the stop, the booking and the cost are in the same trip and the cost counts. In every other state the row is soft-deleted, and counting again revives it. `(source, source_id)` is unique over all trips, so a key held by another trip's cost is a conflict and that row is never changed.

**`restaurant` is a booking type.** Stored as another type it would lose the food category. `car` stays in the enum and the API refuses it.

## Rejected

- **A `flight_segment` row per flight:** it holds flights only, so trains and hotels would need a second shape, and every write and read would cover two tables. It stays for live flight status, which needs its own index.
- **Filling `starts_at` and `ends_at`:** a moment can't give back the printed time, and a repeated hour has two. They would be a second copy to keep in step.
- **An `estimate_key` on the booking's cost:** it names one estimate, and a booking can cover several stops.
- **Splitting the price over the stops:** it invents amounts nobody paid.
- **Refusing a time the clock repeats or skips:** the person can't change what their ticket says, so a refusal would block the booking.

## Consequences

- With no stop linked, the price and the estimate both count until the person links them.
- Details can't be filtered in SQL. A field that needs it becomes a column.
- A change to the shape of the details needs version 2 and a rule for reading version 1. A row with an unknown version, or details that fail the check, is an error that names only the booking's id.
