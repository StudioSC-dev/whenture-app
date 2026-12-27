import { StopAddChange, StopKind } from "@whenture/contracts";
import type { TripChange } from "../../api/trips.ts";
import type { Stop } from "./days.ts";

/** What the stop form holds, as typed. */
export interface StopValues {
  title: string;
  kind: string;
  /** `HH:MM`, or empty for no fixed time. */
  time: string;
  /** Minutes, as typed. */
  duration: string;
  note: string;
}

export type StopErrors = Partial<Record<keyof StopValues, string>>;

export const NEW_STOP: StopValues = {
  title: "",
  kind: "activity",
  time: "",
  duration: "60",
  note: "",
};

export function stopValues(stop: Stop): StopValues {
  return {
    title: stop.title,
    kind: stop.kind,
    time: stop.fixedStartLocal ?? "",
    duration: String(stop.durationMin),
    note: stop.note ?? "",
  };
}

/** The kinds to offer. A kind this app doesn't know yet stays in the list while it is selected. */
export function kindOptions(selected: string): string[] {
  const known: string[] = [...StopKind.options];
  return known.includes(selected) ? known : [...known, selected];
}

function minutesOf(duration: string): number | null {
  const text = duration.trim();
  return /^\d+$/.test(text) ? Number(text) : null;
}

/** Checks what was typed against the API's own rules for a stop. */
export function stopErrors(values: StopValues): StopErrors {
  const { title, durationMin, note } = StopAddChange.shape;
  const errors: StopErrors = {};
  if (!title.safeParse(values.title).success) {
    errors.title =
      values.title.trim() === "" ? "Enter a title" : "Keep the title to 200 characters";
  }
  const minutes = minutesOf(values.duration);
  if (minutes === null || !durationMin.safeParse(minutes).success) {
    errors.duration = "Enter minutes, from 0 to 1440";
  }
  if (!note.safeParse(values.note).success) errors.note = "Keep the note to 4,000 characters";
  return errors;
}

function noteOf(text: string): string | null {
  return text.trim() === "" ? null : text;
}

/** A new stop. It carries no zone: the server gives it the day's. */
export function addStop(
  values: StopValues,
  at: { id: string; date: string | null; afterStopId: string | null },
): TripChange {
  return {
    type: "stop.add",
    ...at,
    title: values.title.trim(),
    kind: StopKind.parse(values.kind),
    durationMin: Number(values.duration),
    fixedStartLocal: values.time === "" ? null : values.time,
    note: noteOf(values.note),
  };
}

/**
 * The change from the values a form opened with to the values typed, or null when nothing changed.
 * Only changed fields are in it, so an edit made elsewhere to another field survives.
 */
export function updateStop(
  stopId: string,
  opened: StopValues,
  values: StopValues,
): TripChange | null {
  const title = values.title.trim();
  const note = noteOf(values.note);
  const changed = {
    ...(title !== opened.title ? { title } : {}),
    ...(values.kind !== opened.kind ? { kind: StopKind.parse(values.kind) } : {}),
    ...(Number(values.duration) !== Number(opened.duration)
      ? { durationMin: Number(values.duration) }
      : {}),
    ...(values.time !== opened.time
      ? { fixedStartLocal: values.time === "" ? null : values.time }
      : {}),
    ...(note !== noteOf(opened.note) ? { note } : {}),
  };
  return Object.keys(changed).length === 0 ? null : { type: "stop.update", stopId, ...changed };
}
