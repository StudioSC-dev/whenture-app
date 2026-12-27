/**
 * The credential, held in this module's memory: not in the URL, the build or any browser storage.
 * It is a pasted dev bearer, which a reload drops by design, or, in the cloud build, the marker
 * that stands for the session cookie (auth/cookie-session.ts).
 */
export interface TokenStore {
  get(): string | null;
  /** Counts credential changes; a result is only current for the generation that produced it. */
  generation(): number;
  set(token: string): void;
  clear(): void;
  subscribe(listener: () => void): () => void;
}

export function createTokenStore(): TokenStore {
  let token: string | null = null;
  let generation = 0;
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  return {
    get: () => token,
    generation: () => generation,
    set(next) {
      // The same bearer again is no credential change: no new session, no reload.
      if (next === token) return;
      token = next;
      generation++;
      notify();
    },
    clear() {
      if (token === null) return;
      token = null;
      generation++;
      notify();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export const tokenStore: TokenStore = createTokenStore();
