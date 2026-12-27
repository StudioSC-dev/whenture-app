import { describe, expect, test, vi } from "vitest";
import {
  anyStopDraft,
  editTripSlot,
  moveDraft,
  NEW_TRIP_SLOT,
  stopDraft,
  stopSlot,
  stopSlots,
  tripDraft,
} from "../../src/routes/trips/draft-forms.ts";
import { createDrafts, type Drafts } from "../../src/routes/trips/drafts.ts";
import { uuidv7 } from "../../src/routes/trips/ids.ts";
import type { StopTask } from "../../src/routes/trips/StopDialog.tsx";
import { NEW_STOP, stopValues } from "../../src/routes/trips/stop-form.ts";
import { tripValues } from "../../src/routes/trips/trip-edit.ts";
import type { TripValues } from "../../src/routes/trips/trip-form.ts";
import { plan, stop } from "./plan.ts";

const [ONE, TWO] = [uuidv7(), uuidv7()];
const TRIP = uuidv7();
const opened: TripValues = tripValues(plan());
const typed: TripValues = { ...opened, title: "Spring in Tokyo" };
const request = {
  kind: "changes" as const,
  tripId: TRIP,
  body: { changes: [{ type: "trip.update" as const, title: "Spring in Tokyo" }] },
};
const pending = { key: uuidv7(), request, firstSentAt: 1_800_000_000_000 };
/** The form the request above is from. */
const SLOT = editTripSlot(TRIP);

/** A tab's session storage. `reload` is a new page in the same tab. */
function tab() {
  const held = new Map<string, string>();
  const storage = {
    getItem: vi.fn((key: string) => held.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => void held.set(key, value)),
    removeItem: vi.fn((key: string) => void held.delete(key)),
  };
  const reload = () => createDrafts(() => storage as unknown as Storage);
  const only = () => {
    expect(held.size).toBeLessThanOrEqual(1);
    return [...held][0] ?? null;
  };
  return { held, storage, reload, only };
}

const openTrip = (drafts: Drafts, userId: string | null = ONE, slot = SLOT) =>
  drafts.open(userId, slot, tripDraft);

describe("a draft survives a reload", () => {
  test("with what the form opened with, what was typed, and the request without an answer", () => {
    const { reload, held } = tab();
    const draft = openTrip(reload());
    expect(draft.restored).toBeNull();
    draft.keep(opened, typed, true);
    expect(openTrip(reload())).toMatchObject({ restored: { opened, values: typed } });
    expect(openTrip(reload()).pending()).toBeNull();
    draft.remember(pending);
    const again = openTrip(reload());
    expect(again.restored).toEqual({ opened, values: typed });
    expect(again.pending()).toEqual(pending);
    expect(held.size).toBe(1);
  });

  test("a request is stored also when nothing was typed, as when a stop is removed", () => {
    const { reload } = tab();
    const draft = openTrip(reload());
    draft.keep(opened, opened, false);
    draft.remember(pending);
    expect(openTrip(reload()).pending()).toEqual(pending);
    draft.remember(null);
    expect(openTrip(reload()).restored).toBeNull();
  });

  test("each form has its own, and one trip's dialogs are listed", () => {
    const { reload } = tab();
    const drafts = reload();
    const lunch = stop(uuidv7());
    const tasks: StopTask[] = [
      { kind: "add", date: "2027-10-04", zone: "Asia/Tokyo" },
      { kind: "edit", stop: lunch },
      { kind: "move", stop: lunch },
    ];
    const place = { date: "2027-10-05", afterStopId: null };
    for (const task of tasks) {
      const values = task.kind === "move" ? place : { ...NEW_STOP, title: "Lunch" };
      drafts.open(ONE, stopSlot(TRIP, task), anyStopDraft).keep(task, values, true);
    }
    openTrip(drafts, ONE, editTripSlot(TRIP)).keep(opened, typed, true);
    const other: StopTask = { kind: "add", date: null, zone: "Asia/Tokyo" };
    drafts.open(ONE, stopSlot(uuidv7(), other), anyStopDraft).keep(other, NEW_STOP, true);

    const list = reload().list(ONE, stopSlots(TRIP), anyStopDraft);
    expect(list.map(({ opened: task }) => task)).toEqual(tasks);
    expect(list.map(({ pending: sent }) => sent)).toEqual([false, false, false]);
    expect(reload().list(TWO, stopSlots(TRIP), anyStopDraft)).toEqual([]);
    expect(reload().list(null, stopSlots(TRIP), anyStopDraft)).toEqual([]);
  });

  test("a zone field left empty in the middle of a search fills itself again", () => {
    const { reload } = tab();
    const [first, second] = opened.cities;
    if (first === undefined || second === undefined) throw new Error("the plan has two cities");
    const { savedZone: _savedZone, ...unsaved } = second;
    const cities = [
      { ...first, zone: { kind: "cleared" as const } },
      { ...unsaved, zone: { kind: "cleared" as const } },
    ];
    openTrip(reload()).keep(opened, { ...opened, cities }, true);
    expect(openTrip(reload()).restored?.values.cities.map(({ zone }) => zone)).toEqual([
      { kind: "picked", zone: first.savedZone },
      { kind: "auto" },
    ]);
  });
});

describe("a draft belongs to one traveler", () => {
  test("another traveler gets an empty form, and what they type replaces the draft", () => {
    const { reload, only } = tab();
    openTrip(reload()).keep(opened, typed, true);
    const theirs = openTrip(reload(), TWO);
    expect(theirs.restored).toBeNull();
    expect(theirs.pending()).toBeNull();
    theirs.keep(opened, { ...opened, title: "Mine" }, true);
    expect(only()?.[1]).not.toContain("Spring in Tokyo");
    expect(openTrip(reload()).restored).toBeNull();
  });

  test("confirming another traveler deletes it, and confirming the same one doesn't", () => {
    const { reload, only } = tab();
    openTrip(reload()).keep(opened, typed, true);
    reload().keepOnly(ONE);
    expect(openTrip(reload()).restored).not.toBeNull();
    reload().keepOnly(TWO);
    expect(only()).toBeNull();
  });

  test("with nobody confirmed nothing is shown or kept", () => {
    const { reload, only } = tab();
    const draft = openTrip(reload(), null);
    draft.keep(opened, typed, true);
    draft.remember(pending);
    expect(only()).toBeNull();
    openTrip(reload()).keep(opened, typed, true);
    expect(openTrip(reload(), null).restored).toBeNull();
  });
});

describe("a draft is deleted", () => {
  test("when the form is left, when it was saved, on Discard and on sign-out", () => {
    const ways: ((draft: ReturnType<typeof openTrip>, drafts: Drafts) => void)[] = [
      (draft) => draft.drop(),
      (draft) => {
        draft.remember(pending);
        draft.applied();
      },
      (_draft, drafts) => drafts.discard(ONE, SLOT),
      (_draft, drafts) => drafts.forgetAll(),
      (draft) => draft.keep(opened, opened, false),
    ];
    for (const way of ways) {
      const { reload, only } = tab();
      const drafts = reload();
      const draft = openTrip(drafts);
      draft.keep(opened, typed, true);
      expect(only()).not.toBeNull();
      way(draft, drafts);
      expect(only(), String(way)).toBeNull();
    }
  });

  test("and nothing the closing form still does brings it back", () => {
    const { reload, only } = tab();
    const draft = openTrip(reload());
    draft.keep(opened, typed, true);
    draft.drop();
    draft.keep(opened, typed, true);
    draft.remember(pending);
    expect(only()).toBeNull();
  });

  test("a late answer brings nothing back after a sign-out", () => {
    for (const answer of ["refused", "applied"] as const) {
      const { reload, only } = tab();
      const drafts = reload();
      const draft = openTrip(drafts);
      draft.keep(opened, typed, true);
      draft.remember(pending);
      drafts.forgetAll();
      if (answer === "refused") draft.remember(null);
      else draft.applied();
      expect(only(), answer).toBeNull();
    }
  });

  test("a late answer leaves a newer draft of the same form alone", () => {
    const { reload } = tab();
    const left = openTrip(reload());
    left.keep(opened, typed, true);
    left.remember(pending);
    const drafts = reload();
    drafts.discard(ONE, SLOT);
    openTrip(drafts).keep(opened, { ...opened, title: "Newer" }, true);
    left.applied();
    left.remember(null);
    expect(openTrip(reload()).restored?.values.title).toBe("Newer");
  });
});

describe("a storage that can't be used never breaks a form", () => {
  const use = (drafts: Drafts) => {
    const draft = openTrip(drafts);
    expect(draft.restored).toBeNull();
    draft.keep(opened, typed, true);
    draft.remember(pending);
    expect(draft.pending()).toEqual(pending);
    expect(drafts.list(ONE, "", tripDraft)).toEqual([]);
    draft.remember(null);
    draft.applied();
    draft.drop();
    drafts.discard(ONE, SLOT);
    drafts.keepOnly(TWO);
    drafts.forgetAll();
  };
  const fail = () => {
    throw new DOMException("no", "SecurityError");
  };

  test("blocked: even looking at it throws", () => {
    use(createDrafts(fail));
  });

  test("every call throws", () => {
    use(createDrafts(() => ({ getItem: fail, setItem: fail, removeItem: fail }) as never));
  });

  test("full: the older draft goes, so it can't offer what was sent since", () => {
    const { reload, storage, only } = tab();
    const draft = openTrip(reload());
    draft.keep(opened, typed, true);
    storage.setItem.mockImplementation(fail);
    draft.remember(pending);
    expect(only()).toBeNull();
    expect(draft.pending()).toEqual(pending);
  });

  test("anything unreadable in it is no draft", () => {
    const { reload, held } = tab();
    const draft = openTrip(reload());
    draft.keep(opened, typed, true);
    draft.remember(pending);
    const [key = "", good = ""] = [...held][0] ?? [];
    expect(openTrip(reload()).restored).not.toBeNull();
    const broken = (change: (stored: Record<string, never>) => void) => {
      const stored = JSON.parse(good);
      change(stored);
      return JSON.stringify(stored);
    };
    const bad = [
      "",
      "{",
      "null",
      "[]",
      '"text"',
      good.slice(0, -5),
      broken((stored) => Object.assign(stored, { version: 0 })),
      broken((stored) => Object.assign(stored, { forms: null })),
      broken((stored) => Object.assign(stored, { forms: { [SLOT]: null } })),
      good.replace('"Spring in Tokyo"', "7"),
      good.replace(/"opened":\{/, '"opened":null,"was":{'),
      good.replace('"kind":"changes"', '"kind":"other"'),
      good.replace('"trip.update"', '"trip.rename"'),
      good.replace(String(pending.firstSentAt), '"yesterday"'),
      good.replace(/"startDate":"[^"]*"/, '"startDate":"soon"'),
    ];
    for (const text of bad) {
      expect(text).not.toBe(good);
      held.set(key, text);
      expect(openTrip(reload()).restored, text).toBeNull();
      expect(reload().list(ONE, "", tripDraft), text).toEqual([]);
    }
  });

  test("a dialog's draft is checked too", () => {
    const lunch = stop(uuidv7());
    const add = { kind: "add", date: "2027-10-04", zone: "Asia/Tokyo" };
    const values = { ...NEW_STOP, title: "Lunch" };
    const place = { date: null, afterStopId: null };
    const move: StopTask = { kind: "move", stop: lunch };
    /** The slot the task is kept in, and for what has no slot, the start of all of them. */
    const slotOf = (task: unknown) => {
      try {
        return stopSlot(TRIP, task as StopTask);
      } catch {
        return stopSlots(TRIP);
      }
    };
    expect(stopDraft(add, values, null, slotOf(add))).toEqual({ opened: add, values });
    expect(moveDraft(move, place, null, slotOf(move))).not.toBeNull();
    expect(moveDraft(move, null, null, slotOf(move))).not.toBeNull();
    for (const [task, what] of [
      [{ ...add, date: "soon" }, values],
      [{ ...add, zone: "Nowhere" }, values],
      [{ kind: "edit", stop: { ...lunch, title: 1 } }, values],
      [{ kind: "edit" }, values],
      [add, { title: "Lunch" }],
      [add, null],
      [null, values],
      [
        { kind: "move", stop: lunch },
        { date: "soon", afterStopId: null },
      ],
      [{ kind: "move", stop: lunch }, values],
    ]) {
      expect(anyStopDraft(task, what, null, slotOf(task)), JSON.stringify([task, what])).toBeNull();
    }
  });
});

describe("a stored dialog is the one its slot is for", () => {
  const [lunch, breakfast] = [stop(uuidv7()), stop(uuidv7())];
  const add: StopTask = { kind: "add", date: "2027-10-05", zone: "Asia/Tokyo" };
  const noDay: StopTask = { kind: "add", date: null, zone: "Asia/Tokyo" };
  const editLunch: StopTask = { kind: "edit", stop: lunch };
  const moveLunch: StopTask = { kind: "move", stop: lunch };
  const values = { ...NEW_STOP, title: "Ramen" };
  const place = { date: "2027-10-06", afterStopId: null };
  const valuesOf = (task: StopTask) => (task.kind === "move" ? place : values);

  test("each dialog comes back from its own slot", () => {
    for (const task of [add, noDay, editLunch, moveLunch]) {
      const slot = stopSlot(TRIP, task);
      expect(anyStopDraft(task, valuesOf(task), null, slot), slot).toEqual({
        opened: task,
        values: valuesOf(task),
      });
    }
  });

  test("a dialog, stop or day other than its slot's is no draft, and the form opens empty", () => {
    const misfit: [string, StopTask, StopTask][] = [
      ["Edit Lunch kept as Add stop", editLunch, add],
      ["Add stop kept as Edit Lunch", add, editLunch],
      ["Move Lunch kept as Edit Lunch", moveLunch, editLunch],
      ["Edit Lunch kept as Move Lunch", editLunch, moveLunch],
      ["Move Lunch kept as Move Breakfast", moveLunch, { kind: "move", stop: breakfast }],
      ["Edit Lunch kept as Edit Breakfast", editLunch, { kind: "edit", stop: breakfast }],
      ["Add on one day kept as another day", add, { ...add, date: "2027-10-06" }],
      ["Add on a day kept as one with no day", noDay, add],
      ["Add with no day kept as one on a day", add, noDay],
    ];
    for (const [name, slotFor, task] of misfit) {
      const slot = stopSlot(TRIP, slotFor);
      expect(anyStopDraft(task, valuesOf(task), null, slot), name).toBeNull();
      const { reload } = tab();
      reload()
        .open(ONE, slot, anyStopDraft)
        .keep(task, valuesOf(task) as never, true);
      expect(reload().open(ONE, slot, anyStopDraft).restored, name).toBeNull();
      expect(reload().list(ONE, stopSlots(TRIP), anyStopDraft), name).toEqual([]);
    }
  });
});

describe("a stored request belongs to the form it is stored for", () => {
  const lunch = stop(uuidv7());
  const add: StopTask = { kind: "add", date: "2027-10-05", zone: "Asia/Tokyo" };
  const noDay: StopTask = { kind: "add", date: null, zone: "Asia/Tokyo" };
  const move: StopTask = { kind: "move", stop: lunch };
  const editLunch: StopTask = { kind: "edit", stop: lunch };
  const values = { ...NEW_STOP, title: "Ramen" };
  const place = { date: "2027-10-06", afterStopId: null };
  const changes = (tripId: string, ...list: object[]) => ({
    kind: "changes",
    tripId,
    body: { changes: list },
  });
  const create = {
    kind: "create",
    body: { id: uuidv7(), title: "Hanami", cities: [] },
  };
  const addRamen = {
    type: "stop.add",
    id: uuidv7(),
    date: "2027-10-05",
    afterStopId: null,
    title: "Ramen",
    kind: "food",
    durationMin: 60,
    fixedStartLocal: null,
    note: null,
  };
  const moveLunch = { type: "stop.move", stopId: lunch.id, date: "2027-10-06", afterStopId: null };
  const rename = { type: "trip.update", title: "Elsewhere" };
  type Case = [string, string, unknown, unknown, object];
  const forms: Record<string, [string, typeof tripDraft | typeof anyStopDraft, unknown, unknown]> =
    {
      new: [NEW_TRIP_SLOT, tripDraft, opened, typed],
      edit: [SLOT, tripDraft, opened, typed],
      add: [stopSlot(TRIP, add), anyStopDraft, add, values],
      noDay: [stopSlot(TRIP, noDay), anyStopDraft, noDay, values],
      move: [stopSlot(TRIP, move), anyStopDraft, move, place],
      editStop: [stopSlot(TRIP, editLunch), anyStopDraft, editLunch, stopValues(lunch)],
    };
  const fits: Case[] = [
    ["New trip sends a create", "new", null, null, create],
    ["Edit trip sends its trip's changes", "edit", null, null, changes(TRIP, rename)],
    ["Add stop sends a stop.add", "add", null, null, changes(TRIP, addRamen)],
    ["Move sends a stop.move", "move", null, null, changes(TRIP, moveLunch)],
  ];
  const misfits: Case[] = [
    ["New trip with a change", "new", null, null, changes(TRIP, rename)],
    ["Edit trip with a create", "edit", null, null, create],
    ["Edit trip for another trip", "edit", null, null, changes(uuidv7(), rename)],
    [
      "Edit trip for a trip whose id starts the same",
      "edit",
      null,
      null,
      changes(`${TRIP}/edit`, rename),
    ],
    ["Add stop for another trip", "add", null, null, changes(uuidv7(), addRamen)],
    ["Add stop with a trip change", "add", null, null, changes(TRIP, rename)],
    ["Add stop with a create", "add", null, null, create],
    ["Move with a stop.add", "move", null, null, changes(TRIP, moveLunch, addRamen)],
    [
      "Edit trip with a day.set",
      "edit",
      null,
      null,
      changes(TRIP, { type: "day.set", date: "2027-10-05", theme: "x" }),
    ],
  ];

  const store = (form: string, sent: object) => {
    const [slot, check, start, typedIn] = forms[form] as (typeof forms)[string];
    const { reload, held } = tab();
    const draft = reload().open(ONE, slot, check as typeof anyStopDraft);
    draft.keep(start as never, typedIn as never, true);
    const stored = { key: uuidv7(), request: sent, firstSentAt: 1_800_000_000_000 };
    draft.remember(stored as never);
    const text = [...held.values()][0] ?? "";
    return { reload, slot, check: check as typeof anyStopDraft, stored, text };
  };

  test("a request from that form comes back with its key and body as they were", () => {
    for (const [name, form, , , sent] of fits) {
      const { reload, slot, check, stored, text } = store(form, sent);
      const again = reload().open(ONE, slot, check);
      expect(again.restored, name).not.toBeNull();
      expect(JSON.stringify(again.pending()), name).toBe(JSON.stringify(stored));
      expect(text, name).toContain(JSON.stringify(stored));
    }
  });

  /** Whether a draft whose request is `sent` comes back in `form`. */
  const restores = (form: string, sent: object) => {
    const { reload, slot, check } = store(form, sent);
    return reload().open(ONE, slot, check).pending() !== null;
  };
  const note = (stopId: string) => ({ type: "stop.update", stopId, note: "Window seat" });
  const removeOf = (stopId: string) => ({ type: "stop.remove", stopId });

  test("Add stop takes one stop.add, and Edit stop a change to its own stop", () => {
    const other = uuidv7();
    expect(restores("add", changes(TRIP, addRamen))).toBe(true);
    expect(restores("noDay", changes(TRIP, { ...addRamen, date: null }))).toBe(true);
    expect(restores("noDay", changes(TRIP, addRamen)), "a day from no day").toBe(false);
    expect(restores("editStop", changes(TRIP, note(lunch.id)))).toBe(true);
    expect(restores("editStop", changes(TRIP, removeOf(lunch.id)))).toBe(true);
    const misfit: [string, string, object][] = [
      ["Add stop for another day", "add", changes(TRIP, { ...addRamen, date: "2027-10-06" })],
      ["Add stop with no day from a day", "add", changes(TRIP, { ...addRamen, date: null })],
      ["Add stop with an edit", "add", changes(TRIP, note(lunch.id))],
      ["Add stop with a removal", "add", changes(TRIP, removeOf(lunch.id))],
      ["Add stop with two stops", "add", changes(TRIP, addRamen, { ...addRamen, id: other })],
      ["Edit stop with a stop.add", "editStop", changes(TRIP, addRamen)],
      ["Edit stop for another stop", "editStop", changes(TRIP, note(other))],
      ["Edit stop removing another stop", "editStop", changes(TRIP, removeOf(other))],
      ["Edit stop with two changes", "editStop", changes(TRIP, note(lunch.id), removeOf(lunch.id))],
    ];
    for (const [name, form, sent] of misfit) expect(restores(form, sent), name).toBe(false);
  });

  test("Move takes a stop.move of its stop, then at most that stop's zone change", () => {
    const other = uuidv7();
    const zone = (stopId: string) => ({ type: "stop.update", stopId, tz: "Asia/Bangkok" });
    const moveOf = (stopId: string) => ({ ...moveLunch, stopId });
    const timed = (change: object) => ({ ...change, fixedStartLocal: "09:00" });
    const renamed = (change: object) => ({ ...change, title: "Brunch" });
    const withoutZone = ({ tz, ...rest }: { tz: string }) => ({
      ...rest,
      fixedStartLocal: "09:00",
    });
    expect(restores("move", changes(TRIP, moveLunch))).toBe(true);
    expect(restores("move", changes(TRIP, moveLunch, zone(lunch.id)))).toBe(true);
    const misfit: [string, object][] = [
      ["a lone edit", changes(TRIP, note(lunch.id))],
      ["a lone zone change", changes(TRIP, zone(lunch.id))],
      ["the zone change first", changes(TRIP, zone(lunch.id), moveLunch)],
      ["another stop's move", changes(TRIP, moveOf(other))],
      ["another stop's zone", changes(TRIP, moveLunch, zone(other))],
      ["two zone changes", changes(TRIP, moveLunch, zone(lunch.id), zone(lunch.id))],
      ["two moves", changes(TRIP, moveLunch, moveLunch)],
      ["a zone change that also sets a time", changes(TRIP, moveLunch, timed(zone(lunch.id)))],
      ["a zone change that also renames", changes(TRIP, moveLunch, renamed(zone(lunch.id)))],
      ["an update with no zone", changes(TRIP, moveLunch, withoutZone(zone(lunch.id)))],
    ];
    for (const [name, sent] of misfit) expect(restores("move", sent), name).toBe(false);
  });

  test("any other request makes the draft unreadable, and the form opens empty", () => {
    for (const [name, form, , , sent] of misfits) {
      const { reload, slot, check } = store(form, sent);
      const again = reload().open(ONE, slot, check);
      expect(again.restored, name).toBeNull();
      expect(again.pending(), name).toBeNull();
      expect(reload().list(ONE, "", check), name).toEqual([]);
    }
  });
});

describe("a restored stop's kind and time are checked", () => {
  const add: StopTask = { kind: "add", date: "2027-10-05", zone: "Asia/Tokyo" };
  const boat = stop(uuidv7(), { kind: "boat_tour" as never, fixedStartLocal: "19:30" });
  const edit: StopTask = { kind: "edit", stop: boat };
  const restore = (task: StopTask, over: Partial<typeof NEW_STOP>) =>
    stopDraft(task, { ...NEW_STOP, title: "Ramen", ...over }, null, stopSlot(TRIP, task));

  test("a known kind, the edited stop's own kind, and an empty or HH:MM time pass", () => {
    expect(restore(add, { kind: "food", time: "" })).not.toBeNull();
    expect(restore(add, { kind: "activity", time: "07:05" })).not.toBeNull();
    expect(restore(edit, { kind: "boat_tour", time: "19:30" })).not.toBeNull();
    expect(restore(edit, { kind: "food", time: "23:59" })).not.toBeNull();
  });

  test("an unknown kind or a time that isn't HH:MM is no draft, and the form opens empty", () => {
    const bad: [StopTask, Partial<typeof NEW_STOP>][] = [
      [add, { kind: "boat_tour" }],
      [edit, { kind: "submarine" }],
      [add, { kind: "" }],
      [add, { time: "7pm" }],
      [add, { time: "24:00" }],
      [edit, { time: "19:30:00" }],
    ];
    for (const [task, over] of bad) {
      expect(restore(task, over), JSON.stringify(over)).toBeNull();
      const { reload } = tab();
      const draft = reload().open(ONE, stopSlot(TRIP, task), stopDraft);
      draft.keep(task as never, { ...NEW_STOP, title: "Ramen", ...over }, true);
      expect(reload().open(ONE, stopSlot(TRIP, task), stopDraft).restored).toBeNull();
    }
  });
});

test("listeners hear when a draft appears, waits or goes, and not every key", () => {
  const drafts = tab().reload();
  const heard = vi.fn();
  const stopListening = drafts.subscribe(heard);
  const draft = openTrip(drafts);
  const versions = [drafts.version()];
  const step = (act: () => void) => {
    act();
    versions.push(drafts.version());
  };
  step(() => draft.keep(opened, typed, true));
  step(() => draft.keep(opened, { ...typed, title: "Spring in Tokyo!" }, true));
  step(() => draft.remember(pending));
  step(() => draft.remember(null));
  step(() => draft.drop());
  expect(versions).toEqual([0, 1, 1, 2, 3, 4]);
  expect(heard).toHaveBeenCalledTimes(4);
  stopListening();
  drafts.forgetAll();
  expect(heard).toHaveBeenCalledTimes(4);
});
