/** The rows of the Commands table in README.md, as trimmed cells, plus every other line. */
export interface CommandsTable {
  rows: string[][];
  /** The table lines exactly as written. */
  lines: string[];
  outside: string[];
}

/** Cells of one table line, trimmed. */
export function parseRow(line: string): string[] {
  return line
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split(" | ")
    .map((cell) => cell.trim());
}

/**
 * The first table under `## Commands`. The search stops at the next heading, so a table in a
 * later section never counts, even when the Commands section has none.
 */
export function commandsTable(text: string): CommandsTable {
  const lines = text.split("\n");
  const heading = lines.findIndex((line) => line.trim() === "## Commands");
  if (heading < 0) throw new Error("README.md has no ## Commands section");
  const next = lines.findIndex((line, i) => i > heading && /^#{1,6} /.test(line));
  const sectionEnd = next < 0 ? lines.length : next;
  const start = lines.findIndex((line, i) => i > heading && i < sectionEnd && line.startsWith("|"));
  if (start < 0) throw new Error("the Commands section has no table");
  let end = start;
  while (end < lines.length && lines[end]?.startsWith("|")) end++;
  const tableLines = lines.slice(start, end);
  const rows = tableLines.map(parseRow);
  return { rows, lines: tableLines, outside: [...lines.slice(0, start), ...lines.slice(end)] };
}

/** The command cell of every row, exactly as written (backticks included). */
export function commandCells(text: string): string[] {
  return commandsTable(text).rows.map((row) => row[0] ?? "");
}

/** The web app's commands, as exact command cells: each has exactly one Commands row. */
export const WEB_COMMAND_CELLS = [
  "`pnpm --filter @whenture/web dev`",
  "`pnpm --filter @whenture/web build`",
  "`pnpm --filter @whenture/web test:e2e`",
  "`pnpm --filter @whenture/web e2e:local`",
  "`pnpm --filter @whenture/web gen:api`",
];
