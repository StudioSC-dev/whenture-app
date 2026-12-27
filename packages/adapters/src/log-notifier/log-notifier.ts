import type { Notifier } from "@whenture/ports";

export type LineWriter = (line: string) => void;

const stdoutWriter: LineWriter = (line) => {
  process.stdout.write(`${line}\n`);
};

/**
 * Notifier that writes one structured JSON line per alert. ntfy is deferred, so alerts go to
 * the log until a real adapter is wired up. The writer is injected; default is stdout.
 */
export class LogNotifier implements Notifier {
  readonly #write: LineWriter;
  readonly #now: () => Date;

  constructor(write: LineWriter = stdoutWriter, now: () => Date = () => new Date()) {
    this.#write = write;
    this.#now = now;
  }

  async send(alert: Parameters<Notifier["send"]>[0]): Promise<void> {
    this.#write(
      JSON.stringify({
        type: "alert",
        at: this.#now().toISOString(),
        title: alert.title,
        message: alert.message,
        priority: alert.priority,
        tags: alert.tags ?? [],
      }),
    );
  }
}
