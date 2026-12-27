import type { BookingType } from "@whenture/contracts";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { Button } from "react-aria-components";
import type { Itinerary, TripChange } from "../../api/trips.ts";
import { useAirports } from "./airports.ts";
import { PartCards } from "./BookingDetails.tsx";
import {
  addBooking,
  addConnection,
  addReturn,
  type BookingErrors,
  type BookingValues,
  bookingErrors,
  bookingValues,
  freeStops,
  MAX_PARTS,
  MAX_STOPS,
  newBookingValues,
  type PartValues,
  TYPE_RULES,
  uncoveredEstimate,
  updateBooking,
} from "./booking-form.ts";
import { type Booking, knownType, statusWords } from "./booking-labels.ts";
import type { Stop } from "./days.ts";
import { bookingDraft, editBookingSlot, newBookingSlot, sameValues } from "./draft-forms.ts";
import { uuidv7 } from "./ids.ts";
import { dayDate, plainWords } from "./labels.ts";
import { PartFields } from "./PartFields.tsx";
import { currencyName } from "./price.ts";
import { SaveBar } from "./SaveBar.tsx";
import { isLocked } from "./saving.ts";
import {
  BUTTON_ADD,
  CARD,
  CheckField,
  Field,
  FieldError,
  focusFirstError,
  INPUT,
  InputField,
  ScreenTitle,
  SelectField,
  useTitleFocus,
} from "./ui.tsx";
import { RestoredNote, useDraft } from "./use-draft.tsx";
import { submitSave, useSaver } from "./use-saver.ts";

/** What the form is for. `booking` is the booking as it was when the form opened. */
export type BookingFormTask =
  | { kind: "add"; type: BookingType; day: string | undefined }
  | { kind: "edit"; booking: Booking };

interface BookingFormProps {
  task: BookingFormTask;
  /** The latest plan: the stops on offer follow it. */
  plan: Itinerary;
  reread: () => Promise<boolean>;
  onSaved: (bookingId: string, message: string) => void;
  /** Leaves with nothing saved, or after a result that isn't known. */
  onLeave: () => void;
}

/** Half a date or time reads as empty, so the phone's field has to be asked. */
function halfTyped(form: HTMLFormElement | null): BookingErrors {
  const fields = form?.querySelectorAll<HTMLInputElement>("input[type=date], input[type=time]");
  return Object.fromEntries(
    [...(fields ?? [])]
      .filter(({ validity }) => validity.badInput)
      .map(({ name, type }) => [name, `Enter the whole ${type}, or delete all of it`]),
  );
}

/**
 * Adds or edits one booking. What is typed is kept as a draft, and an add form opened again from
 * another day still opens with the day it was first opened from.
 */
export function BookingForm({ task, plan, reread, onSaved, onLeave }: BookingFormProps) {
  const type = task.kind === "add" ? task.type : task.booking.bookingType;
  const known = knownType(type);
  // Fetched once for the whole form, only for a flight.
  const airports = useAirports(known === "flight");
  const draft = useDraft(
    task.kind === "add"
      ? newBookingSlot(plan.trip.id, task.type)
      : editBookingSlot(plan.trip.id, task.booking.id),
    bookingDraft(type),
  );
  const [opened] = useState<BookingValues>(
    () =>
      draft.restored?.opened ??
      (task.kind === "add"
        ? newBookingValues(task.type, plan, task.day)
        : bookingValues(task.booking, plan.trip.homeCurrency)),
  );
  const [values, setValues] = useState(() => draft.restored?.values ?? opened);
  useEffect(() => draft.keep(opened, values, !sameValues(opened, values)), [draft, opened, values]);
  /** The fields that were wrong at the last Save and haven't been changed since. */
  const [wrong, setWrong] = useState<readonly string[]>([]);
  const [half, setHalf] = useState<BookingErrors>({});
  const form = useRef<HTMLFormElement>(null);
  const saver = useSaver({
    draft,
    reread,
    // From the request, so a save sent again after a reload ends the same way. The values are
    // locked while it is sent.
    onSaved: (write) => {
      const [sent] = write.kind === "changes" ? write.body.changes : [];
      const name = values.title.trim();
      if (sent?.type === "booking.add") onSaved(sent.id, `Added ${name}`);
      if (sent?.type === "booking.update") onSaved(sent.bookingId, `Saved ${name}`);
    },
  });
  const locked = isLocked(saver.state);
  const leave = () => {
    draft.drop();
    onLeave();
  };

  // The currency the booking had when the form first opened may stay, even one this browser doesn't
  // know. After a reload that is the restored one, whatever another device has stored since.
  const kept = task.kind === "edit" && opened.price.trim() !== "" ? opened.currency : undefined;
  const check = () => bookingErrors(type, values, kept);
  // A message goes as soon as it is no longer true, also when another field was corrected.
  const errors: BookingErrors = {};
  if (wrong.length > 0) {
    const now = { ...check(), ...half };
    for (const field of wrong) if (now[field] !== undefined) errors[field] = now[field];
  }

  /** `field` is as `BookingErrors` names it. */
  const change = (field: string, next: Partial<BookingValues>) => {
    setValues((now) => ({ ...now, ...next }));
    setWrong((now) => now.filter((name) => name !== field));
    setHalf(({ [field]: _fixed, ...rest }) => rest);
  };
  const set = (field: "title" | "provider" | "code" | "price" | "currency" | "note") => ({
    value: values[field],
    onChange: (value: string) => change(field, { [field]: value }),
    error: errors[field],
  });

  const free = freeStops(plan, task.kind === "edit" ? task.booking.id : null);

  const addPart = (parts: PartValues[]) => {
    change("parts", { parts });
    const key = parts.at(-1)?.key;
    requestAnimationFrame(() => {
      form.current?.querySelector<HTMLElement>(`[data-part="${key}"] input`)?.focus();
    });
  };
  const removePart = (key: string) => {
    change("parts", { parts: values.parts.filter((part) => part.key !== key) });
    requestAnimationFrame(() => {
      form.current?.querySelector<HTMLElement>("[data-add-part]")?.focus();
    });
  };

  const save = () => {
    const unfinished = halfTyped(form.current);
    const found = { ...check(), ...unfinished };
    setHalf(unfinished);
    setWrong(Object.keys(found));
    if (Object.keys(found).length > 0) {
      requestAnimationFrame(() => focusFirstError(form.current));
      return;
    }
    const changeTrip = (one: TripChange) => ({
      kind: "changes" as const,
      tripId: plan.trip.id,
      body: { changes: [one] },
    });
    if (task.kind === "add") {
      void saver.save(() => changeTrip(addBooking(task.type, values, { id: uuidv7(), free })));
      return;
    }
    const update = updateBooking(task.booking.id, opened, values, free);
    if (update === null) {
      leave();
      return;
    }
    void saver.save(() => changeTrip(update));
  };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    submitSave(event.currentTarget, saver, save);
  };

  const title = useTitleFocus();
  const noun = known === null || known === "other" ? "booking" : known;
  const journey = known !== null && TYPE_RULES[known].chain;
  const several = values.parts.length > 1;
  const statuses = ["pending_confirm", "confirmed"];
  if (!statuses.includes(opened.status)) statuses.push(opened.status);
  return (
    <>
      <ScreenTitle ref={title}>
        {task.kind === "add" ? "Add" : "Edit"} {noun}
      </ScreenTitle>
      <RestoredNote draft={draft} unanswered={saver.state.phase === "unknown"} />
      <form ref={form} noValidate onSubmit={submit} className="flex flex-col gap-5">
        <fieldset disabled={locked} className="flex min-w-0 flex-col gap-5">
          <InputField label="Title" {...set("title")} />
          <InputField label="Booked with (optional)" {...set("provider")} />
          <InputField label="Confirmation code (optional)" capitals {...set("code")} />
          {known === null ? (
            <div className="flex flex-col gap-2">
              <PartCards type={type} parts={task.kind === "edit" ? task.booking.parts : []} />
              <p className="text-ink-dim">These dates can't be changed here.</p>
            </div>
          ) : (
            values.parts.map((part, index) => (
              <PartFields
                key={part.key}
                type={known}
                part={part}
                title={several ? `${plainWords(known)} ${index + 1}` : null}
                errors={errors}
                isDisabled={locked}
                airports={airports}
                onChange={(field, next) =>
                  change(field, {
                    parts: values.parts.map((one) => (one.key === part.key ? next : one)),
                  })
                }
                onUpdate={(update, filled) => {
                  setValues((now) => ({
                    ...now,
                    parts: now.parts.map((one) => (one.key === part.key ? update(one) : one)),
                  }));
                  // A filled date or time is whole again; other fields keep their messages.
                  setHalf((now) =>
                    Object.fromEntries(
                      Object.entries(now).filter(([field]) => !filled.includes(field)),
                    ),
                  );
                }}
                onRemove={() => removePart(part.key)}
              />
            ))
          )}
          {journey && values.parts.length < MAX_PARTS ? (
            <div className="flex gap-3">
              <Button
                data-add-part
                isDisabled={locked}
                className={BUTTON_ADD}
                onPress={() => addPart(addConnection(values.parts))}
              >
                Add connection
              </Button>
              <Button
                isDisabled={locked}
                className={BUTTON_ADD}
                onPress={() => addPart(addReturn(values.parts))}
              >
                Add return
              </Button>
            </div>
          ) : null}
          <div>
            <div className="grid grid-cols-[2fr_1fr] gap-3">
              <InputField
                label="Total price (optional)"
                inputMode="decimal"
                hint="For everyone"
                {...set("price")}
              />
              <InputField
                label="Currency"
                capitals
                hint={currencyName(values.currency.trim().toUpperCase()) ?? undefined}
                {...set("currency")}
              />
            </div>
            <CheckField
              label="Already paid"
              checked={values.paid}
              onChange={(paid) => change("paid", { paid })}
            />
          </div>
          <Field label="Note (optional)" error={errors.note}>
            {(field) => (
              <textarea
                {...field}
                rows={3}
                value={values.note}
                onChange={(event) => change("note", { note: event.target.value })}
                className={`${INPUT} resize-none`}
              />
            )}
          </Field>
          <StopChoice
            free={free}
            chosen={values.stopIds}
            uncovered={uncoveredEstimate(type, values, free)}
            onChange={(stopIds) => change("stopIds", { stopIds })}
          />
          <SelectField
            label="Status"
            value={values.status}
            options={statuses.map((status) => ({ value: status, label: statusWords(status) }))}
            onChange={(status) => change("status", { status })}
          />
        </fieldset>
        <SaveBar saver={saver} label="Save" onCancel={leave} onClose={leave} />
      </form>
    </>
  );
}

/** The planned stops a booking can cover: the ones no other booking does. */
function StopChoice({
  free,
  chosen,
  uncovered,
  onChange,
}: {
  free: readonly Stop[];
  chosen: readonly string[];
  /** A stop whose estimate the price may count alongside. */
  uncovered: Stop | null;
  onChange: (stopIds: string[]) => void;
}) {
  const [full, setFull] = useState(false);
  const fullId = useId();
  const toggle = (id: string, checked: boolean) => {
    const tooMany = checked && chosen.length >= MAX_STOPS;
    setFull(tooMany);
    if (tooMany) return;
    onChange(checked ? [...chosen, id] : chosen.filter((one) => one !== id));
  };
  return (
    <fieldset className={`${CARD} flex min-w-0 flex-col p-4`}>
      <legend className="sr-only">Planned stops this booking covers</legend>
      <p aria-hidden="true" className="font-semibold text-ink">
        Planned stops this booking covers
      </p>
      {free.length === 0 ? <p className="text-ink-dim">No planned stops to choose from</p> : null}
      {free.map(({ id, title, date }) => (
        <CheckField
          key={id}
          label={title}
          hint={date === null ? "No day yet" : dayDate(date)}
          checked={chosen.includes(id)}
          onChange={(checked) => toggle(id, checked)}
          describedBy={full ? fullId : undefined}
        />
      ))}
      <div role="alert">
        {full ? (
          <FieldError id={fullId}>{`A booking can cover up to ${MAX_STOPS} stops`}</FieldError>
        ) : null}
      </div>
      <div aria-live="polite">
        {uncovered ? (
          <p className="mt-2 rounded-xl bg-warn-tint p-3 text-warn">
            If confirmed, this price may count alongside the estimate of {uncovered.title}. Choose
            it if this booking covers it.
          </p>
        ) : null}
      </div>
    </fieldset>
  );
}
