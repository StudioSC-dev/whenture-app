# Backup and restore

This is the contract for backing up and restoring the Whenture database. It works with any S3-compatible object store and any Postgres 18 server. No provider is chosen here; E1b picks them and wires them in.

The code is in `packages/backup`. The S3 storage adapter is in `packages/adapters/src/s3-blob`. The home server keeps its own nightly `pg_dump` loop, outside this repository; this document is about the cloud database.

## What gets backed up

A custom-format `pg_dump` of the `app`, `prices` and `drizzle` schemas, taken by a dedicated read-only login (a member of the `whenture_backup` role, created by `packages/db/sql/roles.sql`). The `drizzle` schema holds the migration journal, which a restore needs so the matching release's migrations apply only what is missing. Nothing else is dumped, and the login cannot read any other schema.

The rows of `app.flight_lookup` are left out of the dump. They hold what the flight source answered, its terms allow no store of that data past 7 days, and a backup is kept for longer. The table's definition is dumped, so a restore has the table, empty. `app.flight_source_call` holds only the times of calls and is dumped in full, so the call caps carry over to a restored database. The details a traveler saved into a booking are in the booking and are backed up with it.

Each run writes two objects to the backup bucket:

- `backups/whenture-<UTC timestamp>.dump`, the dump, with the timestamp as `YYYYMMDDTHHMMSSZ`.
- `backups/whenture-<UTC timestamp>.manifest.json`, with the exact byte count, the sha256, the source Postgres version, the migration level (how many migrations the source had applied) and the hash of the latest one.

A backup is verified only when its manifest parses, names its dump, and the dump's size and sha256 match. A dump without a verifying manifest is never counted as a backup.

**The files of bookings are not in it.** The dump holds their rows (name, size, storage key), and the objects live only in the API's file bucket (`FILES_S3_*` in [cloud-build.md](cloud-build.md)). Backing up those objects is later work (D3).

**A copied or restored database must not use the live file bucket.** Removing a file deletes its object, so a removal in the copy would delete the live one. Start an API on a copy with `FILES_STORE` unset, or with storage of its own. Only the cutover gives the restored database the live bucket. A file removed after the backup was made then shows in its booking again, and opening it answers 404, because its object is gone.

## Commands

All three read their settings from the environment and exit non-zero with a one-line message on any failure. No message or log line holds a secret.

| Command | What it does |
|---|---|
| `pnpm --filter @whenture/backup backup` | Dumps, uploads the dump and then the manifest, checks the new backup verifies, then applies retention |
| `pnpm --filter @whenture/backup age-check` | Fails when the newest verified backup is older than `BACKUP_MAX_AGE_HOURS` |
| `pnpm --filter @whenture/backup restore` | Restores a verified backup into a fresh empty database and checks it |

Each runs as `node packages/backup/src/bin/<name>.ts` from a checkout of the release (Node 24 runs the TypeScript directly).

### PostgreSQL 18 client tools

`pg_dump` and `pg_restore` must both be version 18 or newer (`pg_dump` refuses a server newer than itself). `PG_DUMP_BIN` and `PG_RESTORE_BIN` name the programs to run (default `pg_dump` and `pg_restore` from `PATH`). A machine with older client tools can point them at `packages/backup/pg18/pg_dump` and `packages/backup/pg18/pg_restore`, which run the tools from the `postgres:18` image through Docker (override the image with `PG18_IMAGE`). The connection is passed in `PG*` environment variables, never on a command line.

## What E1b supplies

Provider-neutral inputs, from whichever hosting is chosen:

| Input | Used by | Notes |
|---|---|---|
| Postgres 18 server for the app | all | Any Postgres 18, with an owner login for migrations |
| `BACKUP_DATABASE_URL` | backup | Connection string for a login in `whenture_backup`: `CREATE ROLE <name> LOGIN PASSWORD '<from the password manager>' IN ROLE whenture_backup;` |
| `BACKUP_S3_ENDPOINT` | all three | URL of the S3 API |
| `BACKUP_S3_REGION` | all three | Region name the store expects |
| `BACKUP_S3_BUCKET` | all three | A private bucket, separate from the file bucket. No public access |
| `BACKUP_S3_ACCESS_KEY_ID`, `BACKUP_S3_SECRET_ACCESS_KEY` | all three | Key pair limited to that bucket: list, get, put and delete |
| `BACKUP_S3_FORCE_PATH_STYLE` | all three | `true` or `false` (default `false`); `true` for stores that need path-style URLs |
| A scheduler | backup, age-check | Anything that can run a command on a timetable and notify the owner when it fails |
| A restore target | restore | A fresh, empty Postgres 18 database and its owner connection string |

Keep the secrets in the password manager and in the scheduler's secret store, never in the repository.

## Schedule

Run the backup once a day, **off the hour**, for example at 03:17 in the owner's time zone. Many schedulers delay or drop runs at the top of the hour, and a quarter past is quieter.

Run the age check on its own schedule, also off the hour and a few hours after the backup (for example 08:42), so a missed backup is noticed the same morning.

## Retention

`BACKUP_KEEP_DAYS` (default 30). After a successful backup, the command deletes every backup older than the cutoff, which is the run time minus that many days. A backup exactly at the cutoff stays. The newest verified backup is never deleted, even if it is older than the cutoff, so a long outage never leaves the bucket empty. Dumps with no verifying manifest age out the same way.

If a deletion fails, the command still tries the rest, then exits non-zero. The newest verified backup is untouched.

A bucket lifecycle rule is a fine second layer but is not required; the command does its own pruning.

## Failures

The backup command exits non-zero, keeps the previous verified backup, and leaves no new backup that verifies, when:

- the database cannot be reached;
- `pg_dump` exits non-zero, even after writing partial output;
- the dump is not a custom-format archive, or is smaller than `BACKUP_MIN_BYTES` (default 16384);
- the dump or the manifest cannot be uploaded;
- the uploaded backup does not verify.

The dump is read into memory for the upload and the checks, so the database must stay small enough for that (tens of megabytes is the design size).

## Age alert

`BACKUP_MAX_AGE_HOURS` (default 26, which is a daily backup plus two hours of slack). The age check passes when the newest verified backup is no older than that. A newer dump with a missing or mismatched manifest does not count, and does not fail the check by itself. It fails, with a message naming the reason, when there are no backups, when no backup verifies, or when the newest verified one is too old. E1b wires its exit code to a notification.

## Restore

Use this when the database is lost or corrupt. **Never restore over the live database.** The command refuses a target that already has the `app`, `prices` or `drizzle` schema.

1. Create a fresh, empty Postgres 18 database and note its owner connection string.
2. From a checkout of the release that made the backup (or a newer one), set `RESTORE_OWNER_DATABASE_URL` to that owner connection string and the `BACKUP_S3_*` settings, then run the restore command. `RESTORE_BACKUP_KEY` picks a specific dump; the default is the newest verified backup.
3. The command does these steps in order and stops at the first failure, naming the step:
   1. Verify the manifest and the sha256 of the dump. A tampered or truncated dump stops here, before anything touches the target.
   2. Check the target is empty.
   3. Run `pg_restore --no-owner --no-acl --exit-on-error`.
   4. Run the migrations from the matching release (`packages/db/scripts/migrate.ts`). This must come before the roles: `--no-acl` also drops the revoke on the `SECURITY DEFINER` function `prices.ensure_partitions`, so PostgreSQL's default PUBLIC execute comes back, and the migrations (`packages/db/sql/partitions.sql`) put the revoke back.
   5. Apply the roles (`packages/db/scripts/roles.ts`).
   6. Create the `powersync` publication again. `pg_dump` with schema filters leaves publications out, and the restored migration journal already lists the migration that made it, so the command creates it for exactly the synced tables in the release's `packages/db/sync/inventory.ts`.
   7. Check the migration level is at least the backup's.
   8. Check the privileges: PUBLIC, `whenture_api` and `whenture_backup` (and any role named in `RESTORE_CHECK_ROLES`, for example login roles) cannot execute `prices.ensure_partitions`, and `whenture_api` can read every table in `app`. Then check that `pg_publication` has `powersync` and lists exactly the synced tables.
4. The command prints `READY FOR CUTOVER` only after step 8 passes, and then ends. Anything else is a non-zero exit with no such line. It changes nothing but the target database.

`RESTORE_RELEASE_DIR` points at the release checkout whose scripts run (default: the checkout the command runs from).

### Cutover checklist

The restored database has the roles but no logins. Do these in order:

1. Create the logins with fresh passwords from the password manager: the runtime login (`CREATE ROLE <name> LOGIN PASSWORD '...' IN ROLE whenture_api`) and the backup login (`... IN ROLE whenture_backup`). Check `has_function_privilege('<login>', 'prices.ensure_partitions(int)', 'EXECUTE')` is false for each (or list them in `RESTORE_CHECK_ROLES` and re-run the privilege step).
2. PowerSync: the target must run `wal_level=logical`. Create the `powersync_replication` login as in the `README.md` Commands table (`CREATE ROLE powersync_replication LOGIN REPLICATION PASSWORD '<password from your secret store>' IN ROLE whenture_powersync;`, the password never in the repository), repoint the PowerSync service at the new database, and let it create a fresh replication slot and bootstrap again. Add `powersync_replication` to `RESTORE_CHECK_ROLES` and re-run the privilege step so it is covered.
3. Compare row counts of `app.trip`, `app.booking` and `app.stop` with the last known values.
4. Empty the sessions, as the owner: `TRUNCATE app.auth_session;`. A backup holds the sessions that were live when it was made, so without this a session that was signed out since would work again. Both travelers sign in once more after the cutover.
5. Switch these variables together, in the deployed configuration, to the new database: `API_DATABASE_URL` (the runtime login), `OWNER_DATABASE_URL` (the owner, for migrations) and `BACKUP_DATABASE_URL` (the backup login). Switching only some leaves the app, the migrations or the backups pointed at the old database.
6. Stop every API that still uses the old database. Then start the API against the new database with the live `FILES_STORE` settings, and check that a signed-in call succeeds for one of the two users.
7. Keep the old database until the new one has run for a day.

E1b owns host configuration and deployment; this checklist names what to switch, not where it lives.

## Testing

`packages/backup/test` runs every behaviour above in CI against a real Postgres 18 and a real S3-compatible server in throwaway containers: the dump and manifest, retention, each failure, the age check, the restore (fixture rows, migration level, privileges, tampering, each failing step), and the backup login's privileges. The tests use the Docker-based client tools from `packages/backup/pg18`, so they need Docker and nothing else on the host.
