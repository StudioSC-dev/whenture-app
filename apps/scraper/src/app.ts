import { parseCommand, USAGE } from "./cli.ts";
import { type CaptureDeps, runCapture } from "./commands/capture.ts";
import { runService } from "./commands/run.ts";
import { createBlobStore, loadCaptureEnv, loadRunEnv } from "./config.ts";
import { getCaptureTarget } from "./sources/registry.ts";

export type MainDeps = {
  /** Opens the capture page; absent: a real browser (`openCapturePage`). Tests pass a fake. */
  openPage?: CaptureDeps["openPage"];
};

/** Exit codes: 0 ok, 1 failed, 2 bad arguments, 3 capture saved but blocked. */
export async function main(argv: readonly string[], deps: MainDeps = {}): Promise<number> {
  const command = parseCommand(argv);
  switch (command.kind) {
    case "help":
      console.log(USAGE);
      return 0;
    case "error":
      console.error(`error: ${command.message}\n\n${USAGE}`);
      return 2;
    case "run":
      return runService(loadRunEnv());
    case "capture": {
      const env = loadCaptureEnv();
      const target = getCaptureTarget(command.source);
      if (target === undefined) {
        console.error(`error: no capture steps for ${command.source}`);
        return 2;
      }
      const outcome = await runCapture(command, {
        store: createBlobStore(env),
        target,
        ...(deps.openPage === undefined ? {} : { openPage: deps.openPage }),
      });
      return outcome.blocked === null ? 0 : 3;
    }
  }
}
