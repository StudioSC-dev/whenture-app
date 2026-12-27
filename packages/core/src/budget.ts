import {
  COST_CATEGORIES,
  type CostCategory,
  type CostPhase,
  costCategoryOf,
  costPhaseOf,
  type StopKind,
} from "./cost-categories.ts";

/*
 * The working budget: estimate lines from planned stop prices, actuals from real cost items, and
 * the projected total. Amounts in different currencies are never added together; FX conversion
 * is a later step. Every function here is pure.
 */

export type Money = { currency: string; amountMinor: number };

export type CostBasis = "per_person" | "per_group" | "per_room" | "per_vehicle";

export type CostStatus = "booked_unpaid" | "paid" | "refunded" | "cancelled";

/** One line of an estimate, as stored in `estimate_snapshot.lines`. */
export type EstimateLine = {
  key: string;
  category: string;
  phase: string;
  amountMinor: number;
  currency: string;
};

/** What the estimate needs from a live stop. */
export type BudgetStop = {
  id: string;
  kind: StopKind;
  date: string | null;
  costInput: { amountMinor?: number; currency?: string; basis?: CostBasis } | null;
};

/** What the summary needs from a live cost item. */
export type BudgetCost = {
  estimateKey: string | null;
  category: string;
  status: CostStatus;
  amountMinor: number;
  currency: string;
  /**
   * For a booking's own cost: the live stops of the trip that the confirmed booking covers. The
   * cost replaces all of their estimates, which the single `estimateKey` cannot say.
   */
  linkedStopIds?: readonly string[];
};

/** A total in the home currency, with every other currency listed apart. */
export type HomeTotal = {
  currency: string;
  amountMinor: number;
  unconverted: Money[];
  incomplete: boolean;
};

export type CategoryFigures = {
  category: string;
  estimate: Money[];
  actual: Money[];
  projected: Money[];
};

export type BudgetFigures = {
  homeCurrency: string;
  categories: CategoryFigures[];
  projected: HomeTotal;
};

/**
 * A budget figure would leave the safe-integer range that every amount in the contract keeps to.
 * The API answers it with 409 `conflict`; it never reaches a client as a 500.
 */
export class BudgetOverflowError extends Error {
  constructor() {
    super("a budget figure is beyond a safe integer");
    this.name = "BudgetOverflowError";
  }
}

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

/** Back to a number once the exact figure is known to be safe. */
function toSafe(exact: bigint): number {
  if (exact > MAX_SAFE || exact < -MAX_SAFE) throw new BudgetOverflowError();
  return Number(exact);
}

/** Sums amounts per currency, exactly; the result is sorted by currency code. */
export function sumByCurrency(items: readonly Money[]): Money[] {
  const totals = new Map<string, bigint>();
  for (const item of items) {
    totals.set(item.currency, (totals.get(item.currency) ?? 0n) + BigInt(item.amountMinor));
  }
  return [...totals.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([currency, exact]) => ({ currency, amountMinor: toSafe(exact) }));
}

/** The home-currency sum, with every other currency as an unconverted subtotal. */
export function homeTotal(items: readonly Money[], homeCurrency: string): HomeTotal {
  const sums = sumByCurrency(items);
  const unconverted = sums.filter((m) => m.currency !== homeCurrency);
  return {
    currency: homeCurrency,
    amountMinor: sums.find((m) => m.currency === homeCurrency)?.amountMinor ?? 0,
    unconverted,
    incomplete: unconverted.length > 0,
  };
}

/** The key of a stop's estimate line. */
function estimateKeyOf(stopId: string): string {
  return `stop:${stopId}`;
}

/**
 * Estimate lines from live scheduled stops that have a planned amount and currency. A
 * `per_person` amount counts once per trip member; any other basis counts once.
 */
export function estimateLines(stops: readonly BudgetStop[], memberCount: number): EstimateLine[] {
  const lines: EstimateLine[] = [];
  for (const stop of stops) {
    const input = stop.costInput;
    if (stop.date === null || input === null) continue;
    if (input.amountMinor === undefined || input.currency === undefined) continue;
    const times = input.basis === "per_person" ? Math.max(memberCount, 0) : 1;
    lines.push({
      key: estimateKeyOf(stop.id),
      category: costCategoryOf(stop.kind),
      phase: costPhaseOf(stop.kind) satisfies CostPhase,
      amountMinor: toSafe(BigInt(input.amountMinor) * BigInt(times)),
      currency: input.currency,
    });
  }
  return lines;
}

/** Only booked or paid items count; refunded and cancelled items count zero. */
export function costCounts(status: CostStatus): boolean {
  return status === "booked_unpaid" || status === "paid";
}

/**
 * Per category, the estimate and the actual, plus the projected figures: actuals plus the
 * estimate lines no counting actual replaced. An actual replaces the line with its estimate key
 * and, for a booking's cost, the line of every stop the booking covers.
 */
export function budgetFigures(
  lines: readonly EstimateLine[],
  costs: readonly BudgetCost[],
  homeCurrency: string,
): BudgetFigures {
  const counted = costs.filter((c) => costCounts(c.status));
  const replaced = new Set(
    counted.flatMap((c) => [
      ...(c.estimateKey === null ? [] : [c.estimateKey]),
      ...(c.linkedStopIds ?? []).map(estimateKeyOf),
    ]),
  );
  const order = new Map<string, number>(COST_CATEGORIES.map((c: CostCategory, i) => [c, i]));
  const categories = [
    ...new Set([...lines.map((l) => l.category), ...counted.map((c) => c.category)]),
  ]
    .sort((a, b) => (order.get(a) ?? order.size) - (order.get(b) ?? order.size) || (a < b ? -1 : 1))
    .map((category) => {
      const estimate = lines.filter((l) => l.category === category);
      const actual = counted.filter((c) => c.category === category);
      const open = estimate.filter((l) => !replaced.has(l.key));
      return {
        category,
        estimate: sumByCurrency(estimate),
        actual: sumByCurrency(actual),
        projected: sumByCurrency([...actual, ...open]),
      };
    });
  return {
    homeCurrency,
    categories,
    projected: homeTotal(
      categories.flatMap((c) => c.projected),
      homeCurrency,
    ),
  };
}
