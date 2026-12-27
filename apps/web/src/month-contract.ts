import { MonthPath, MonthQuery } from "@whenture/contracts";
import type { MonthRequest } from "./api/month.ts";

/** Thrown by the month route's param and search parsing; the route renders it as a typed error. */
export class MonthInputError extends Error {
  readonly fields: string[];
  constructor(fields: string[]) {
    super(`invalid month route inputs: ${fields.join(", ")}`);
    this.name = "MonthInputError";
    this.fields = fields;
  }
}

function fieldsOf(
  error: { issues: readonly { path: readonly PropertyKey[] }[] },
  fallback: string,
): string[] {
  return [...new Set(error.issues.map((issue) => String(issue.path[0] ?? fallback)))];
}

/** The path param, validated with MonthPath. */
export function parseMonthPath(raw: unknown): MonthPath {
  const parsed = MonthPath.safeParse(raw);
  if (parsed.success) return parsed.data;
  throw new MonthInputError(fieldsOf(parsed.error, "destinationId"));
}

/** The search params (`month`, `origin`, `cabin`), validated with MonthQuery. */
export function parseMonthQuery(raw: unknown): MonthQuery {
  const parsed = MonthQuery.safeParse(raw);
  if (parsed.success) return parsed.data;
  throw new MonthInputError(fieldsOf(parsed.error, "query"));
}

export type MonthContract = { ok: true; request: MonthRequest } | { ok: false; fields: string[] };

/** Both validations together: valid inputs become exactly the request to make; invalid ones name the fields. */
export function resolveMonthContract(params: unknown, search: unknown): MonthContract {
  const path = MonthPath.safeParse(params);
  const query = MonthQuery.safeParse(search);
  if (path.success && query.success) {
    return { ok: true, request: { path: path.data, query: query.data } };
  }
  const fields = [
    ...(path.success ? [] : fieldsOf(path.error, "destinationId")),
    ...(query.success ? [] : fieldsOf(query.error, "query")),
  ];
  return { ok: false, fields: [...new Set(fields)] };
}
