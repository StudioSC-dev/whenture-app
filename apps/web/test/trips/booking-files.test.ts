import { MAX_FILE_BYTES } from "@whenture/contracts";
import { describe, expect, test } from "vitest";
import { checkFile, sizeText } from "../../src/routes/trips/booking-files.ts";

const PDF = [0x25, 0x50, 0x44, 0x46, 0x2d];
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const file = (bytes: number[], name = "ticket", type = "") =>
  new File([new Uint8Array(bytes)], name, { type });

describe("a chosen file is checked before anything is sent", () => {
  test.each([
    ["a PDF", PDF],
    ["a JPEG", [0xff, 0xd8, 0xff]],
    ["a PNG", PNG],
  ])("%s passes by its first bytes, whatever its type and name say", async (_what, start) => {
    const chosen = file([...start, 1, 2, 3], "notes.txt", "text/plain");
    const checked = await checkFile(chosen);
    if ("problem" in checked) throw new Error(checked.problem);
    expect(checked.file.name).toBe("notes.txt");
    expect(await checked.file.bytes()).toEqual(new Uint8Array([...start, 1, 2, 3]));
    // A copy in memory: the phone may take the chosen one away before "Try again".
    expect(checked.file).not.toBe(chosen);
  });

  test.each([
    ["nothing", [], "ticket is empty."],
    ["part of a PDF's start", PDF.slice(0, 4), "ticket isn't a PDF, a JPEG or a PNG."],
    ["part of a PNG's start", PNG.slice(0, 7), "ticket isn't a PDF, a JPEG or a PNG."],
    ["a PDF that starts late", [0x0a, ...PDF], "ticket isn't a PDF, a JPEG or a PNG."],
  ])("%s is stopped", async (_what, bytes, problem) => {
    expect(await checkFile(file(bytes, "ticket", "application/pdf"))).toEqual({ problem });
  });

  test("the limit is the API's, and a file over it is never read", async () => {
    const sized = (size: number) => {
      const chosen = file(PDF);
      Object.defineProperty(chosen, "size", { value: size });
      return chosen;
    };
    expect(await checkFile(sized(MAX_FILE_BYTES))).toHaveProperty("file");
    const large = sized(MAX_FILE_BYTES + 1);
    large.arrayBuffer = () => Promise.reject(new Error("read"));
    expect(await checkFile(large)).toEqual({ problem: "ticket is larger than 10 MB." });
  });

  test("a file the phone can't read says so", async () => {
    const gone = file(PDF);
    gone.arrayBuffer = () => Promise.reject(new DOMException("gone", "NotReadableError"));
    expect(await checkFile(gone)).toEqual({ problem: "ticket could not be read. Try again." });
  });

  test.each([
    [1, "1 byte"],
    [1023, "1023 bytes"],
    [1024, "1 KB"],
    [1_048_000, "1023 KB"],
    [1_048_575, "1 MB"],
    [1_600_000, "1.5 MB"],
    [MAX_FILE_BYTES - 1, "10 MB"],
    [MAX_FILE_BYTES, "10 MB"],
  ])("%i bytes reads as %s", (bytes, text) => {
    expect(sizeText(bytes)).toBe(text);
  });
});
