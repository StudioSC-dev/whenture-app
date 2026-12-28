# 0009: Hosting on Azure Container Apps, Neon and R2, for free

Date: 2026-12-28 (decided 2026-12-19). Status: accepted.

## Problem

Both travelers need the app on their phones at `https://whenture.studiosc.dev`, signed in with Google, before the February trip. Hosting must cost nothing: every part has to stay inside a free allowance, and a mistake must show up before it costs money. The image, the database and the storage are already provider-neutral (`docs/deploy/cloud-build.md`, `docs/deploy/backup-restore.md`), so this record picks the providers and says how they are wired.

## Decision

| Part | Choice |
|---|---|
| App (API and web app, one image) | Azure Container Apps, Consumption plan, Southeast Asia. One app, `whenture-api`: 0.25 vCPU and 0.5 GiB, at least 0 and at most 1 replica, so it scales to zero when nobody uses it. External ingress on port 8080, HTTPS only, probes on `GET /healthz`. |
| Migrations | The Container Apps job `whenture-migrate`, started by hand from the deploy, on the image being deployed (`node dist/migrate.js`). The owner login is its only secret. |
| Database | Neon Free, Postgres 18, AWS Singapore (`ap-southeast-1`). Direct endpoint, `sslmode=verify-full`. |
| Booking files and backups | Cloudflare R2: two private buckets, each with its own token that can reach that bucket only. |
| Image registry | GitHub Container Registry, a public package like the repo. The image holds no secrets. |
| Deploy, uptime check, backups | GitHub Actions: `deploy.yml` (by hand, on `main` only), `uptime.yml` (four times a day), `backup.yml` (nightly). |
| Sign-in | Google, through our own server ([0004](0004-server-side-sign-in.md)). |
| Address | `whenture.studiosc.dev`: a DNS-only CNAME at Cloudflare to the app's generated name, with a free Azure managed certificate. |
| Logs | A Log Analytics workspace with a daily cap of 0.1 GB. |
| Guard | The Azure budget `whenture-guard`: 1 unit, with alerts at 50% and 100%. A budget only emails; it stops nothing. |

**Deploys are by hand.** `deploy.yml` runs only from `main`, in the GitHub environment `production`, which only `main` may use. It builds the image, pushes it tagged with the commit SHA (never `latest`), runs the migration job on that image, and only when the migration succeeded points the app at the same image. It signs in to Azure with GitHub's OpenID Connect token and a federated credential on a managed identity that is Contributor on one resource group only, so no Azure credential is stored anywhere. Nothing deploys on merge.

**Secrets stay where they are used.** The app's secrets are Container Apps secrets. The owner login is a secret of the migration job only. The backup login and the backup bucket's keys are secrets of the GitHub environment `backup` only. The repository has no secrets of its own. `production` has the tenant, subscription and client ids as secrets: they are not credentials, but GitHub masks secrets in the run logs, which are public. Its one variable is the resource group's name. Every value is kept in the password manager first.

**Nothing runs until it is switched on.** The scheduled uptime check and backup do nothing until the repository variable `WHENTURE_LIVE` is `true`, which is set last, after the first full deploy.

**Loads try again by themselves, saves never do.** A host that sleeps can fail the first load after a wake, so the web app tries a failed load (no answer, its own time limit, or a 5xx) twice more, after about 1 s and then 3 s. Saves are never sent again by themselves (`apps/web/src/query-client.ts`).

## The free limits each part must stay inside

| Part | Free allowance | What uses it |
|---|---|---|
| Azure Container Apps (Consumption) | Per subscription per month: 180,000 vCPU-seconds, 360,000 GiB-seconds and 2 million requests | Awake time: at 0.25 vCPU and 0.5 GiB, the vCPU and memory grants each last 720,000 s, about 200 hours a month. Each wake keeps a replica for its cool-down of about 300 s |
| Neon Free | 100 compute hours (CU-hours) a month and 1 GB of storage per project; compute suspends after 5 idle minutes | Every process start runs one round of runner maintenance, so each wake of the app wakes the database once. The nightly backup wakes it once more |
| Cloudflare R2 | 10 GB-month of storage, 1 million Class A and 10 million Class B operations a month, no charge for egress | Booking files (at most 10 MB each) and 30 days of nightly dumps |
| Azure Monitor Log Analytics | 5 GB of ingestion a month per billing account | The app's own log lines. The daily cap of 0.1 GB keeps a month under about 3.1 GB |
| GitHub Container Registry | Free for public packages | One image per deploy |
| GitHub Actions | Free on standard GitHub-hosted runners for a public repository | CI, deploys, the uptime check and backups |

The figures are as each provider published them when the hosts were compared. PR 2 of the deploy ticket (STU-1035) checks each one again on the provider's page, and adds the measured wake times and a week's measured use of each allowance.

## Nothing that costs money without a new decision

Nothing that costs money is turned on without a new decision recorded here. That includes: a minimum of more than 0 replicas, more than 1 replica, a dedicated workload profile, a paid Neon plan or Neon logical replication (it cannot be turned off again for a project), a paid container registry, Key Vault, a higher Log Analytics cap, Azure's own Postgres or storage, and paid flight lookups.

## The uptime check runs every 6 hours, no more often

`uptime.yml` sends `GET /healthz` and `GET /v1/me` four times a day, six hours apart, at a fixed minute off the hour. Each check wakes the app, which then stays up for its cool-down, about 300 s: four checks a day keep it awake for roughly 20 minutes a day, about 10 hours a month, and wake the database four times. A check every few minutes would keep the app awake around the clock, about 730 hours a month, more than three times the 200 hours the free grant covers. GitHub emails a failed scheduled run to the account that last changed the schedule, so that commit must be the owner's. There is no other alerting.

## Rejected

From the comparison of 19 December 2026, made on each provider's own pages:

- **Google Cloud Run** (recommended in the first study): an own address on Cloud Run itself was a preview feature marked not ready for production, and putting Firebase Hosting in front passes only a cookie named `__session`, while ours are `__Host-session` and `__Host-sign-in`. The processor also runs only during requests, so work after an answer can be late. Azure was chosen over it.
- **Cloudflare Workers**: a vendor-only runtime, which our first prime directive rules out, and the free plan allows 10 ms of processor time a request. A local trial of the whole API measured 9 to 11 ms for ordinary requests and 100 to 190 ms for a 10 MB upload.
- **Render** free web services: about a minute to wake, and the free hours are shared by every free service in a workspace.
- **Vercel** Hobby: containers were in beta, a request body is limited to 4.5 MB (our files go up to 10 MB), and its terms allow training on content unless one opts out.
- **AWS**: Lambda takes at most 6 MB a request (binary bodies are base64), and an own address through CloudFront needs extra signing work for uploads; App Runner is closed to new customers; Fargate needs a load balancer (about $35 a month); Lightsail containers are about $7 a month and RDS Postgres about $21.
- **Azure Database for PostgreSQL**: free for 12 months only (750 hours a month of B1MS), then about $19 a month plus storage.
- **Azure Blob Storage**: it does not speak the S3 API, so it would need a new adapter; R2 works with the one we have.
- **A paid container registry** (Azure Container Registry has no free tier): the public GitHub package is free and the image holds no secrets.
- Also compared and not free enough for us: Fly.io (free only inside a monthly credit, with a card), Railway Free (no region choice or own address), Northflank free (its docs say it is not for production), Oracle Always Free (idle servers can be taken back, and capacity may not be there), DigitalOcean App Platform ($5 a month).

## Costs

- The app sleeps. The first request after a quiet spell waits for a replica and the database to start. The installed app's screens come from its cache, but trip data waits.
- One replica and no spare. A deploy that fails its migration leaves the running revision as it was; a bad image is rolled back by pointing the app at the previous tag (`docs/deploy/azure.md`).
- Two consoles with a payment method on file (Azure pay-as-you-go and Cloudflare for R2), although nothing is charged inside the allowances.
- Booking files are not in the nightly backup (`docs/deploy/backup-restore.md`).
- The run logs of a public repository are public, so deploy logs mask the app's generated address and never print a secret. The Azure ids are secrets of `production` for that reason, so GitHub masks them wherever a run would print them.
