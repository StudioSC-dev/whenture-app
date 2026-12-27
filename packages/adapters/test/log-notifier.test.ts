import { describe, expect, it } from "vitest";
import { LogNotifier } from "../src/log-notifier/index.ts";

describe("LogNotifier", () => {
  it("writes one JSON line per alert", async () => {
    const lines: string[] = [];
    const notifier = new LogNotifier(
      (l) => lines.push(l),
      () => new Date("2026-11-17T00:00:00.000Z"),
    );
    await notifier.send({
      title: "Scrape failed",
      message: "cabin 3 timed out",
      priority: "high",
      tags: ["scraper"],
    });
    await notifier.send({ title: "Info", message: "ok", priority: "low" });
    expect(lines).toHaveLength(2);
    expect(lines.every((l) => !l.includes("\n"))).toBe(true);
    expect(JSON.parse(lines[0] ?? "")).toEqual({
      type: "alert",
      at: "2026-11-17T00:00:00.000Z",
      title: "Scrape failed",
      message: "cabin 3 timed out",
      priority: "high",
      tags: ["scraper"],
    });
    expect(JSON.parse(lines[1] ?? "").tags).toEqual([]);
  });

  it("defaults to stdout", async () => {
    const chunks: string[] = [];
    const orig = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((c: string | Uint8Array) => {
      chunks.push(String(c));
      return true;
    }) as typeof process.stdout.write;
    try {
      await new LogNotifier().send({ title: "t", message: "m", priority: "default" });
    } finally {
      process.stdout.write = orig;
    }
    expect(chunks.join("")).toMatch(/^\{.*"title":"t".*\}\n$/);
  });
});
