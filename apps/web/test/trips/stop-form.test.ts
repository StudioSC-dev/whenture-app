import { StopAddChange, StopUpdateChange } from "@whenture/contracts";
import { describe, expect, test } from "vitest";
import { uuidv7 } from "../../src/routes/trips/ids.ts";
import {
  addStop,
  kindOptions,
  NEW_STOP,
  stopErrors,
  stopValues,
  updateStop,
} from "../../src/routes/trips/stop-form.ts";
import { stop } from "./plan.ts";

const ID = uuidv7();

describe("a new stop", () => {
  test("is a change the API's schema accepts, with no zone", () => {
    const change = addStop(
      { ...NEW_STOP, title: " Dinner ", kind: "food", time: "19:30" },
      { id: ID, date: "2027-10-05", afterStopId: null },
    );
    expect(change).toEqual({
      type: "stop.add",
      id: ID,
      date: "2027-10-05",
      afterStopId: null,
      title: "Dinner",
      kind: "food",
      durationMin: 60,
      fixedStartLocal: "19:30",
      note: null,
    });
    expect(StopAddChange.parse(change)).toEqual(change);
  });

  test("checks the title, minutes and note", () => {
    const ok = { ...NEW_STOP, title: "Dinner" };
    expect(stopErrors(ok)).toEqual({});
    expect(stopErrors({ ...ok, title: "t".repeat(200) })).toEqual({});
    expect(stopErrors({ ...ok, title: "t".repeat(201) })).toEqual({
      title: "Keep the title to 200 characters",
    });
    expect(stopErrors({ ...ok, title: "  " })).toEqual({ title: "Enter a title" });
    for (const duration of ["", "1441", "-1", "1.5", "an hour"]) {
      expect(stopErrors({ ...ok, duration }), duration).toHaveProperty("duration");
    }
    for (const duration of ["0", " 45 ", "1440"]) {
      expect(stopErrors({ ...ok, duration }), duration).toEqual({});
    }
    expect(stopErrors({ ...ok, note: "n".repeat(4001) })).toHaveProperty("note");
  });
});

describe("an edited stop", () => {
  const opened = stopValues(stop(ID, { title: "Lunch", fixedStartLocal: "12:00", note: "Soba" }));

  test("sends only what changed", () => {
    expect(updateStop(ID, opened, opened)).toBeNull();
    expect(updateStop(ID, opened, { ...opened, title: "Lunch " })).toBeNull();
    const change = updateStop(ID, opened, { ...opened, note: "Udon" });
    expect(change).toEqual({ type: "stop.update", stopId: ID, note: "Udon" });
    expect(StopUpdateChange.parse(change)).toEqual(change);
    const all = { title: "Late lunch", kind: "coffee", time: "13:00", duration: "30", note: "" };
    expect(updateStop(ID, opened, all)).toEqual({
      type: "stop.update",
      stopId: ID,
      title: "Late lunch",
      kind: "coffee",
      fixedStartLocal: "13:00",
      durationMin: 30,
      note: null,
    });
  });

  test("clearing the time sends null", () => {
    expect(updateStop(ID, opened, { ...opened, time: "" })).toEqual({
      type: "stop.update",
      stopId: ID,
      fixedStartLocal: null,
    });
  });

  test("a kind this app doesn't know stays selected and isn't sent unless changed", () => {
    const tour = stopValues(stop(ID, { kind: "boat_tour" }));
    expect(kindOptions("boat_tour")).toContain("boat_tour");
    expect(kindOptions("food")).not.toContain("boat_tour");
    expect(updateStop(ID, tour, { ...tour, note: "Pier 2" })).toEqual({
      type: "stop.update",
      stopId: ID,
      note: "Pier 2",
    });
    expect(updateStop(ID, tour, { ...tour, kind: "sight" })).toMatchObject({ kind: "sight" });
  });
});
