# Running Whenture on Azure Container Apps

How the hosted app is set up, deployed, checked, rolled back, rotated and turned off. The choice of providers and its reasons are in [ADR 0009](../adr/0009-hosting.md). The image and its settings are in [cloud-build.md](cloud-build.md), the backups in [backup-restore.md](backup-restore.md); this runbook fills those contracts in and changes neither.

| Part | Where |
|---|---|
| App `whenture-api` and job `whenture-migrate` | Azure Container Apps, Consumption plan, Southeast Asia, in one resource group |
| Database | Neon Free, Postgres 18, AWS Singapore |
| Booking files, backups | Two private Cloudflare R2 buckets |
| Image | `ghcr.io/studiosc-dev/whenture-api:<sha>` (public) |
| Deploy, uptime, backup | `.github/workflows/deploy.yml`, `uptime.yml`, `backup.yml` |
| Address | `https://whenture.studiosc.dev` |

## Rules for every step

- **Placeholders.** Ids, the names of generated resources and every secret are written here as `'<placeholder>'`. Real values never go into this repository, an issue, a pull request or a ticket comment. Mask them when posting a check's output.
- **Secrets come from the password manager.** A new secret is saved there first, then copied to Azure or GitHub, and its name (never its value) is added to the key list. Read one into the shell with `read -rs NAME` and `export NAME`; never type it into a command line or a file in a checkout.
- **No secret on a command line.** Other users of a machine can read a running command's arguments. `psql` gets its connection from `PG*` settings made from a URL in the environment (`as_db`, below), never a URL argument. Azure secrets go in through Azure CLI's `@file` argument form, from files only you can read, deleted when the block ends; `@-` reads the value from standard input. `printf` is a shell builtin, so writing a secret with it starts no process.
- **Each block stops at the first failed check.** A block in parentheses runs as a subshell with `set -euo pipefail`. It is always a command of its own, never the left side of `&&` or `||`, because bash ignores `set -e` there. A check that fails prints `STOP` and ends the block; any other command that fails ends it with its own error. Nothing after it in that block runs. Do not go on to the next step after either.
- **Recorded values.** Values a later step needs (commit SHAs, run ids, revision names, the backup key, the Azure ids, the time the schedules went on) are appended to `$STATE`, a file outside every checkout that only you can read. A block that records is followed by a line that reads `$STATE` back only when the block succeeded, so the shell has them too. The file holds no secret.
- **Runs are found by id, and only when they are provably this start's.** `dispatch` starts a workflow on `main` and takes the run that start made only if it is the one run of that workflow started by hand on `main` since just before the start, newer than every run before it, started by the signed-in GitHub account, with the title the workflow gives that kind of run (`deploy, full` or `deploy, image only` for a deploy). If there is no such run, or more than one, it stops and cancels nothing. GitHub does not show a run's inputs; the deploy's title stands in for its one input, and `uptime`'s `base_url` cannot be checked. Every start names the commit it is for: a pinned one (`FIRST_SHA`, a release's SHA) or the one the caller just read. If the branch is on another commit, nothing is started. A run that is provably this start's but on another commit (the branch moved in the moment before the start) is cancelled, which happens within seconds, long before the image is built. `finish` waits for a run and prints its conclusion.
- **Tools.** The Azure CLI with the `containerapp` and `log-analytics` extensions, the GitHub CLI, `psql` 16 or newer, `python3`, `curl`, `jq`, `openssl`, Docker, and a checkout of this repository.
- **TLS.** Every database URL ends in `sslmode=verify-full` and has no `channel_binding` (the driver would pass it to the server as a setting). `psql` and `pg_dump` also need `PGSSLROOTCERT=system` to find the root certificates.

Set the shell up once per session, in bash, from the checkout:

```sh
export REPO=StudioSC-dev/whenture-app
export LOCATION=southeastasia
export RG='<resource-group>'
export ENVIRONMENT='<containerapps-environment>'
export WORKSPACE='<log-analytics-workspace>'
export IDENTITY='<managed-identity>'
export SUBSCRIPTION='<subscription-id>'
export CF_ACCOUNT='<cloudflare-account-id>'
export CF_ZONE='<studiosc-dev-zone-id>'
export FILES_BUCKET='<files-bucket>'
export BACKUP_BUCKET='<backup-bucket>'
export R2_ENDPOINT="https://$CF_ACCOUNT.r2.cloudflarestorage.com"
export PGSSLROOTCERT=system
export IMAGE_REPO=ghcr.io/studiosc-dev/whenture-api
export STATE="$HOME/.whenture-go-live"
(umask 077 && touch "$STATE")
# shellcheck source=/dev/null
. "$STATE"

# Appends a recorded value to $STATE (never a secret).
record() { printf '%s=%q\n' "$1" "$2" >> "$STATE"; }
# The commit a branch of the repository points to now.
branch_sha() { git ls-remote "https://github.com/$REPO" "refs/heads/${1:-main}" | cut -f1; }
run_sha() { gh run view "$1" --repo "$REPO" --json headSha --jq .headSha; }
# The ids of the runs of a workflow started by hand on a branch, created at or after a time and
# newer than a run id, oldest first.
new_runs() {
  gh run list --repo "$REPO" --workflow "$1" --event workflow_dispatch --branch "$2" \
    --created ">=$3" --limit 50 --json databaseId \
    --jq "[.[] | select(.databaseId > $4) | .databaseId] | sort | .[]"
}
# Starts a workflow on main (or on $BRANCH) at an expected commit and prints the id of the run that
# start made. Usage: dispatch WORKFLOW TITLE SHA [-f input=value ...]. If the branch is not on SHA,
# nothing is started. The run must be the only new one, started by the signed-in account, with that
# title; otherwise it stops and cancels nothing. A run that passes those checks but is not on SHA is
# cancelled.
dispatch() {
  local workflow=$1 title=$2 expected=$3 branch=${BRANCH:-main} me sha newest since runs run info want
  shift 3
  [[ "$expected" =~ ^[0-9a-f]{40}$ ]] || { echo "STOP: dispatch needs the commit SHA to run on" >&2; return 1; }
  me=$(gh api user --jq .login) || return 1
  newest=$(gh run list --repo "$REPO" --workflow "$workflow" --limit 1 --json databaseId \
    --jq '.[0].databaseId // 0') || return 1
  # Two minutes back, in case this machine's clock is ahead; the id check keeps older runs out.
  since=$(date -u -d '-2 minutes' +%Y-%m-%dT%H:%M:%SZ)
  sha=$(branch_sha "$branch") || return 1
  if [ "$sha" != "$expected" ]; then
    echo "STOP: $branch is not on the expected commit; nothing was started" >&2
    return 1
  fi
  gh workflow run "$workflow" --repo "$REPO" --ref "$branch" "$@" >&2 || return 1
  runs=""
  for _ in $(seq 1 60); do
    runs=$(new_runs "$workflow" "$branch" "$since" "$newest") || return 1
    [ -n "$runs" ] && break
    sleep 5
  done
  if [ -z "$runs" ]; then echo "STOP: no new $workflow run appeared" >&2; return 1; fi
  # A start made by someone else at the same time would show up too: wait, then count again.
  sleep 15
  runs=$(new_runs "$workflow" "$branch" "$since" "$newest") || return 1
  if [ "$(wc -l <<<"$runs")" != 1 ]; then
    echo "STOP: more than one new $workflow run; none is taken as this start's and none is cancelled" >&2
    return 1
  fi
  run=$runs
  info=$(gh api "repos/$REPO/actions/runs/$run" \
    --jq '[.event, .display_title, .head_branch, .triggering_actor.login] | @tsv') || return 1
  want=$(printf '%s\t%s\t%s\t%s' workflow_dispatch "$title" "$branch" "$me")
  if [ "$info" != "$want" ]; then
    echo "STOP: run $run does not show it is this start's (event, title, branch or account); it is left alone" >&2
    return 1
  fi
  if [ "$(run_sha "$run")" != "$expected" ]; then
    gh run cancel "$run" --repo "$REPO" >&2 || true
    echo "STOP: run $run is not on the expected commit; it was cancelled" >&2
    return 1
  fi
  printf '%s\n' "$run"
}
# Waits for a run to end and prints its conclusion: success, failure, cancelled and so on.
finish() {
  gh run watch "$1" --repo "$REPO" >/dev/null 2>&1 || true
  gh run view "$1" --repo "$REPO" --json conclusion --jq .conclusion
}
# The id of the earliest scheduled run of a workflow created after the schedules went on (part 10),
# or nothing if there is none yet.
first_scheduled() {
  gh run list --repo "$REPO" --workflow "$1" --event schedule --created ">=$SCHEDULES_ON" --limit 500 \
    --json databaseId,createdAt --jq 'sort_by(.createdAt) | .[0].databaseId // empty'
}
# Runs a command with libpq's settings made from the database URL in the named variable, so no
# password is on a command line. Only libpq's own settings are taken: host, port, user, password,
# database and sslmode. Anything else in the URL (idle_timeout, for the API's driver) is left out.
as_db() {
  local name=$1 settings
  shift
  settings=$(python3 -I -c '
import os, shlex, sys, urllib.parse as u
p = u.urlsplit(os.environ[sys.argv[1]])
q = dict(u.parse_qsl(p.query))
pairs = [("PGHOST", p.hostname or ""), ("PGPORT", str(p.port or 5432)),
         ("PGUSER", u.unquote(p.username or "")), ("PGPASSWORD", u.unquote(p.password or "")),
         ("PGDATABASE", p.path.lstrip("/")), ("PGSSLMODE", q.get("sslmode", "verify-full"))]
print("\n".join("export %s=%s" % (k, shlex.quote(v)) for k, v in pairs))
' "$name") || return 1
  (eval "$settings" && "$@")
}
# Cloudflare's API, with the token in a header read from standard input.
cf() { printf 'Authorization: Bearer %s\n' "$CF_API_TOKEN" | curl -fsS -H @- "$@"; }
# The AWS CLI in Docker, on R2, with one bucket's token. Files it reads or writes are in $PWD.
s3() {
  docker run --rm -e AWS_ACCESS_KEY_ID -e AWS_SECRET_ACCESS_KEY -e AWS_DEFAULT_REGION=auto \
    -v "$PWD:/w" -w /w amazon/aws-cli --endpoint-url "$R2_ENDPOINT" "$@"
}
as_files() { (export AWS_ACCESS_KEY_ID="$FILES_KEY_ID" AWS_SECRET_ACCESS_KEY="$FILES_SECRET" && s3 "$@"); }
as_backup() { (export AWS_ACCESS_KEY_ID="$BACKUP_KEY_ID" AWS_SECRET_ACCESS_KEY="$BACKUP_SECRET" && s3 "$@"); }
# The revision that serves all traffic, as "name image health".
serving() {
  az containerapp revision list --name whenture-api --resource-group "$RG" \
    --query "[?properties.trafficWeight==\`100\`].[name, properties.template.containers[0].image, properties.healthState]" \
    --output tsv
}
# Waits until exactly one revision serves all traffic, runs the given image and is healthy, and
# GET /healthz then answers 200 with exactly {"ok":true} (no redirect is followed).
serves() {
  local image=$1 want answer
  want=$(printf '{"ok":true}\n200')
  for _ in $(seq 1 30); do
    curl -sS -o /dev/null --max-time 90 https://whenture.studiosc.dev/healthz 2>/dev/null || true
    if serving | awk -v want="$image" 'NF { n++; ok = ($2 == want && $3 == "Healthy") } END { exit !(n == 1 && ok) }'; then
      answer=$(curl -sS --max-time 90 -w '\n%{http_code}' https://whenture.studiosc.dev/healthz 2>/dev/null) || answer=""
      if [ "$answer" = "$want" ]; then
        echo "serving $image, healthy, and /healthz answers 200 {\"ok\":true}"
        return 0
      fi
    fi
    sleep 10
  done
  echo "STOP: $image is not serving all traffic, healthy, with /healthz 200 {\"ok\":true}" >&2
  return 1
}

case "$RG$ENVIRONMENT$WORKSPACE$IDENTITY$SUBSCRIPTION$CF_ACCOUNT$CF_ZONE$FILES_BUCKET$BACKUP_BUCKET" in
  *'<'*) echo "STOP: fill in every <placeholder> first" ;;
  *) az account set --subscription "$SUBSCRIPTION" && echo "setup ok" ;;
esac
```

## Going online, in this order

Start only when STU-868 is merged and `main` is green. Each part below is one numbered block; do them in this order: 1, 2, 3, then 4 to 7, then 8, 9, 10.

### 1. The resource group

1. Register the providers and make the group:

   ```sh
   (
     set -euo pipefail
     az provider register --namespace Microsoft.App --wait
     az provider register --namespace Microsoft.OperationalInsights --wait
     az group create --name "$RG" --location "$LOCATION" --output none
   )
   ```

### 2. Identity and GitHub

1. Make the managed identity and record its ids:

   ```sh
   (
     set -euo pipefail
     az identity create --name "$IDENTITY" --resource-group "$RG" --location "$LOCATION" --output none
     client=$(az identity show --name "$IDENTITY" --resource-group "$RG" --query clientId --output tsv)
     principal=$(az identity show --name "$IDENTITY" --resource-group "$RG" --query principalId --output tsv)
     tenant=$(az account show --query tenantId --output tsv)
     test -n "$client" && test -n "$principal" && test -n "$tenant" || { echo "STOP: an id is missing"; exit 1; }
     record CLIENT_ID "$client"; record PRINCIPAL_ID "$principal"; record TENANT_ID "$tenant"
   )
   status=$?; if [ "$status" = 0 ]; then . "$STATE"; fi
   ```

2. Let deploys from the `production` environment sign in as it, and make it Contributor on the resource group only:

   ```sh
   (
     set -euo pipefail
     az identity federated-credential create --name github-production \
       --identity-name "$IDENTITY" --resource-group "$RG" \
       --issuer https://token.actions.githubusercontent.com \
       --subject repo:StudioSC-dev/whenture-app:environment:production \
       --audiences api://AzureADTokenExchange --output none
     az role assignment create --assignee-object-id "$PRINCIPAL_ID" \
       --assignee-principal-type ServicePrincipal --role Contributor \
       --scope "$(az group show --name "$RG" --query id --output tsv)" --output none
   )
   ```

3. Make the environments `production` and `backup`, each usable from `main` only:

   ```sh
   (
     set -euo pipefail
     for env in production backup; do
       echo '{"deployment_branch_policy":{"protected_branches":false,"custom_branch_policies":true}}' |
         gh api --method PUT "repos/$REPO/environments/$env" --input - >/dev/null
       gh api --method POST "repos/$REPO/environments/$env/deployment-branch-policies" \
         -f name=main -f type=branch >/dev/null
     done
   )
   ```

4. Give `production` the three Azure ids as secrets and the resource group as a variable. The ids are not credentials, but as secrets GitHub masks them in the run logs, which are public:

   ```sh
   (
     set -euo pipefail
     printf '%s' "$CLIENT_ID" | gh secret set AZURE_CLIENT_ID --env production --repo "$REPO"
     printf '%s' "$TENANT_ID" | gh secret set AZURE_TENANT_ID --env production --repo "$REPO"
     printf '%s' "$SUBSCRIPTION" | gh secret set AZURE_SUBSCRIPTION_ID --env production --repo "$REPO"
     gh variable set AZURE_RESOURCE_GROUP --env production --repo "$REPO" --body "$RG"
   )
   ```

   The `backup` secrets are set in parts 4 and 5.

### 3. The first image

1. Push the image only, from `main`, and record its commit as `FIRST_SHA`. Its image and a checkout of it are used for everything below:

   ```sh
   (
     set -euo pipefail
     sha=$(branch_sha main)
     run=$(dispatch deploy.yml 'deploy, image only' "$sha" -f image_only=true)
     test "$(finish "$run")" = success || { echo "STOP: the image run $run did not succeed"; exit 1; }
     record FIRST_SHA "$sha"
     echo "FIRST_SHA recorded from run $run"
   )
   status=$?; if [ "$status" = 0 ]; then . "$STATE"; fi
   ```

2. On GitHub, in the organization's packages, open `whenture-api`, Package settings, and change its visibility to Public. Check that it pulls without credentials:

   ```sh
   (
     set -euo pipefail
     docker logout ghcr.io
     docker pull "$IMAGE_REPO:$FIRST_SHA"
   )
   ```

### 4. Storage (AC4)

1. If R2 is not switched on for the Cloudflare account, the owner switches it on in the dashboard first.

2. Make the two private buckets, with a Cloudflare API token that may edit R2 (`read -rs CF_API_TOKEN`):

   ```sh
   (
     set -euo pipefail
     for bucket in "$FILES_BUCKET" "$BACKUP_BUCKET"; do
       cf -X POST -H 'Content-Type: application/json' \
         --data "$(jq -n --arg n "$bucket" '{name: $n, locationHint: "apac"}')" \
         "https://api.cloudflare.com/client/v4/accounts/$CF_ACCOUNT/r2/buckets" | jq -e .success >/dev/null
     done
   )
   ```

3. In the dashboard (R2, Manage API tokens), make one token per bucket: permission Object Read & Write, applied to that bucket only. Save each Access Key ID and Secret Access Key in the password manager as the files keys and the backup keys, then read all four into the shell:

   ```sh
   read -rs FILES_KEY_ID; read -rs FILES_SECRET; read -rs BACKUP_KEY_ID; read -rs BACKUP_SECRET
   ```

4. Give the `backup` environment its bucket settings:

   ```sh
   (
     set -euo pipefail
     printf '%s' "$R2_ENDPOINT" | gh secret set BACKUP_S3_ENDPOINT --env backup --repo "$REPO"
     printf '%s' "$BACKUP_BUCKET" | gh secret set BACKUP_S3_BUCKET --env backup --repo "$REPO"
     printf '%s' "$BACKUP_KEY_ID" | gh secret set BACKUP_S3_ACCESS_KEY_ID --env backup --repo "$REPO"
     printf '%s' "$BACKUP_SECRET" | gh secret set BACKUP_S3_SECRET_ACCESS_KEY --env backup --repo "$REPO"
   )
   ```

5. Check AC4. Both buckets are listed, and neither has public access (the managed public address is off and there is no custom domain):

   ```sh
   (
     set -euo pipefail
     names=$(cf "https://api.cloudflare.com/client/v4/accounts/$CF_ACCOUNT/r2/buckets" | jq -r '.result.buckets[].name')
     for bucket in "$FILES_BUCKET" "$BACKUP_BUCKET"; do
       grep -qxF -e "$bucket" <<<"$names" || { echo "STOP: a bucket is missing"; exit 1; }
       base="https://api.cloudflare.com/client/v4/accounts/$CF_ACCOUNT/r2/buckets/$bucket/domains"
       test "$(cf "$base/managed" | jq .result.enabled)" = false || { echo "STOP: a bucket has its public address on"; exit 1; }
       test "$(cf "$base/custom" | jq '.result.domains | length')" = 0 || { echo "STOP: a bucket has a custom domain"; exit 1; }
     done
     echo "both buckets exist, with no public address and no custom domain"
   )
   ```

6. Put a test object in each bucket with that bucket's token, read each back with the same token, ask for each without credentials, then try each token on the other bucket's object, which exists. Both objects are deleted at the end, whatever happens:

   ```sh
   (
     set -euo pipefail
     work=$(mktemp -d)
     cleanup() {
       (cd "$work" && as_files s3api delete-object --bucket "$FILES_BUCKET" --key check/ac4.bin >/dev/null) || true
       (cd "$work" && as_backup s3api delete-object --bucket "$BACKUP_BUCKET" --key check/ac4.bin >/dev/null) || true
       rm -rf "$work"
     }
     trap cleanup EXIT
     cd "$work"
     head -c 1024 /dev/urandom > ac4.bin
     as_files s3api put-object --bucket "$FILES_BUCKET" --key check/ac4.bin --body ac4.bin --output text >/dev/null
     as_backup s3api put-object --bucket "$BACKUP_BUCKET" --key check/ac4.bin --body ac4.bin --output text >/dev/null
     as_files s3api get-object --bucket "$FILES_BUCKET" --key check/ac4.bin files.bin --output text >/dev/null
     as_backup s3api get-object --bucket "$BACKUP_BUCKET" --key check/ac4.bin backup.bin --output text >/dev/null
     if ! cmp -s ac4.bin files.bin || ! cmp -s ac4.bin backup.bin; then echo "STOP: a read did not give the same bytes"; exit 1; fi
     echo "each token writes and reads its own bucket"
     for bucket in "$FILES_BUCKET" "$BACKUP_BUCKET"; do
       code=$(curl -s -o /dev/null -w '%{http_code}' "$R2_ENDPOINT/$bucket/check/ac4.bin")
       case "$code" in
         400 | 403) echo "without credentials: $code" ;;
         *) echo "STOP: without credentials a bucket answered $code"; exit 1 ;;
       esac
     done
     # Refused means access denied. Any other failure (no such key, no connection) proves nothing.
     if out=$(as_files s3api get-object --bucket "$BACKUP_BUCKET" --key check/ac4.bin x.bin 2>&1); then
       echo "STOP: the files token read the backup bucket"; exit 1
     fi
     grep -qE '\((AccessDenied|403)\)' <<<"$out" || { echo "STOP: the files token failed on the backup bucket, but not with access denied"; exit 1; }
     if out=$(as_backup s3api get-object --bucket "$FILES_BUCKET" --key check/ac4.bin x.bin 2>&1); then
       echo "STOP: the backup token read the files bucket"; exit 1
     fi
     grep -qE '\((AccessDenied|403)\)' <<<"$out" || { echo "STOP: the backup token failed on the files bucket, but not with access denied"; exit 1; }
     echo "each token is denied on the other bucket"
   )
   ```

### 5. Database (AC5)

1. Read the owner URL: the direct endpoint (not the pooler), database `neondb`, ending in `?sslmode=verify-full`, with no `channel_binding`:

   ```sh
   read -rs OWNER_DATABASE_URL; export OWNER_DATABASE_URL
   ```

2. Run the migration from the recorded image, then the roles from a checkout of the recorded commit. The URL goes in through the environment (`-e NAME` passes the name only):

   ```sh
   (
     set -euo pipefail
     docker run --rm -e OWNER_DATABASE_URL "$IMAGE_REPO:$FIRST_SHA" node dist/migrate.js
     git worktree add --detach ../whenture-release "$FIRST_SHA"
     cd ../whenture-release
     pnpm install --frozen-lockfile
     pnpm db:roles
   )
   ```

3. Make the two logins, each with a new random password saved in the password manager first:

   ```sh
   API_PASSWORD=$(openssl rand -hex 24); BACKUP_PASSWORD=$(openssl rand -hex 24)
   export API_PASSWORD BACKUP_PASSWORD
   # Save both in the password manager now.
   (
     set -euo pipefail
     as_db OWNER_DATABASE_URL psql -v ON_ERROR_STOP=1 <<'SQL'
   \getenv api_password API_PASSWORD
   \getenv backup_password BACKUP_PASSWORD
   CREATE ROLE api_cloud LOGIN PASSWORD :'api_password' IN ROLE whenture_api;
   CREATE ROLE backup_cloud LOGIN PASSWORD :'backup_password' IN ROLE whenture_backup;
   SQL
   )
   ```

4. Build the two connection strings from the owner URL's host and save them in the password manager. The API's URL keeps `idle_timeout=60`, a setting of its driver; `as_db` leaves it out for `psql`:

   ```sh
   HOST=$(as_db OWNER_DATABASE_URL printenv PGHOST)
   export API_DATABASE_URL="postgresql://api_cloud:$API_PASSWORD@$HOST/neondb?sslmode=verify-full&idle_timeout=60"
   export BACKUP_DATABASE_URL="postgresql://backup_cloud:$BACKUP_PASSWORD@$HOST/neondb?sslmode=verify-full"
   printf '%s' "$BACKUP_DATABASE_URL" | gh secret set BACKUP_DATABASE_URL --env backup --repo "$REPO"
   ```

5. Check AC5. The migration journal matches the one at the recorded commit, the six group roles exist, and each login is in its own group only, with no special rights:

   ```sh
   (
     set -euo pipefail
     work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
     as_db OWNER_DATABASE_URL psql -At -c 'SELECT created_at FROM drizzle.__drizzle_migrations ORDER BY id' > "$work/db.txt"
     jq -r '.entries[].when' ../whenture-release/packages/db/migrations/meta/_journal.json > "$work/repo.txt"
     diff "$work/db.txt" "$work/repo.txt" >/dev/null || { echo "STOP: the journal differs"; exit 1; }
     echo "journal matches"
     as_db OWNER_DATABASE_URL psql -At > "$work/roles.txt" <<'SQL'
   SELECT string_agg(rolname, ' ' ORDER BY rolname) FROM pg_roles WHERE rolname LIKE 'whenture\_%' AND NOT rolcanlogin;
   SELECT r.rolname, string_agg(g.rolname, ' ') FROM pg_roles r
     JOIN pg_auth_members m ON m.member = r.oid JOIN pg_roles g ON g.oid = m.roleid
     WHERE r.rolname IN ('api_cloud', 'backup_cloud') GROUP BY r.rolname ORDER BY 1;
   SELECT rolname, rolsuper, rolcreaterole, rolcreatedb FROM pg_roles
     WHERE rolname IN ('api_cloud', 'backup_cloud') ORDER BY 1;
   SQL
     printf '%s\n' \
       'whenture_analytics whenture_api whenture_backup whenture_notebook whenture_powersync whenture_scraper' \
       'api_cloud|whenture_api' 'backup_cloud|whenture_backup' 'api_cloud|f|f|f' 'backup_cloud|f|f|f' > "$work/want.txt"
     diff "$work/want.txt" "$work/roles.txt" || { echo "STOP: the roles are not as expected"; exit 1; }
     echo "six group roles; each login in its own group, with no special rights"
   )
   ```

6. `api_cloud` connects with `verify-full` and is refused outside its grants, and the server refuses a connection without TLS. The last check asks with TLS and GSS encryption off and `PGSSLROOTCERT` unset, so libpq itself has nothing to object to, and `psql -X` reads no startup file. It counts only the server's refusal of the connection itself: every line of the output is libpq's `connection to server ... failed: FATAL:` line. An `ERROR:` (sent once a session exists), an error of libpq's own (a rejected option, a missing root certificate) or any other output is a `STOP`. Assumed, not confirmed offline: Neon refuses a connection without TLS with a `FATAL` such as `connection is insecure (try using sslmode=require)`. If it answers with an `ERROR` instead, the block stops, and the answer is looked at before going on:

   ```sh
   (
     set -euo pipefail
     test "$(as_db API_DATABASE_URL psql -At -c 'SELECT current_user')" = api_cloud ||
       { echo "STOP: api_cloud did not connect"; exit 1; }
     if out=$(as_db API_DATABASE_URL psql -At -c 'SELECT count(*) FROM drizzle.__drizzle_migrations' 2>&1); then
       echo "STOP: api_cloud read the drizzle schema"; exit 1
     fi
     grep -q 'permission denied for schema drizzle' <<<"$out" ||
       { echo "STOP: the drizzle read failed, but not with permission denied"; exit 1; }
     if out=$(as_db API_DATABASE_URL env -u PGSSLROOTCERT PGSSLMODE=disable PGGSSENCMODE=disable \
       psql -X -At -c 'SELECT 1' 2>&1); then
       echo "STOP: the server took a connection without TLS"; exit 1
     fi
     if grep -qiE 'weak sslmode|invalid sslmode|invalid gssencmode|invalid connection option|root certificate' <<<"$out"; then
       echo "STOP: libpq refused the settings itself; the server was not asked"; exit 1
     fi
     refusal='^(psql: error: )?connection to server .* failed: FATAL:  '
     if [ -z "$out" ] || grep -vqE "$refusal" <<<"$out"; then
       echo "STOP: the connection without TLS failed, but not only with the server refusing the connection"; exit 1
     fi
     if grep -qF 'connection is insecure' <<<"$out"; then echo "the server refused the connection: connection is insecure"
     else echo "the server refused the connection with another FATAL than the one assumed: look at it before going on"; fi
     echo "api_cloud connects with verify-full, is refused the drizzle schema, and no TLS is refused"
   )
   ```

### 6. The two travelers

1. Each traveler opens Google's OAuth 2.0 Playground, picks the scope `openid`, authorizes, exchanges the code for tokens, and copies the `id_token`. Its subject is read into the shell without being shown, never into a log, the repo or a ticket. The first traveler:

   ```sh
   read -rs ID_TOKEN
   SUBJECT_ONE=$(printf '%s' "$ID_TOKEN" | jq -rR 'split(".")[1] | gsub("-"; "+") | gsub("_"; "/") | @base64d | fromjson | .sub')
   unset ID_TOKEN; export SUBJECT_ONE
   if [ -n "$SUBJECT_ONE" ]; then echo "first subject read"; else echo "STOP: no subject"; fi
   ```

   Then the second traveler, the same way:

   ```sh
   read -rs ID_TOKEN
   SUBJECT_TWO=$(printf '%s' "$ID_TOKEN" | jq -rR 'split(".")[1] | gsub("-"; "+") | gsub("_"; "/") | @base64d | fromjson | .sub')
   unset ID_TOKEN; export SUBJECT_TWO
   if [ -n "$SUBJECT_TWO" ] && [ "$SUBJECT_TWO" != "$SUBJECT_ONE" ]; then echo "second subject read"; else echo "STOP: no second subject"; fi
   ```

2. Add the two users and identities in one transaction:

   ```sh
   (
     set -euo pipefail
     counts=$(as_db OWNER_DATABASE_URL psql -v ON_ERROR_STOP=1 -At <<'SQL'
   \getenv one SUBJECT_ONE
   \getenv two SUBJECT_TWO
   BEGIN;
   WITH u AS (INSERT INTO app.app_user DEFAULT VALUES RETURNING id)
     INSERT INTO app.user_identity (user_id, issuer, subject) SELECT id, 'https://accounts.google.com', :'one' FROM u;
   WITH u AS (INSERT INTO app.app_user DEFAULT VALUES RETURNING id)
     INSERT INTO app.user_identity (user_id, issuer, subject) SELECT id, 'https://accounts.google.com', :'two' FROM u;
   COMMIT;
   SELECT (SELECT count(*) FROM app.app_user), (SELECT count(*) FROM app.user_identity),
     (SELECT count(*) FROM app.user_identity WHERE issuer = 'https://accounts.google.com');
   SQL
     )
     test "$(tail -n 1 <<<"$counts")" = '2|2|2' || { echo "STOP: the counts are not 2|2|2"; exit 1; }
     echo "2|2|2 (the last part of AC5)"
   )
   ```

3. For the refusal check in AC7, the owner adds a third Google account of their own as a test user of the Google client. It is never added to `app.user_identity`, and it is removed from the test users right after that check, whatever the result.

### 7. Azure (AC6)

1. The log workspace, with a daily cap of 0.1 GB, and the Container Apps environment on the Consumption plan. The workspace key goes to a file only you can read:

   ```sh
   (
     set -euo pipefail
     umask 077; work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
     az monitor log-analytics workspace create --resource-group "$RG" --workspace-name "$WORKSPACE" \
       --location "$LOCATION" --quota 0.1 --output none
     ws_id=$(az monitor log-analytics workspace show --resource-group "$RG" --workspace-name "$WORKSPACE" --query customerId --output tsv)
     az monitor log-analytics workspace get-shared-keys --resource-group "$RG" --workspace-name "$WORKSPACE" \
       --query primarySharedKey --output tsv > "$work/workspace-key"
     az containerapp env create --name "$ENVIRONMENT" --resource-group "$RG" --location "$LOCATION" \
       --enable-workload-profiles false --logs-workspace-id "$ws_id" --logs-workspace-key @"$work/workspace-key" --output none
     record WS_ID "$ws_id"
   )
   status=$?; if [ "$status" = 0 ]; then . "$STATE"; fi
   ```

2. Read the remaining secrets: the Google client id and secret (the files bucket's keys were read in part 4).

   ```sh
   read -rs OIDC_CLIENT_ID; read -rs OIDC_CLIENT_SECRET
   ```

3. The app. Every secret value is a Container Apps secret, read from a file only you can read, and the setting refers to it:

   ```sh
   (
     set -euo pipefail
     umask 077; work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
     printf 'api-database-url=%s' "$API_DATABASE_URL" > "$work/api-database-url"
     printf 'oidc-client-secret=%s' "$OIDC_CLIENT_SECRET" > "$work/oidc-client-secret"
     printf 'files-key-id=%s' "$FILES_KEY_ID" > "$work/files-key-id"
     printf 'files-secret=%s' "$FILES_SECRET" > "$work/files-secret"
     az containerapp create --name whenture-api --resource-group "$RG" --environment "$ENVIRONMENT" \
       --image "$IMAGE_REPO:$FIRST_SHA" \
       --cpu 0.25 --memory 0.5Gi --min-replicas 0 --max-replicas 1 \
       --ingress external --target-port 8080 --transport http \
       --scale-rule-name http --scale-rule-type http --scale-rule-http-concurrency 10 \
       --secrets @"$work/api-database-url" @"$work/oidc-client-secret" \
         @"$work/files-key-id" @"$work/files-secret" \
       --env-vars API_DATABASE_URL=secretref:api-database-url \
         APP_ORIGIN=https://whenture.studiosc.dev \
         OIDC_ISSUER=https://accounts.google.com \
         OIDC_AUDIENCE="$OIDC_CLIENT_ID" OIDC_CLIENT_ID="$OIDC_CLIENT_ID" \
         OIDC_CLIENT_SECRET=secretref:oidc-client-secret \
         OIDC_JWKS_URL=https://www.googleapis.com/oauth2/v3/certs \
         PLACES_PROVIDER=osm FLIGHTS_PROVIDER=none FILES_STORE=s3 \
         FILES_S3_ENDPOINT="$R2_ENDPOINT" FILES_S3_REGION=auto FILES_S3_BUCKET="$FILES_BUCKET" \
         FILES_S3_ACCESS_KEY_ID=secretref:files-key-id FILES_S3_SECRET_ACCESS_KEY=secretref:files-secret \
       --output none
     az containerapp ingress update --name whenture-api --resource-group "$RG" --allow-insecure false --output none
   )
   ```

   No `FEATURE_*` is set (an empty one stops the API). `FLIGHTS_PROVIDER` starts as `none`; [Turn on flight lookups](#turn-on-flight-lookups) switches it on once the app is online.

4. Add the liveness and readiness probes on `GET /healthz`. The command line has no flags for probes, so patch the container with the probes added (no secret value is in this request):

   ```sh
   (
     set -euo pipefail
     work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
     app_id=$(az containerapp show --name whenture-api --resource-group "$RG" --query id --output tsv)
     az containerapp show --name whenture-api --resource-group "$RG" --query properties.template.containers --output json |
       jq '{properties: {template: {containers: (.[0].probes = [
             {type: "Liveness", httpGet: {path: "/healthz", port: 8080}, periodSeconds: 30},
             {type: "Readiness", httpGet: {path: "/healthz", port: 8080}, periodSeconds: 10}
           ])}}}' > "$work/probes.json"
     az rest --method patch --uri "https://management.azure.com$app_id?api-version=2024-03-01" \
       --body @"$work/probes.json" --output none
   )
   ```

5. The migration job, with the owner URL as its only secret:

   ```sh
   (
     set -euo pipefail
     umask 077; work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
     printf 'owner-database-url=%s' "$OWNER_DATABASE_URL" > "$work/owner-database-url"
     az containerapp job create --name whenture-migrate --resource-group "$RG" --environment "$ENVIRONMENT" \
       --trigger-type Manual --replica-timeout 600 --replica-retry-limit 0 \
       --parallelism 1 --replica-completion-count 1 \
       --image "$IMAGE_REPO:$FIRST_SHA" --cpu 0.25 --memory 0.5Gi \
       --command node dist/migrate.js \
       --secrets @"$work/owner-database-url" \
       --env-vars OWNER_DATABASE_URL=secretref:owner-database-url --output none
   )
   ```

6. Check AC6 by reading everything back:

   ```sh
   az group show --name "$RG" --query location --output tsv
   az containerapp env show --name "$ENVIRONMENT" --resource-group "$RG" \
     --query '{location: location, profiles: properties.workloadProfiles}'
   az containerapp show --name whenture-api --resource-group "$RG" --query '{
     cpu: properties.template.containers[0].resources.cpu,
     memory: properties.template.containers[0].resources.memory,
     min: properties.template.scale.minReplicas, max: properties.template.scale.maxReplicas,
     external: properties.configuration.ingress.external, port: properties.configuration.ingress.targetPort,
     insecure: properties.configuration.ingress.allowInsecure,
     probes: properties.template.containers[0].probes[].{type: type, path: httpGet.path},
     image: properties.template.containers[0].image,
     rules: properties.template.scale.rules,
     settings: properties.template.containers[0].env[].{name: name, value: value, secret: secretRef},
     secrets: properties.configuration.secrets[].name}'
   az containerapp job show --name whenture-migrate --resource-group "$RG" --query '{
     image: properties.template.containers[0].image, command: properties.template.containers[0].command,
     settings: properties.template.containers[0].env, secrets: properties.configuration.secrets[].name}'
   az monitor log-analytics workspace show --resource-group "$RG" --workspace-name "$WORKSPACE" \
     --query workspaceCapping.dailyQuotaGb
   az role assignment list --all --assignee "$PRINCIPAL_ID" --query '[].{role: roleDefinitionName, scope: scope}'
   az identity federated-credential list --identity-name "$IDENTITY" --resource-group "$RG" --query '[].subject'
   ```

   Expect Southeast Asia, no workload profiles (Consumption only), 0.25 and 0.5Gi, 0 and 1, external on 8080, insecure false, both probes on `/healthz`, the image tag equal to `FIRST_SHA`, an HTTP rule with concurrency 10, every secret setting a `secretRef` with no value, `FLIGHTS_PROVIDER=none` and no `FEATURE_*`; the job on the same image with `node dist/migrate.js` and one secret; a cap of 0.1; one role assignment, Contributor on the resource group; and the subject `repo:StudioSC-dev/whenture-app:environment:production`. The image pull without credentials is part 3, step 2; the DNS-only record is part 8.

### 8. The address

1. Read the app's generated name and its verification id, then make the two Cloudflare records (a token that may edit DNS for the zone, in `CF_API_TOKEN`). The CNAME is DNS only: a proxied record blocks the certificate and its renewal.

   ```sh
   (
     set -euo pipefail
     fqdn=$(az containerapp show --name whenture-api --resource-group "$RG" --query properties.configuration.ingress.fqdn --output tsv)
     verify=$(az containerapp show --name whenture-api --resource-group "$RG" --query properties.customDomainVerificationId --output tsv)
     records="https://api.cloudflare.com/client/v4/zones/$CF_ZONE/dns_records"
     cf -X POST -H 'Content-Type: application/json' "$records" \
       --data "$(jq -n --arg c "$fqdn" '{type: "CNAME", name: "whenture", content: $c, proxied: false, ttl: 1}')" | jq -e .success >/dev/null
     cf -X POST -H 'Content-Type: application/json' "$records" \
       --data "$(jq -n --arg c "$verify" '{type: "TXT", name: "asuid.whenture", content: $c, ttl: 1}')" | jq -e .success >/dev/null
   )
   ```

2. Add the address to the app with a free managed certificate, and check the record is DNS only (AC6's last item):

   ```sh
   (
     set -euo pipefail
     az containerapp hostname add --name whenture-api --resource-group "$RG" --hostname whenture.studiosc.dev --output none
     az containerapp hostname bind --name whenture-api --resource-group "$RG" --hostname whenture.studiosc.dev \
       --environment "$ENVIRONMENT" --validation-method CNAME --output none
     test "$(cf "https://api.cloudflare.com/client/v4/zones/$CF_ZONE/dns_records?name=whenture.studiosc.dev&type=CNAME" |
       jq '.result[0].proxied')" = false || { echo "STOP: the record is proxied"; exit 1; }
     echo "the record is DNS only"
   )
   ```

### 9. The first full deploy

1. `main` must still point to the recorded commit; if it has moved, the block stops. The run must be on that commit, and it must succeed with the app serving that image:

   ```sh
   (
     set -euo pipefail
     test "$(branch_sha main)" = "$FIRST_SHA" || { echo "STOP: main has moved from FIRST_SHA"; exit 1; }
     run=$(dispatch deploy.yml 'deploy, full' "$FIRST_SHA" -f image_only=false)
     test "$(run_sha "$run")" = "$FIRST_SHA" || { echo "STOP: run $run is not on FIRST_SHA"; exit 1; }
     test "$(finish "$run")" = success || { echo "STOP: the deploy run $run did not succeed"; exit 1; }
     serves "$IMAGE_REPO:$FIRST_SHA"
     record FULL_RUN "$run"
   )
   status=$?; if [ "$status" = 0 ]; then . "$STATE"; fi
   ```

### 10. Switch the schedules on

1. Set the repository variable last, and record when it was set. AC10 checks the first scheduled runs after that time:

   ```sh
   (
     set -euo pipefail
     gh variable set WHENTURE_LIVE --repo "$REPO" --body true
     record SCHEDULES_ON "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
     echo "the schedules are on"
   )
   status=$?; if [ "$status" = 0 ]; then . "$STATE"; fi
   ```

## Checks after going online

### AC7: both travelers can use it

1. The certificate is valid for the name, and plain HTTP does not serve the app:

   ```sh
   curl -sv -o /dev/null https://whenture.studiosc.dev/ 2>&1 | grep -E 'subject:|expire date:|HTTP/'
   openssl s_client -connect whenture.studiosc.dev:443 -servername whenture.studiosc.dev </dev/null 2>/dev/null |
     openssl x509 -noout -subject -ext subjectAltName -enddate
   curl -s -o /dev/null -w '%{http_code} %{redirect_url}\n' --max-time 30 http://whenture.studiosc.dev/
   ```

   Expect the name in the certificate and an end date in the future, and for `http://` a redirect to `https://` or no connection, never a 200.

2. Each traveler signs in on their own phone, lands where they started, and sees the trip list (empty at first). Opening `https://whenture.studiosc.dev/v1/me` in that browser answers 200. The owner creates a trip and a booking.

3. The third Google account (part 6, step 3) signs in, reaches the callback and is sent back with `unknown_user`. The counts stay at 2 (part 6, step 2's last query). Remove that account from the Google test users.

4. Upload a PDF to the booking in the app, download it, and compare:

   ```sh
   sha256sum original.pdf downloaded.pdf
   as_files s3api list-objects-v2 --bucket "$FILES_BUCKET" --prefix booking-files/ --query 'Contents[].Key'
   ```

   Expect the same two hashes and the object's key under `booking-files/`.

5. After the first day, read the app's log lines of that day into a file only you can read, and count, on this machine, the lines with anything that must not be there. The subjects are never put in the query; only the counts are printed:

   ```sh
   (
     set -euo pipefail
     umask 077; work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
     az monitor log-analytics query --workspace "$WS_ID" --output json --analytics-query '
       ContainerAppConsoleLogs_CL | union ContainerAppSystemLogs_CL
       | where TimeGenerated > ago(1d) | project Log_s' | jq -r '.[].Log_s' > "$work/logs.txt"
     echo "lines read: $(wc -l < "$work/logs.txt")"
     for pattern in 'callback?' 'code=' '__Host-' '@'; do
       echo "$pattern: $(grep -c -F -e "$pattern" "$work/logs.txt" || true)"
     done
     echo "first subject: $(grep -c -F -f <(printf '%s\n' "$SUBJECT_ONE") "$work/logs.txt" || true)"
     echo "second subject: $(grep -c -F -f <(printf '%s\n' "$SUBJECT_TWO") "$work/logs.txt" || true)"
   )
   ```

   Expect a count of 0 on each line but the first.

### AC8: it sleeps, and it wakes fast enough

1. Before each of six trials (three of `GET /`, three of the signed-in trip list), wait more than 10 minutes with no requests, then check nothing is running:

   ```sh
   REV=$(az containerapp show --name whenture-api --resource-group "$RG" --query properties.latestRevisionName --output tsv)
   az containerapp replica list --name whenture-api --resource-group "$RG" --revision "$REV" --query 'length(@)'
   printf 'Authorization: Bearer %s\n' "$NEON_API_KEY" | curl -fsS -H @- \
     "https://console.neon.tech/api/v2/projects/<neon-project-id>/endpoints" | jq -r '.endpoints[].current_state'
   ```

   Expect `0` replicas and `idle`.

2. A trial of `GET /`, from sending the request to the full 200 answer:

   ```sh
   curl -s -o /dev/null -w '%{http_code} %{time_total}\n' --max-time 120 https://whenture.studiosc.dev/
   ```

3. A trial of the trip list: with a valid session on the phone, open the trip list and time until the trips show, the automatic retries included. A final load error is a failed trial: stop and report. A trial disturbed by other traffic is thrown away and repeated. If any cold load takes more than 30 s, stop and report before PR 2. The six times go into PR 2.

### AC9: deploys are repeatable and roll back

1. A second run on the same commit leaves the same image and settings. `main` and the run are both checked to be on `FIRST_SHA`, and the state is read before the start and after the run has ended:

   ```sh
   (
     set -euo pipefail
     work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
     state() { az containerapp show --name whenture-api --resource-group "$RG" --query '{
       image: properties.template.containers[0].image, env: properties.template.containers[0].env}' --output json; }
     test "$(branch_sha main)" = "$FIRST_SHA" || { echo "STOP: main has moved from FIRST_SHA"; exit 1; }
     state > "$work/before.json"
     run=$(dispatch deploy.yml 'deploy, full' "$FIRST_SHA" -f image_only=false)
     test "$(run_sha "$run")" = "$FIRST_SHA" || { echo "STOP: run $run is not on FIRST_SHA"; exit 1; }
     test "$(finish "$run")" = success || { echo "STOP: the deploy run $run did not succeed"; exit 1; }
     serves "$IMAGE_REPO:$FIRST_SHA"
     state > "$work/after.json"
     diff "$work/before.json" "$work/after.json" >/dev/null || { echo "STOP: the image or the settings changed"; exit 1; }
     echo "run $run left the same image and settings"
   )
   ```

2. A run from another branch stops before any push or Azure call. `<other-branch>` is a branch other than `main` that has this workflow, its run name included:

   ```sh
   (
     set -euo pipefail
     other_sha=$(branch_sha '<other-branch>')
     run=$(BRANCH='<other-branch>' dispatch deploy.yml 'deploy, full' "$other_sha" -f image_only=false)
     test "$(finish "$run")" = failure || { echo "STOP: the run from another branch did not fail"; exit 1; }
     ran=$(gh run view "$run" --repo "$REPO" --json jobs --jq '[.jobs[].steps[]? | select(.conclusion == "success")
       | select(.name == "Sign in to the GitHub Container Registry" or .name == "Build and push the API image"
         or .name == "Sign in to Azure with the OpenID Connect token")] | length')
     test "$ran" = 0 || { echo "STOP: run $run reached the push or Azure"; exit 1; }
     echo "run $run was stopped before any push or Azure call"
   )
   ```

3. A deploy whose migration fails leaves the running revision alone. `main` must still be on `FIRST_SHA`, checked before the owner URL is broken and again right before the start, and the run must be on it too, so the drill never deploys anything else. The block breaks the job's owner URL, runs a deploy on `main`, waits for it to fail at the migration with the app update skipped, and compares the revision serving all traffic before and after. When it ends, whatever happens, it puts the owner URL back; it keeps the block's result, fails if the URL could not be put back, and prints the drill's result only once the URL is back:

   ```sh
   (
     set -euo pipefail
     result=""
     restore_owner() {
       printf 'owner-database-url=%s' "$OWNER_DATABASE_URL" |
         az containerapp job secret set --name whenture-migrate --resource-group "$RG" --secrets @- --output none
     }
     on_exit() {
       local status=$?
       if restore_owner; then
         echo "owner URL put back"
         if [ "$status" = 0 ]; then echo "$result"; fi
       else
         echo "STOP: put the owner URL back by hand (Rotate a secret, step 2)"
         status=1
       fi
       exit "$status"
     }
     test -n "${OWNER_DATABASE_URL:-}" || { echo "STOP: read OWNER_DATABASE_URL first"; exit 1; }
     test -n "${FIRST_SHA:-}" || { echo "STOP: FIRST_SHA is not recorded"; exit 1; }
     test "$(branch_sha main)" = "$FIRST_SHA" || { echo "STOP: main has moved from FIRST_SHA"; exit 1; }
     before=$(serving | cut -f1,2)
     test -n "$before" || { echo "STOP: no revision serves all traffic"; exit 1; }
     trap on_exit EXIT
     printf 'owner-database-url=%s' 'postgresql://nobody:wrong@localhost/none' |
       az containerapp job secret set --name whenture-migrate --resource-group "$RG" --secrets @- --output none
     test "$(branch_sha main)" = "$FIRST_SHA" || { echo "STOP: main has moved from FIRST_SHA"; exit 1; }
     run=$(dispatch deploy.yml 'deploy, full' "$FIRST_SHA" -f image_only=false)
     if [ "$(run_sha "$run")" != "$FIRST_SHA" ]; then
       gh run cancel "$run" --repo "$REPO" >/dev/null || true
       finish "$run" >/dev/null
       echo "STOP: run $run is not on FIRST_SHA; it was cancelled"; exit 1
     fi
     test "$(finish "$run")" = failure || { echo "STOP: run $run did not fail"; exit 1; }
     steps=$(gh run view "$run" --repo "$REPO" --json jobs --jq '.jobs[].steps[] | "\(.name)=\(.conclusion)"')
     grep -qxF 'Run the migration on the new image and wait for it=failure' <<<"$steps" ||
       { echo "STOP: the run did not fail at the migration"; exit 1; }
     grep -qxF 'Point the app at the new image=skipped' <<<"$steps" ||
       { echo "STOP: the app update was not skipped"; exit 1; }
     test "$(az containerapp job execution list --name whenture-migrate --resource-group "$RG" \
       --query 'sort_by(@, &properties.startTime)[-1].properties.status' --output tsv)" = Failed ||
       { echo "STOP: the newest migration execution did not fail"; exit 1; }
     test "$(serving | cut -f1,2)" = "$before" || { echo "STOP: the serving revision or its image changed"; exit 1; }
     result="run $run failed at the migration; the same revision and image serve all traffic"
   )
   ```

4. After PR 2 merges and its deploy runs (below), check the rollback both ways with the two recorded tags, using [Roll back](#roll-back).

### AC10: uptime and backups run

1. A manual uptime run against the real address passes, and one against `https://example.invalid` fails; the owner then confirms the failure email for that run arrived:

   ```sh
   (
     set -euo pipefail
     run=$(dispatch uptime.yml uptime "$(branch_sha main)")
     test "$(finish "$run")" = success || { echo "STOP: the uptime run $run did not pass"; exit 1; }
     run=$(dispatch uptime.yml uptime "$(branch_sha main)" -f base_url=https://example.invalid)
     test "$(finish "$run")" = failure || { echo "STOP: the uptime run $run against example.invalid did not fail"; exit 1; }
     echo "uptime passes, and fails against example.invalid in run $run: check that run's failure email"
   )
   ```

2. The last commit on `main` that changed `uptime.yml`'s schedule belongs to the owner's GitHub account, which is where GitHub sends failed scheduled runs. Only whether it matches is printed:

   ```sh
   (
     set -euo pipefail
     owner='<owner-github-login>'
     git fetch -q origin main
     sha=$(git log -1 --format=%H -G 'cron:' origin/main -- .github/workflows/uptime.yml)
     test -n "$sha" || { echo "STOP: no commit changed the schedule"; exit 1; }
     login=$(gh api "repos/$REPO/commits/$sha" --jq '.author.login // ""')
     if [ "$login" = "$owner" ]; then echo "the schedule was last changed by the owner's account"
     else echo "STOP: the schedule was last changed by another account"; exit 1; fi
   )
   ```

3. The first scheduled uptime run after the schedules went on (part 10) passes. Run this after the next scheduled time; the block waits for that run to end:

   ```sh
   (
     set -euo pipefail
     test -n "${SCHEDULES_ON:-}" || { echo "STOP: SCHEDULES_ON is not recorded (part 10)"; exit 1; }
     run=$(first_scheduled uptime.yml)
     test -n "$run" || { echo "STOP: no scheduled uptime run yet; run this again after the next one"; exit 1; }
     test "$(finish "$run")" = success || { echo "STOP: the first scheduled uptime run, $run, did not pass"; exit 1; }
     echo "the first scheduled uptime run, $run, passed"
   )
   ```

4. A manual backup run uploads a dump and its manifest, and `age-check` passes. The block waits for the run, then records the one dump that run made:

   ```sh
   (
     set -euo pipefail
     work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
     run=$(dispatch backup.yml backup "$(branch_sha main)")
     test "$(finish "$run")" = success || { echo "STOP: the backup run $run did not succeed"; exit 1; }
     since=$(date -u -d "$(gh run view "$run" --repo "$REPO" --json createdAt --jq .createdAt)" +%Y%m%dT%H%M%SZ)
     keys=$(cd "$work" && as_backup s3api list-objects-v2 --bucket "$BACKUP_BUCKET" --prefix backups/whenture- \
       --query 'Contents[].Key' --output json)
     key=$(jq -r --arg since "backups/whenture-$since" \
       '[.[] | select(test("^backups/whenture-[0-9]{8}T[0-9]{6}Z\\.dump$")) | select(. >= $since)]
        | if length == 1 then .[0] else empty end' <<<"$keys")
     test -n "$key" || { echo "STOP: not exactly one new dump"; exit 1; }
     jq -e --arg m "${key%.dump}.manifest.json" 'index($m) != null' <<<"$keys" >/dev/null ||
       { echo "STOP: the new dump has no manifest"; exit 1; }
     record BACKUP_KEY "$key"
     echo "run $run made $key and its manifest"
   )
   status=$?; if [ "$status" = 0 ]; then . "$STATE"; fi
   ```

5. Restore that dump into a throwaway local Postgres 18 from the release checkout of part 5, and its checks pass, with no `app.flight_lookup` rows in the restored database. The block stops if the recorded key is missing or not a dump key, if Postgres is not ready within 60 s, if the restore fails or if that table holds rows; then it leaves the container for a look:

   ```sh
   (
     set -euo pipefail
     [[ "${BACKUP_KEY:-}" =~ ^backups/whenture-.*\.dump$ ]] || { echo "STOP: no recorded dump key (step 4)"; exit 1; }
     POSTGRES_PASSWORD=$(openssl rand -hex 16); export POSTGRES_PASSWORD
     docker run -d --name whenture-restore-check -p 127.0.0.1:55432:5432 \
       -e POSTGRES_PASSWORD -e POSTGRES_DB=restore postgres:18 >/dev/null
     ready=no
     for _ in $(seq 1 60); do
       if docker exec whenture-restore-check pg_isready -q -h 127.0.0.1 -U postgres -d restore; then ready=yes; break; fi
       sleep 1
     done
     test "$ready" = yes || { echo "STOP: Postgres was not ready in 60 s; whenture-restore-check is left for a look"; exit 1; }
     cd ../whenture-release
     export RESTORE_OWNER_DATABASE_URL="postgresql://postgres:$POSTGRES_PASSWORD@127.0.0.1:55432/restore"
     export RESTORE_BACKUP_KEY="$BACKUP_KEY"
     export BACKUP_S3_ENDPOINT="$R2_ENDPOINT" BACKUP_S3_REGION=auto BACKUP_S3_BUCKET="$BACKUP_BUCKET" \
       BACKUP_S3_ACCESS_KEY_ID="$BACKUP_KEY_ID" BACKUP_S3_SECRET_ACCESS_KEY="$BACKUP_SECRET" \
       PG_RESTORE_BIN="$PWD/packages/backup/pg18/pg_restore"
     out=$(mktemp)
     if ! pnpm --filter @whenture/backup restore 2>&1 | tee "$out"; then
       rm -f "$out"; echo "STOP: the restore failed; whenture-restore-check is left for a look"; exit 1
     fi
     grep -q 'READY FOR CUTOVER' "$out" || { rm -f "$out"; echo "STOP: no READY FOR CUTOVER"; exit 1; }
     rm -f "$out"
     rows=$(docker exec whenture-restore-check psql -U postgres -d restore -v ON_ERROR_STOP=1 -At -c 'SELECT count(*) FROM app.flight_lookup')
     test "$rows" = 0 || { echo "STOP: app.flight_lookup restored from $BACKUP_KEY does not hold 0 rows; whenture-restore-check is left for a look"; exit 1; }
     docker rm -f whenture-restore-check >/dev/null
     echo "$BACKUP_KEY restored: READY FOR CUTOVER"
   )
   ```

   After a `STOP`, look, then remove the container with `docker rm -f whenture-restore-check`.

6. The first scheduled backup run after the schedules went on passes. Run this the next day; the block waits for that run to end:

   ```sh
   (
     set -euo pipefail
     test -n "${SCHEDULES_ON:-}" || { echo "STOP: SCHEDULES_ON is not recorded (part 10)"; exit 1; }
     run=$(first_scheduled backup.yml)
     test -n "$run" || { echo "STOP: no scheduled backup run yet; run this again after the next one"; exit 1; }
     test "$(finish "$run")" = success || { echo "STOP: the first scheduled backup run, $run, did not pass"; exit 1; }
     echo "the first scheduled backup run, $run, passed"
   )
   ```

### AC12: the secrets are where they belong, and no run log shows an id

1. The repository has no secrets of its own, `production` has only the three Azure ids, and `backup` only `BACKUP_*` names:

   ```sh
   gh secret list --repo "$REPO"
   gh secret list --env production --repo "$REPO"
   gh secret list --env backup --repo "$REPO"
   ```

2. Search the complete log of the first full deploy (part 9, `FULL_RUN`, started with `image_only=false`) for each id, and report only the counts, which must all be 0. The log goes to a file only you can read, outside every checkout, and is deleted at the end:

   ```sh
   (
     set -euo pipefail
     test "$(gh run view "$FULL_RUN" --repo "$REPO" --json conclusion --jq .conclusion)" = success ||
       { echo "STOP: FULL_RUN did not succeed"; exit 1; }
     umask 077; work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
     gh run view "$FULL_RUN" --repo "$REPO" --log > "$work/run.log"
     echo "tenant id: $(grep -c -F -f <(printf '%s\n' "$TENANT_ID") "$work/run.log" || true)"
     echo "subscription id: $(grep -c -F -f <(printf '%s\n' "$SUBSCRIPTION") "$work/run.log" || true)"
     echo "client id: $(grep -c -F -f <(printf '%s\n' "$CLIENT_ID") "$work/run.log" || true)"
   )
   ```

## Deploy a release

Every release is a manual run on `main`. Nothing deploys on merge.

1. Check `main` is the commit you mean to deploy, and that CI passed on it. Its SHA is the release's SHA below.
2. Start the run on that commit, wait for it, and check the app serves its image. Nothing starts if `main` has moved from it, and the run fails without touching the app if the migration fails:

   ```sh
   (
     set -euo pipefail
     sha='<release-sha>'
     [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || { echo "STOP: fill in the release's commit SHA"; exit 1; }
     run=$(dispatch deploy.yml 'deploy, full' "$sha" -f image_only=false)
     test "$(finish "$run")" = success || { echo "STOP: the deploy run $run did not succeed"; exit 1; }
     serves "$IMAGE_REPO:$sha"
     record DEPLOYED_SHA "$sha"
     echo "run $run deployed $sha"
   )
   status=$?; if [ "$status" = 0 ]; then . "$STATE"; fi
   ```

The first deploy after PR 2 runs on `main` with `<release-sha>` set to PR 2's merge commit. Record it as the second tag of the rollback check: `record SECOND_SHA "$DEPLOYED_SHA" && . "$STATE"`.

## Roll back

Point the app at the previous image tag. The tags are commit SHAs; `gh run list --workflow deploy.yml` shows the earlier runs and their commits.

1. Make the previous tag active, and wait until it serves all traffic, healthy, with the right answer. The block stops before any change if the tag is not filled in or its image is not in the registry:

   ```sh
   (
     set -euo pipefail
     sha='<previous-sha>'
     [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || { echo "STOP: fill in the previous commit SHA"; exit 1; }
     docker manifest inspect "$IMAGE_REPO:$sha" >/dev/null || { echo "STOP: no image for $sha"; exit 1; }
     az containerapp update --name whenture-api --resource-group "$RG" --image "$IMAGE_REPO:$sha" --output none
     serves "$IMAGE_REPO:$sha"
   )
   ```

2. A rollback does not undo a migration. Migrations only add, so an older image runs on a newer schema; if one ever does not, restore from a backup instead (`backup-restore.md`).

3. The rollback check of AC9, after PR 2's deploy: make `FIRST_SHA` active and check it, then make `SECOND_SHA` active again and check it. Before any change, both must be recorded, different, and have their images in the registry:

   ```sh
   (
     set -euo pipefail
     for sha in "${FIRST_SHA:-}" "${SECOND_SHA:-}"; do
       [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || { echo "STOP: FIRST_SHA or SECOND_SHA is not recorded"; exit 1; }
       docker manifest inspect "$IMAGE_REPO:$sha" >/dev/null || { echo "STOP: no image for $sha"; exit 1; }
     done
     test "$FIRST_SHA" != "$SECOND_SHA" || { echo "STOP: FIRST_SHA and SECOND_SHA are the same commit"; exit 1; }
     for sha in "$FIRST_SHA" "$SECOND_SHA"; do
       az containerapp update --name whenture-api --resource-group "$RG" --image "$IMAGE_REPO:$sha" --output none
       serves "$IMAGE_REPO:$sha"
     done
     echo "rolled back to FIRST_SHA and forward to SECOND_SHA"
   )
   ```

## Turn on flight lookups

Do this once, with the app online and serving a release in which the backup leaves out the rows of `app.flight_lookup` (STU-958). The source is AeroDataBox on RapidAPI, free Basic plan (400 units a month). The app's own caps stay at their defaults, 10 calls a day soft and 35 a week hard ([cloud-build.md](cloud-build.md#flight-lookups)).

1. Run a backup by hand and check it passes (AC10, step 4; the run ends with the age check). If it fails, stop here and leave the provider off.

2. Read the source's key from the password manager (`AERODATABOX_RAPIDAPI_KEY`):

   ```sh
   read -rs AERODATABOX_RAPIDAPI_KEY; export AERODATABOX_RAPIDAPI_KEY
   ```

3. Store the key as a Container Apps secret from a file only you can read, point the app at it, and check the new revision serves all traffic, healthy, with `/healthz` 200. The settings are read back without ever selecting the key's value:

   ```sh
   (
     set -euo pipefail
     umask 077; work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
     test -n "${AERODATABOX_RAPIDAPI_KEY:-}" || { echo "STOP: read the key first"; exit 1; }
     before=$(serving | cut -f1)
     test -n "$before" || { echo "STOP: no revision serves all traffic"; exit 1; }
     image=$(az containerapp show --name whenture-api --resource-group "$RG" --query 'properties.template.containers[0].image' --output tsv)
     printf 'aerodatabox-key=%s' "$AERODATABOX_RAPIDAPI_KEY" > "$work/aerodatabox-key"
     az containerapp secret set --name whenture-api --resource-group "$RG" --secrets @"$work/aerodatabox-key" --output none
     az containerapp update --name whenture-api --resource-group "$RG" \
       --set-env-vars FLIGHTS_PROVIDER=aerodatabox AERODATABOX_RAPIDAPI_KEY=secretref:aerodatabox-key --output none
     new=$(az containerapp show --name whenture-api --resource-group "$RG" --query properties.latestRevisionName --output tsv)
     test -n "$new" && test "$new" != "$before" || { echo "STOP: no new revision"; exit 1; }
     for _ in $(seq 1 30); do
       curl -sS -o /dev/null --max-time 90 https://whenture.studiosc.dev/healthz 2>/dev/null || true
       if [ "$(serving | cut -f1)" = "$new" ]; then break; fi
       sleep 10
     done
     test "$(serving | cut -f1)" = "$new" || { echo "STOP: the new revision does not serve all traffic"; exit 1; }
     serves "$image"
     provider=$(az containerapp show --name whenture-api --resource-group "$RG" \
       --query "properties.template.containers[0].env[?name=='FLIGHTS_PROVIDER'].value | [0]" --output tsv)
     ref=$(az containerapp show --name whenture-api --resource-group "$RG" \
       --query "properties.template.containers[0].env[?name=='AERODATABOX_RAPIDAPI_KEY'].secretRef | [0]" --output tsv)
     test "$provider" = aerodatabox && test "$ref" = aerodatabox-key || { echo "STOP: the settings are not as expected"; exit 1; }
     echo "FLIGHTS_PROVIDER=$provider, AERODATABOX_RAPIDAPI_KEY is from the secret $ref"
     echo "flight lookups are on in $new"
   )
   unset AERODATABOX_RAPIDAPI_KEY
   ```

4. Check one real lookup. Read the owner URL (`read -rs OWNER_DATABASE_URL; export OWNER_DATABASE_URL`), and record the database's time immediately before the lookup:

   ```sh
   (
     set -euo pipefail
     start=$(as_db OWNER_DATABASE_URL psql -v ON_ERROR_STOP=1 -At -c 'SELECT clock_timestamp()')
     test -n "$start" || { echo "STOP: no time read"; exit 1; }
     record CHECK_START "$start"
     echo "check_start: $start"
   )
   status=$?; if [ "$status" = 0 ]; then . "$STATE"; fi
   ```

   The owner then uses "Look up flight" in the booking form for one real flight, and the result fills the form. With no other lookups running, count the calls recorded since then. Expect 1 or 2 (the app may retry once):

   ```sh
   (
     set -euo pipefail
     export CHECK_START
     calls=$(as_db OWNER_DATABASE_URL psql -v ON_ERROR_STOP=1 -At <<'SQL'
   \getenv check_start CHECK_START
   SELECT count(*) FROM app.flight_source_call WHERE called_at >= :'check_start';
   SQL
     )
     echo "calls since check_start: $calls"
     case "$calls" in 1 | 2) ;; *) echo "STOP: expected 1 or 2 calls"; exit 1 ;; esac
   )
   ```

   The API's log lines, which take a few minutes to arrive, show 202 for `POST /v1/flight-lookups` and 200 for the last `GET` of `/v1/flight-lookups/{lookupId}`:

   ```sh
   az monitor log-analytics query --workspace "$WS_ID" --output json --analytics-query '
     ContainerAppConsoleLogs_CL | where TimeGenerated > ago(1h) and Log_s has "flight-lookups"
     | project TimeGenerated, Log_s | order by TimeGenerated asc' | jq -r '.[].Log_s'
   ```

5. Check a backup of a database with lookups in it leaves their rows out. Count them on the live database immediately before the backup, expecting at least 1:

   ```sh
   as_db OWNER_DATABASE_URL psql -At -c 'SELECT count(*) FROM app.flight_lookup'
   ```

   Then run a backup by hand (AC10, step 4), which records its dump key as `BACKUP_KEY`, and name that dump as the one to restore:

   ```sh
   export RESTORE_BACKUP_KEY="$BACKUP_KEY"   # the dump key the manual backup run recorded
   echo "restoring $RESTORE_BACKUP_KEY"
   ```

   With `../whenture-release` on the commit that backup ran from, or a newer one, run the local restore of AC10, step 5. It restores that dump into a throwaway Postgres 18, must print `READY FOR CUTOVER`, and runs `SELECT count(*) FROM app.flight_lookup` on the target, which must return 0, before it removes the container. If it holds rows, the block stops; note the dump's key in the report.

If step 3, 4 or 5 fails, turn the provider off again, then report the failed check and the result of this block:

```sh
(
  set -euo pipefail
  before=$(serving | cut -f1)
  test -n "$before" || { echo "STOP: no revision serves all traffic"; exit 1; }
  image=$(az containerapp show --name whenture-api --resource-group "$RG" --query 'properties.template.containers[0].image' --output tsv)
  # The suffix makes a new revision even if the setting was already none.
  az containerapp update --name whenture-api --resource-group "$RG" --set-env-vars FLIGHTS_PROVIDER=none \
    --revision-suffix "off-$(date +%s)" --output none
  new=$(az containerapp show --name whenture-api --resource-group "$RG" --query properties.latestRevisionName --output tsv)
  test -n "$new" && test "$new" != "$before" || { echo "STOP: no new revision"; exit 1; }
  for _ in $(seq 1 30); do
    curl -sS -o /dev/null --max-time 90 https://whenture.studiosc.dev/healthz 2>/dev/null || true
    if [ "$(serving | cut -f1)" = "$new" ]; then break; fi
    sleep 10
  done
  test "$(serving | cut -f1)" = "$new" || { echo "STOP: the new revision does not serve all traffic"; exit 1; }
  serves "$image"
  provider=$(az containerapp revision show --name whenture-api --resource-group "$RG" --revision "$(serving | cut -f1)" \
    --query "properties.template.containers[0].env[?name=='FLIGHTS_PROVIDER'].value | [0]" --output tsv)
  test "$provider" = none || { echo "STOP: the serving revision does not have FLIGHTS_PROVIDER=none"; exit 1; }
  echo "flight lookups are off (serving was $before, is now $new)"
)
```

## Rotate a secret

Save each new value in the password manager first, then copy it. A new value is read with `read -rs` and exported, never typed into a command.

1. **The API's database password.** `ALTER ROLE api_cloud PASSWORD :'new'` as the owner (with `as_db` and `\getenv`, as in part 5), build the new URL into `API_DATABASE_URL`, then:

   ```sh
   (
     set -euo pipefail
     printf 'api-database-url=%s' "$API_DATABASE_URL" |
       az containerapp secret set --name whenture-api --resource-group "$RG" --secrets @- --output none
     rev=$(serving | cut -f1)
     test -n "$rev" || { echo "STOP: no revision serves all traffic"; exit 1; }
     az containerapp revision restart --name whenture-api --resource-group "$RG" --revision "$rev"
     image=$(az containerapp show --name whenture-api --resource-group "$RG" --query 'properties.template.containers[0].image' --output tsv)
     serves "$image"
   )
   ```

2. **The owner password.** Reset it in the Neon console, read the new URL into `OWNER_DATABASE_URL`, then update the migration job's secret:

   ```sh
   printf 'owner-database-url=%s' "$OWNER_DATABASE_URL" |
     az containerapp job secret set --name whenture-migrate --resource-group "$RG" --secrets @- --output none
   ```

3. **The backup login's password.** `ALTER ROLE backup_cloud PASSWORD :'new'` as the owner, build the new URL into `BACKUP_DATABASE_URL`, then:

   ```sh
   printf '%s' "$BACKUP_DATABASE_URL" | gh secret set BACKUP_DATABASE_URL --env backup --repo "$REPO"
   ```

4. **The Google client secret.** Add a new secret to the Google client, read it into `OIDC_CLIENT_SECRET`, set it as in step 1 with `printf 'oidc-client-secret=%s' "$OIDC_CLIENT_SECRET" | az containerapp secret set ... --secrets @-`, restart the revision as in step 1, check a sign-in, then delete the old secret in Google.

5. **The files bucket's keys.** Make a new R2 token for that bucket only and read its keys into `FILES_KEY_ID` and `FILES_SECRET`. Set `files-key-id` and `files-secret` the same way, one `printf ... | az containerapp secret set ... --secrets @-` each, restart the revision, check a file download, then delete the old token.

6. **The backup bucket's keys.** Make a new R2 token for that bucket only, set `BACKUP_S3_ACCESS_KEY_ID` and `BACKUP_S3_SECRET_ACCESS_KEY` with `gh secret set --env backup` as in part 4, run the backup by hand (AC10, step 4), then delete the old token.

7. **Azure sign-in for deploys** has no secret to rotate: it is the federated credential of part 2. **`GITHUB_TOKEN`** is made for each run by GitHub.

## Turn the app off and on

1. Off: no replica can start, and the uptime check stops failing for it. If Azure refuses a maximum of 0, the block deactivates the revision that serves all traffic instead, and records its name for turning on:

   ```sh
   (
     set -euo pipefail
     if az containerapp update --name whenture-api --resource-group "$RG" --min-replicas 0 --max-replicas 0 --output none; then
       record OFF_REVISION ""
     else
       rev=$(serving | cut -f1)
       test -n "$rev" || { echo "STOP: no revision serves all traffic"; exit 1; }
       az containerapp revision deactivate --name whenture-api --resource-group "$RG" --revision "$rev"
       record OFF_REVISION "$rev"
       echo "deactivated $rev"
     fi
     gh workflow disable uptime.yml --repo "$REPO"
   )
   status=$?; if [ "$status" = 0 ]; then . "$STATE"; fi
   ```

2. On again: the revision that was deactivated is activated first, if there is one; then the app must serve its image, healthy, before the uptime check comes back:

   ```sh
   (
     set -euo pipefail
     if [ -n "${OFF_REVISION:-}" ]; then
       az containerapp revision activate --name whenture-api --resource-group "$RG" --revision "$OFF_REVISION"
     else
       az containerapp update --name whenture-api --resource-group "$RG" --min-replicas 0 --max-replicas 1 --output none
     fi
     image=$(az containerapp show --name whenture-api --resource-group "$RG" --query 'properties.template.containers[0].image' --output tsv)
     serves "$image"
     record OFF_REVISION ""
     gh workflow enable uptime.yml --repo "$REPO"
   )
   status=$?; if [ "$status" = 0 ]; then . "$STATE"; fi
   ```

The database, the buckets and the nightly backup are not affected either way. GitHub turns off the schedules of a public repository after 60 days without activity; `gh workflow enable` turns them on again.
