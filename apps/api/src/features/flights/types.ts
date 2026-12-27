/** The shape of `flight_lookup.legs` the runner writes and the poll reads. */
export const LEGS_VERSION = 1;

/**
 * What a request may ask of the flight lookup runner: to run, and to say when it has tried a
 * lookup. It gives no access to the flight schedules port, and no error from a run comes back
 * through it.
 */
export interface FlightLookups {
  /**
   * Starts a run, or asks the run in progress for one more pass. Returns at once. Call it only
   * after the lookup is committed. Does nothing once the runner has been stopped.
   */
  start(): void;
  /**
   * Resolves once this process has finished a call or a decision for the lookup, the run has
   * ended, 2 seconds have passed or `signal` aborts, whichever comes first. At once when there is
   * no run.
   */
  attempted(lookupId: string, signal: AbortSignal): Promise<void>;
}
