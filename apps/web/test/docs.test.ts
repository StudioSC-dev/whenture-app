import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { commandCells, commandsTable, WEB_COMMAND_CELLS } from "./helpers/commands-table.ts";
import { read } from "./helpers/files.ts";
import { repoRoot, webRoot } from "./helpers/paths.ts";

describe("web commands are documented", () => {
  const text = read(join(repoRoot, "README.md"));

  test("the Commands table has a row whose command cell is exactly each web command", () => {
    const cells = commandCells(text);
    for (const cell of WEB_COMMAND_CELLS) {
      expect(
        cells.filter((c) => c === cell),
        cell,
      ).toHaveLength(1);
    }
  });

  test("a web command in prose or in another table would not count", () => {
    const { outside } = commandsTable(text);
    // Only the Commands table is read: the command cells all come from it.
    expect(outside.join("\n")).not.toContain("| `pnpm --filter @whenture/web dev` |");
  });

  test("a web command only in prose or in another table fails the row check", () => {
    const cell = "`pnpm --filter @whenture/web dev`";
    const without = text
      .split("\n")
      .filter((line) => !line.startsWith(`| ${cell} |`))
      .join("\n");
    const prose = `${without}\n\nRun ${cell} to start the web app.\n`;
    const otherTable = `${without}\n\n## Other\n\n| Command | What it does |\n|---|---|\n| ${cell} | Web app |\n`;
    for (const variant of [prose, otherTable]) {
      expect(commandCells(variant).filter((c) => c === cell)).toHaveLength(0);
    }
  });

  test("a web command moved from the Commands table into another table fails the row check", () => {
    const cell = "`pnpm --filter @whenture/web dev`";
    const lines = text.split("\n");
    const row = lines.find((line) => line.startsWith(`| ${cell} |`)) ?? "";
    expect(row).not.toBe("");
    const moved = `${lines.filter((line) => line !== row).join("\n")}\n\n## Other\n\n| Command | What it does |\n|---|---|\n${row}\n`;
    expect(commandCells(moved).filter((c) => c === cell)).toHaveLength(0);
  });

  test("with the Commands table gone, a table under a later heading is not read", () => {
    const lines = text.split("\n");
    const { lines: tableLines } = commandsTable(text);
    const gone = lines.filter((line) => !tableLines.includes(line)).join("\n");
    const later = `${gone}\n\n## Other\n\n${tableLines.join("\n")}\n`;
    expect(() => commandsTable(later)).toThrow("the Commands section has no table");
  });

  test("every documented web script exists in package.json", () => {
    const scripts = (
      JSON.parse(read(join(webRoot, "package.json"))) as { scripts: Record<string, string> }
    ).scripts;
    for (const cell of WEB_COMMAND_CELLS) {
      const script = cell.replace(/`/g, "").replace("pnpm --filter @whenture/web ", "");
      expect(scripts, script).toHaveProperty([script]);
    }
  });
});
