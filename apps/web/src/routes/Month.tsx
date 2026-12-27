import { useSyncExternalStore } from "react";
import { tokenStore } from "../auth/token-store.ts";
import { MonthInputError } from "../month-contract.ts";
import { MonthHeading, MonthScreen } from "./month/MonthScreen.tsx";
import type { MonthLoad } from "./month-loader.ts";
import { RouteError } from "./RouteError.tsx";

/** Route shell: the month screen, or the heading and the state the loader produced. */
export function MonthView({
  destinationId,
  month,
  load,
}: {
  destinationId: string;
  month: string;
  load: MonthLoad;
}) {
  const session = useSyncExternalStore(tokenStore.subscribe, tokenStore.generation);
  // The router keeps the previous loader data on screen while a reload is pending; a result from
  // another session must not show.
  if (load.session !== session) return null;
  if (load.kind === "ok") {
    // Not keyed: the screen keeps its header (and the focused month link) mounted and resets the
    // picked dates itself when the destination or month changes.
    return <MonthScreen destinationId={destinationId} month={month} data={load.data} />;
  }
  return (
    <>
      <MonthHeading destinationId={destinationId} month={month} />
      {load.kind === "error" ? <RouteError state={load.state} /> : null}
    </>
  );
}

/** The route's error component: invalid inputs get the typed invalid_input state. */
export function MonthRouteError({ error }: { error: unknown }) {
  const input = [error, error instanceof Error ? error.cause : undefined].find(
    (candidate): candidate is MonthInputError => candidate instanceof MonthInputError,
  );
  return input ? (
    <RouteError state={{ kind: "invalid_input", fields: input.fields }} />
  ) : (
    <RouteError state={{ kind: "request_error" }} />
  );
}
