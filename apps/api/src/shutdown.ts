/** The two things that must be closed before the process exits. */
export interface ShutdownParts {
  /** Stops accepting connections and resolves when in-flight requests have finished. */
  closeServer: () => Promise<void>;
  /** Ends the database pool. */
  closePool: () => Promise<void>;
}

/**
 * Returns the `SIGTERM` handler: closes the server, then the pool (requests still running need
 * it), and resolves only when both are closed. Calling it again returns the same promise.
 */
export function createShutdown(parts: ShutdownParts): () => Promise<void> {
  let running: Promise<void> | undefined;
  return () => {
    running ??= (async () => {
      await parts.closeServer();
      await parts.closePool();
    })();
    return running;
  };
}
