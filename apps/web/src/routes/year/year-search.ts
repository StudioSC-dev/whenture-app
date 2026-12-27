import { YearQuery } from "@whenture/contracts";

/** Thrown by the year route's search parsing; the route renders it as the typed invalid_input state. */
export class YearInputError extends Error {
  readonly fields: string[];
  constructor(fields: string[]) {
    super(`invalid year route inputs: ${fields.join(", ")}`);
    this.name = "YearInputError";
    this.fields = fields;
  }
}

/** The year route's search state: only "Show local". */
export interface YearSearch {
  local?: boolean;
}

const LocalParam = YearQuery.shape.local;

/**
 * Validates `local` with YearQuery's own field: absent, `true` or `false`. Anything else, including
 * a repeated key (which the raw parser turns into an array), throws. Other search keys are ignored.
 */
export function parseYearSearch(raw: Record<string, unknown>): YearSearch {
  const parsed = LocalParam.safeParse(raw.local);
  if (!parsed.success) throw new YearInputError(["local"]);
  return parsed.data === undefined ? {} : { local: parsed.data };
}
