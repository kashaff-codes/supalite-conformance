# supalite-conformance

> **Not affiliated with Supabase.** This is an independent community project. It is not an official Supabase repository and is not endorsed by Supabase.

Differential conformance tests: the same supabase-js calls against Supabase (Postgres) and the official Supabase Lite ([`@supabase/lite`](https://www.npmjs.com/package/@supabase/lite) on SQLite), with every difference classified by severity.

By Kashaf Fatima · [GitHub](https://github.com/kashaff-codes) · [LinkedIn](https://www.linkedin.com/in/kashaf-fatima-jaffri67/) · [3-min walkthrough (Loom)](https://loom.com/share/0997a4b3062d48a1b7e1e290dffcd052)

**Report:** https://kashaff-codes.github.io/supalite-conformance/ (published by CI to GitHub Pages) · **Findings write-up:** [`docs/lite-findings.md`](docs/lite-findings.md)

## Latest results

The [report](https://kashaff-codes.github.io/supalite-conformance/) always shows the latest run on the default branch, with the versions it tested. Every run is listed under [Actions → conformance](https://github.com/kashaff-codes/supalite-conformance/actions/workflows/conformance.yml), and each run's job summary has the same table.

Snapshot from [CI run #33](https://github.com/kashaff-codes/supalite-conformance/actions/runs/51662759399) (`@supabase/lite` 0.11.0 on SQLite, supabase-js 2.117.2, Supabase CLI 2.119.0), 83 cases:

| pass | S1 | S2 | S3 | bug | S4 |
|---:|---:|---:|---:|---:|---:|
| 67 | 8 | 1 | 6 | 1 | 0 |

The 16 failing cases trace to **9 distinct root causes**. The ones behind S1 (silent wrong data):

| Root cause | Supabase | Lite | Cases |
|---|---|---|---|
| timestamptz stored and compared as text | `created_at < 12:00Z` finds a row written as `15:30+05:00` | misses it | 1 S1 (+ 1 S2) |
| Text sorts by byte order | alice, Alice, ALICE, … | ALICE, Alice, …, alice | 1 |
| ILIKE folds only ASCII | `ilike 'émile'` → Émile, émile | émile | 1 |
| Filter values not checked against column type | `gt.abc` on bigint → 400 `22P02` | `200 []` | 2 |
| Unparsable filter accepted | `or=(id.eq)` → 400 `PGRST100` | `200 []` | 1 |
| Impossible dates pass the date check | `2024-02-30` → 400 `22008` | stored | 1 |
| Full-text search approximated | finds "Compilers" | `[]` (documented as partial) | 1 |

Also: database errors come back as `500` with code `SUP` instead of `400`/`409` with the Postgres code (6 cases, S3), and a timestamp in the form Postgres prints (`2024-03-10 08:00:00+00`) is rejected (bug). Two `lite db reset` problems are checked separately: a policy written `using (is_public)` cannot be loaded, and a seed that fails is reported as `Database reset.` with exit code 0. [`docs/lite-findings.md`](docs/lite-findings.md) has each one with the call, both answers and where it comes from; for the upgrade bugs, the function in Lite's shipped code.

**Upgrading to Supabase.** `lite upgrade --target local` moves a Lite project to a local Supabase, and the kit then checks the upgraded project ([run #40](https://github.com/kashaff-codes/supalite-conformance/actions/runs/51675397780)). Schema, policies and all 30 rows arrive intact, and a value Postgres would reject stops the upgrade before anything is created. But **no user can sign in afterwards** (`instance_id` and GoTrue's token columns are left NULL), and **the first inserts collide with migrated ids** (identity-column sequences are not reset). With those two repaired by hand, all 83 cases pass on the upgraded project.

**Lite on PGlite and Postgres.** The same cases on Lite's two Postgres backends: 78 and 79 of 83 pass. What remains is in Lite's API layer: `numeric` comes back as a number or a string depending on the value (`3.25` but `"4.50"`), and timestamps in Postgres's text format instead of PostgREST's ISO 8601.

**Before this:** the kit first tested the earlier prototype, [`olirice/supabase-lite`](https://github.com/olirice/supabase-lite) at `bf041d0`: 33 of 81 passing, 15 S1, 48 failures from 22 root causes (see [Upstream](#upstream)). That version of the kit is commit [`75197bc`](https://github.com/kashaff-codes/supalite-conformance/tree/75197bc).

## What it is

A test suite that sends the same supabase-js call to two backends, compares the two answers, and reports every difference.

Lite only works if apps written for Supabase behave the same on it. Lite's own suite replays about 2,400 PostgREST and 500 GoTrue cases taken from the upstream test suites, checking each request against an expected answer. This kit checks something different: realistic app data (mixed time zones, accented names, bad input) through supabase-js, answered by a real Supabase next to Lite. The two approaches find different bugs, as the findings show.

```
            ┌──────────────── same test case ────────────────┐
            ▼                                                 ▼
  REFERENCE: supabase start                      TARGET: lite start (@supabase/lite)
  (Postgres + PostgREST + GoTrue)                (SQLite, port 54400)
            │                                                 │
            └──────► normalize ──► diff ──► classify ──► results.json ──► report page
```

- **Black-box.** The kit only talks HTTP through `@supabase/supabase-js`. The target is a URL + key in the environment, so any other Supabase-compatible server can be tested the same way.
- **Same schema and data on both sides.** [`fixtures/schema.pg.sql`](fixtures/schema.pg.sql) is the one migration; Lite loads the same file and translates it to SQLite. [`fixtures/seed.json`](fixtures/seed.json) is the only source of test data; [`fixtures/gen-seed.ts`](fixtures/gen-seed.ts) writes the seed for each side (they differ only in how users are created), and CI fails if the generated files are stale. The Lite boot script also checks that the seed really loaded.
- **Deterministic.** No LLMs, no randomness in verdicts. Every case orders its rows (`.order('id')`) unless ordering is what it tests.
- **Pinned.** `@supabase/lite`, supabase-js and the Supabase CLI are pinned to exact versions in `package.json` and the workflow. Any other Lite version can be tested on demand (see [CI](#ci-and-the-report)).

## Severity

| Level | Meaning | Example |
|---|---|---|
| **S1** wrong data, no error | Worst: the app silently shows wrong results | time-zone filters miss rows, `[]` on bad input |
| **S2** wrong shape or type | Same information, different JSON. Breaks typed apps | timestamps returned as written, not in UTC |
| **S3** wrong error format | Both fail, with a different status or code. Breaks error handling | `500 SUP` instead of `400 42703` |
| **bug** loud bug | Errors where Postgres works, and the error does not say the feature is unsupported | a timestamp in Postgres's own format fails with a CHECK error |
| **S4** clearly unsupported | Errors and says the feature is unsupported, or Lite's own docs list it as missing. Acceptable for a lite version | features listed as missing in Lite's docs |

Declared gaps (S4) are fine for Lite. Silent wrong data (S1) is what hurts users, so it is ranked first. A loud bug sits between: the app breaks, and the error does not tell the developer why.

Classification is automatic ([`src/classify.ts`](src/classify.ts)):

- the reference rejects the request but the target returns data → **S1**
- both succeed, with different rows, values or counts → **S1**
- both succeed with the same information in different JSON (`1` vs `true`, `"4.50"` vs `4.5`, re-spelled timestamps, extra keys, status 200 vs 206) → **S2**
- both fail, with a different status or code → **S3**
- the reference succeeds and the target errors (or supabase-js throws):
  - the error says the feature is not supported, or the case cites a gap listed in Lite's own docs (`knownGap`) → **S4**
  - otherwise → **bug**

A few probe cases (for example "is the refresh token distinct from the access token?") set their severity explicitly, because the automatic rules cannot know what a derived fact means.

### Root causes

Many failing cases share one cause (unmapped error codes alone account for six). Each case names its cause from [`cases/_rootCauses.ts`](cases/_rootCauses.ts), and the report groups failing cases by cause, so it shows how many distinct problems were found, not just how many cases failed. Lite's source is not public, so attribution comes from its published docs (STATUS.md, LIMITATIONS.md, linked from each cause) and from probing it. A cause is shown only for cases that actually fail, and failing cases without one are counted as "unattributed".

Root causes also link to the reference-stack code that produces the correct behavior. Those links point at the PostgREST source (Haskell, v16.4) and the GoTrue source (Go, v2.197.0), pinned to the versions `supabase start` runs. Examples: the one line that hands `like` patterns to Postgres unchanged, the SQLSTATE → HTTP status table, the 206 rule, and the refresh-token generator. [`docs/reference-sources.md`](docs/reference-sources.md) walks through each one with excerpts.

## Cases

| # | Category | File | What it covers |
|---|---|---|---|
| 1 | Filters | [`cases/01-filters.ts`](cases/01-filters.ts) | like/ilike (incl. Unicode), in, is, or/not, booleans, bad input, jsonb `cs`, full-text, timestamptz across offsets |
| 2 | Ordering & pagination | [`cases/02-ordering.ts`](cases/02-ordering.ts) | NULL order asc/desc, collation, range, limit, `count: 'exact'`, head, 206 |
| 3 | Data types | [`cases/03-types.ts`](cases/03-types.ts) | boolean, timestamptz, numeric, date, jsonb, `->>`, casts |
| 4 | Errors | [`cases/04-errors.ts`](cases/04-errors.ts) | PGRST116, 22P02, 42703, PGRST205, PGRST100, 23502, 23505 |
| 5 | Embedding | [`cases/05-embedding.ts`](cases/05-embedding.ts) | to-one, to-many, nested, alias, `!inner`, filters on embeds |
| 6 | Writes | [`cases/06-writes.ts`](cases/06-writes.ts) | insert/update/delete + returning, minimal, bulk, count, upsert, timestamptz in Postgres's text format |
| 7 | Auth | [`cases/07-auth.ts`](cases/07-auth.ts) | signUp/signIn shape, refresh token, refresh flow, getUser, signOut, error codes |
| 8 | RLS | [`cases/08-rls.ts`](cases/08-rls.ts) | same policy, same rows for anon vs signed-in; WITH CHECK, plus a read-back by the owner to check a rejected row was not stored; USING on update |
| 9 | Upgrade hazards | [`cases/09-upgrade.ts`](cases/09-upgrade.ts) | values Postgres rejects, which Lite must not store. Not a full export-to-Postgres migration: each value is written to both backends and Postgres's verdict is compared |

A case looks like this:

```ts
defineCase({
  id: 'filters.like.case-sensitive',
  category: 'filters',
  why: 'Postgres LIKE is case-sensitive; SQLite LIKE ignores ASCII case.',
  docs: 'https://www.postgresql.org/docs/current/functions-matching.html#FUNCTIONS-LIKE',
  run: (sb) => sb.from('people').select('id,name').like('name', 'Al%').order('id'),
  ignore: [], // e.g. ['data[*].created_at'] for generated values
})
```

Optional fields: `setup` / `teardown` (run on each side, e.g. to clean up writes), `knownGap` (documented upstream gap), `severity` (for probe cases). `ctx.signedIn(email, password)` gives a signed-in client; `ctx.runId` is shared by both sides of one run, for unique emails and labels.

## Normalization

Before comparing, [`src/normalize.ts`](src/normalize.ts):

- keeps only `status`, `data`, `count` and `error.code` (+ `error.status` for auth) of a supabase-js result. Error **messages are never compared**;
- replaces JWTs with `<jwt>` and uuids that are not in the seed with `<uuid>` (seeded user ids stay, so RLS results are comparable);
- replaces paths listed in a case's `ignore` with `<ignored>`.

Timestamps are not stripped globally, because their format is one of the things under test.

## Run it locally

You need Node 22+ (`@supabase/lite` uses `node:sqlite`) and Docker (the Supabase CLI runs the reference stack in containers).

```bash
git clone https://github.com/kashaff-codes/supalite-conformance
cd supalite-conformance
npm ci                             # includes the pinned @supabase/lite

npx supabase start                 # reference: applies supabase/migrations + supabase/seed.sql
npm run env                        # writes .env with the reference URL and key from `supabase status`

npm run lite                       # target: Lite on http://127.0.0.1:54400 (leave running)
npm run conformance                # in a second terminal: prints a pass/S1–S4 table
npm run cli-checks                 # the `lite db reset` checks
npm run upgrade-check              # lite upgrade to a second local Supabase, then checks it
npm run report                     # site/index.html
```

`npm run lite` resets `targets/lite/` (`lite db reset --hard`), starts `lite start --no-admin`, and checks every table has its seeded rows before printing the URL. Lite's telemetry is switched off for the kit's runs.

No Docker? `npm run conformance -- --target-only` runs every case against Lite alone and records the raw answers without classifying them.

Other flags: `--only <text>` runs cases whose id contains the text; `--fail-on S1` exits non-zero if any S1 (or worse) is found.

**Other Lite backends:** `npm run lite -- --driver pglite --port 54420` starts the same project on PGlite; `--driver postgres` also needs `LITE_POSTGRES_URL` (an empty Postgres database). Then `TARGET_URL=http://127.0.0.1:54420 npm run conformance -- --out results/backends/pglite`.

After changing `fixtures/seed.json` or `fixtures/schema.pg.sql`, run `npm run seed`, then `npx supabase db reset`; `npm run lite` reloads Lite by itself.

## CI and the report

[`.github/workflows/conformance.yml`](.github/workflows/conformance.yml) runs on every push, on pull requests, weekly, and on demand. It:

1. installs the pinned Supabase CLI with `supabase/setup-cli` and runs `supabase start`, skipping services the kit does not use (studio, storage, realtime, edge runtime, logflare, vector, imgproxy, postgres-meta);
2. starts Lite, runs the cases, the CLI checks, the upgrade check and the cases on PGlite and Postgres, builds the report;
3. writes a summary table to the job summary and uploads `results/` as an artifact;
4. on the default branch, publishes the report to GitHub Pages.

The report is one static page, built from that run's data with nothing written by hand:

- it opens with one real case, the supabase-js call and both answers side by side, then a short list of what the run found;
- failing cases are grouped by cause, worst first, followed by the upgrade checks, the PGlite and Postgres backends and the CLI checks;
- every case shows its call as written in `cases/*.ts`, both answers and the differences; passing cases are folded away;
- the severity legend and the search filter the case list, and the filter is kept in the URL (`?hide=pass`, `?cat=auth`, `?q=…`), so a filtered view can be shared;
- "Versions tested" lists `@supabase/lite`, supabase-js, the Supabase CLI and the kit commit, so anyone can reproduce the results.

To turn on Pages once: **Settings → Pages → Build and deployment → Source: GitHub Actions**.

**Testing another Lite version.** Actions → conformance → Run workflow, then fill in `lite_version`: a version (`0.12.0`) or a tag (`latest`, `next`). The run installs that version from npm instead of the pinned one, and its job summary shows the new counts. These runs never publish the report, which always shows the pinned version.

Differences do not fail the build; they are the output. The build fails only if the kit itself is broken (a case throws on the reference side) or a check fails (stale seed, unit tests, types).

## Repository layout

```
targets/
  lite/supabase/                 a Lite project: config.toml (port, fixed local-only keys),
                                 migrations/ and seed.sql (generated)
  lite-boot.ts                   resets and starts Lite on :54400, checks the seed loaded
  config.ts                      REFERENCE_URL/KEY, TARGET_URL/KEY (from env or .env)
fixtures/
  seed.json                      the one source of truth for test data
  schema.pg.sql                  the one schema + RLS policies, for both sides
  gen-seed.ts                    writes the migration and seed for both sides
supabase/                        reference project; migration and seed.sql are generated
scripts/
  cli-checks.ts                  `lite db reset` checks
  upgrade-check.ts               `lite upgrade --target local`, then rows, sign-in, RLS, ids and all cases
  write-env.ts                   `npm run env`
src/
  defineCase.ts  runner.ts  normalize.ts  classify.ts
  normalize.test.ts  classify.test.ts   unit tests for the kit itself
  report/build.ts  report/template.html
  report/calls.ts                each case's call, read from cases/*.ts for the report
cases/01-filters.ts … 09-upgrade.ts
cases/_rootCauses.ts             root-cause list the report groups failures by
docs/lite-findings.md            the findings, one by one, with repro
docs/postgres-vs-sqlite.md       one-page gap write-up
docs/reference-sources.md        PostgREST (Haskell) / GoTrue (Go) code behind each root cause
```

## Scope

- In scope: PostgREST data API (`supabase.from(...)`), GoTrue email/password auth, RLS.
- Also checked: `lite db reset` with the migration and seed (`npm run cli-checks`), `lite upgrade --target local` (`npm run upgrade-check`), and every case on Lite's PGlite and Postgres backends.
- Not yet: the hosted `lite upgrade` target (it creates a real Supabase project), Storage (experimental in Lite). Realtime and Edge Functions are not in Lite yet.
- No fixes to Lite live here. This repo only measures.
- No compatibility percentage is claimed. The report lists what was measured, case by case.

See [`docs/postgres-vs-sqlite.md`](docs/postgres-vs-sqlite.md) for the underlying Postgres vs SQLite differences.

## Upstream

- **@supabase/lite** (current target): its source repository is not public, so there is no public issue tracker to file in. The findings are written up for its maintainers in [`docs/lite-findings.md`](docs/lite-findings.md), each with a supabase-js call that reproduces it.
- **olirice/supabase-lite** (the earlier prototype): issue [olirice/supabase-lite#2](https://github.com/olirice/supabase-lite/issues/2) listed every silent-wrong-data difference, and pull request [olirice/supabase-lite#1](https://github.com/olirice/supabase-lite/pull/1) made `like` case-sensitive and NULL ordering match Postgres. Against that branch the kit went from 33 to 36 passing cases and from 15 to 12 S1 findings, with no other change ([run](https://github.com/kashaff-codes/supalite-conformance/actions/runs/37139264354)). The official Lite gets both right.

## Credits

- Target: [`@supabase/lite`](https://www.npmjs.com/package/@supabase/lite) by Supabase (Apache-2.0), used unmodified from npm. Earlier target: [olirice/supabase-lite](https://github.com/olirice/supabase-lite) by Oliver Rice (MIT, per its `package.json`).
- Reference behavior: [Supabase](https://github.com/supabase/supabase), [supabase-js](https://github.com/supabase/supabase-js), the [PostgREST docs](https://docs.postgrest.org) and source, the [GoTrue source](https://github.com/supabase/auth) and the [PostgreSQL docs](https://www.postgresql.org/docs/).
- Built by Kashaf Fatima with [Claude Code](https://claude.com/claude-code).

## License

[MIT](LICENSE) © 2026 Kashaf Fatima
