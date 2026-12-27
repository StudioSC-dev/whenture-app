import { parseRestoreConfig, restoreBackup } from "../restore.ts";
import { runCommand } from "./run.ts";

await runCommand(async (log, makeStore) => {
  const config = parseRestoreConfig(process.env);
  const result = await restoreBackup(config, { store: makeStore(config.s3), log });
  log(
    `READY FOR CUTOVER: restored ${result.dumpKey} at migration ${result.migrationLevel}. ` +
      "Follow the cutover checklist in docs/deploy/backup-restore.md.",
  );
});
