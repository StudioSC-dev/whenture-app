import { join, relative } from "node:path";
import { Temporal } from "temporal-polyfill";
import { describe, expect, test } from "vitest";
import { calendarDate } from "../../src/routes/month/calendar-date.ts";
import {
  adjacentMonth,
  calendarSupported,
  firstWeekday,
  longMonth,
  monthLength,
  shortDate,
} from "../../src/routes/month/dates.ts";
import { listFiles, read } from "../helpers/files.ts";
import { webRoot } from "../helpers/paths.ts";

const monthDir = join(webRoot, "src/routes/month");
const sources = listFiles(monthDir).map((file) => ({
  file: relative(webRoot, file),
  text: read(file),
}));

/** Every module specifier imported by a source, with the imported clause. */
function imports(text: string): { clause: string; from: string }[] {
  return [
    ...text.matchAll(/\bimport\s+(?:type\s+)?([^;]*?)\s+from\s+["']([^"']+)["']/g),
    ...text.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g),
    ...text.matchAll(/\bimport\s+["']([^"']+)["']/g),
  ].map((match) =>
    match.length === 3
      ? { clause: match[1] ?? "", from: match[2] ?? "" }
      : { clause: "", from: match[1] ?? "" },
  );
}

/** A reference to the built-in Date: a call, a constructor call, member access or a bare use. */
const BUILT_IN_DATE = /\bDate\b/;

describe("dates use Temporal through the pinned polyfill", () => {
  test("package.json pins temporal-polyfill 1.0.8 and @internationalized/date 3.12.4 under dependencies", () => {
    const pkg = JSON.parse(read(join(webRoot, "package.json"))) as {
      dependencies: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    expect(pkg.dependencies["temporal-polyfill"]).toBe("1.0.8");
    expect(pkg.dependencies["@internationalized/date"]).toBe("3.12.4");
    expect(pkg.devDependencies["temporal-polyfill"]).toBeUndefined();
    expect(pkg.devDependencies["@internationalized/date"]).toBeUndefined();
  });

  test("the month view's sources import Temporal only from temporal-polyfill, never its global", () => {
    expect(sources.length).toBeGreaterThan(0);
    for (const { file, text } of sources) {
      for (const { clause, from } of imports(text)) {
        if (/\bTemporal\b/.test(clause)) expect(from, file).toBe("temporal-polyfill");
        expect(from, file).not.toMatch(/^temporal-polyfill\/(?:full\/)?global/);
        expect(from, file).not.toMatch(/^temporal-polyfill\/(?:full\/)?shim/);
      }
      expect(text, file).not.toMatch(/globalThis\.Temporal|window\.Temporal/);
    }
    const temporalUsers = sources.filter(({ text }) => /\bTemporal\./.test(text));
    expect(temporalUsers.length).toBeGreaterThan(0);
  });

  test("no file under apps/web/src/routes/month uses the built-in Date", () => {
    const offenders = sources.filter(({ text }) => BUILT_IN_DATE.test(text)).map((s) => s.file);
    expect(offenders).toEqual([]);
  });

  test("the Date check catches calls, constructors and member access, and allows PlainDate and CalendarDate", () => {
    for (const sample of [
      "new Date()",
      "Date.now()",
      "Date(2027, 1, 1)",
      "globalThis.Date",
      "const d: Date = x;",
      "Date.UTC(2027, 1)",
    ]) {
      expect(BUILT_IN_DATE.test(sample), sample).toBe(true);
    }
    for (const sample of [
      "Temporal.PlainDate.from(x)",
      "new CalendarDate(2027, 2, 17)",
      "type X = DateValue;",
      'data-date="2027-02-17"',
      "Pick a departure date",
    ]) {
      expect(BUILT_IN_DATE.test(sample), sample).toBe(false);
    }
  });

  test("@internationalized/date is imported only by the one conversion helper", () => {
    const users = sources
      .filter(({ text }) => imports(text).some(({ from }) => from === "@internationalized/date"))
      .map(({ file }) => file);
    expect(users).toEqual([join("src", "routes", "month", "calendar-date.ts")]);
  });

  test("month lengths, the first weekday and adjacent months come from Temporal", () => {
    expect(monthLength("2027-02")).toBe(28);
    expect(monthLength("2028-02")).toBe(29);
    expect(monthLength("2027-03")).toBe(31);
    // Temporal's dayOfWeek: 1 is Monday.
    expect(firstWeekday("2027-02")).toBe(1);
    expect(adjacentMonth("2026-12", 1)).toBe("2027-01");
    expect(adjacentMonth("2027-01", -1)).toBe("2026-12");
    expect(adjacentMonth("2027-02", 1)).toBe("2027-03");
    // The calendar's months run from 0001-01 to 9999-12: nothing before or after. Year 0 (still a
    // valid route month) only links forward.
    expect(adjacentMonth("0001-01", -1)).toBeNull();
    expect(adjacentMonth("0001-01", 1)).toBe("0001-02");
    expect(adjacentMonth("0001-02", -1)).toBe("0001-01");
    expect(adjacentMonth("0000-12", 1)).toBe("0001-01");
    expect(adjacentMonth("0000-06", -1)).toBeNull();
    expect(adjacentMonth("0000-06", 1)).toBeNull();
    expect(calendarSupported("0000-12")).toBe(false);
    expect(calendarSupported("0001-01")).toBe(true);
    expect(calendarSupported("9999-12")).toBe(true);
    expect(firstWeekday("0001-01")).toBe(1);
    expect(firstWeekday("0001-02")).toBe(4);
    expect(adjacentMonth("9999-12", 1)).toBeNull();
    expect(adjacentMonth("9999-12", -1)).toBe("9999-11");
    expect(adjacentMonth("9999-11", 1)).toBe("9999-12");
    expect(longMonth("2027-02")).toBe("February 2027");
    expect(shortDate(Temporal.PlainDate.from("2027-02-17"))).toBe("Wed, Feb 17");
    expect(shortDate(Temporal.PlainDate.from("2027-02-28"))).toBe("Sun, Feb 28");
  });

  test("PlainDate and CalendarDate convert both ways", () => {
    for (const iso of ["2027-02-01", "2027-02-28", "2028-02-29", "2026-12-31", "9999-12-31"]) {
      const plain = Temporal.PlainDate.from(iso);
      const aria = calendarDate.from(plain);
      expect(aria.toString()).toBe(iso);
      expect([aria.era, aria.year, aria.month, aria.day]).toEqual([
        "AD",
        plain.year,
        plain.month,
        plain.day,
      ]);
      const back = calendarDate.to(aria);
      expect(back.equals(plain)).toBe(true);
      expect(back.toString()).toBe(iso);
    }
    // Year 0 never reaches React Aria: its Gregorian calendar gets 1 BC wrong (no leap day).
    expect(() => calendarDate.from(Temporal.PlainDate.from("0000-02-29"))).toThrow(RangeError);
    expect(
      calendarDate.to(calendarDate.from(Temporal.PlainDate.from("0001-01-01"))).toString(),
    ).toBe("0001-01-01");
  });
});
