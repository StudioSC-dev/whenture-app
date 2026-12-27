import type { Notifier } from "../notifier.ts";

export type Alert = Parameters<Notifier["send"]>[0];

/** In-memory Notifier for tests: records every alert in `sent` for assertions. */
export class MemoryNotifier implements Notifier {
  readonly sent: Alert[] = [];

  async send(alert: Alert): Promise<void> {
    this.sent.push({ ...alert, ...(alert.tags ? { tags: [...alert.tags] } : {}) });
  }
}
