# Whenture docs

Start with `../README.md`: what the project is, its conventions, setup and the commands.

| Doc | What it holds |
| --- | --- |
| `whenture-code-stack.md` | Languages, frameworks, libraries, repo layout, ports and adapters, performance rules |
| `whenture-data-model.md` | Database design, sync rules, performance targets |
| `whenture-tech-design.md` | Platform: iOS, web, sign-in, offline, email, analytics, scraping |
| `travel-app-concept.md` | The product, screen by screen |

| Folder | Holds |
| --- | --- |
| `adr/` | Decision records: what was chosen, what was rejected and why |
| `reference/` | `whenture-schema.ts` (the Drizzle schema, a copy of `packages/db/src/schema.ts`), `whenture-price-partitions.sql`, and `perf-seed.sql` with `perf-queries.sql` (a year of price data plus the main queries, for the CI budgets) |
| `deploy/` | The cloud image and its settings (`cloud-build.md`), backups and restore (`backup-restore.md`), going online on Azure (`azure.md`) |
| `design/` | The screen designs (see its README) |

If two docs disagree, `whenture-code-stack.md` wins on in-code questions, and later ADRs win over earlier docs. Fix the stale doc in the same commit.
