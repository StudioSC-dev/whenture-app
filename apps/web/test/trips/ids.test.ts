import { UuidV7 } from "@whenture/contracts";
import { describe, expect, test } from "vitest";
import { uuidv7 } from "../../src/routes/trips/ids.ts";

describe("ids are UUID version 7", () => {
  test("the API's own schema accepts them, and they are all different", () => {
    const ids = Array.from({ length: 200 }, () => uuidv7());
    for (const id of ids) expect(UuidV7.safeParse(id).success, id).toBe(true);
    expect(new Set(ids).size).toBe(200);
  });

  test("the time comes first, so later ids sort later", () => {
    expect(uuidv7(0x0199c5a27b1e).startsWith("0199c5a2-7b1e-7")).toBe(true);
    expect(uuidv7(1_000) < uuidv7(2_000)).toBe(true);
  });
});
