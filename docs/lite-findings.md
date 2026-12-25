# Findings: @supabase/lite 0.11.0 against Supabase

What this kit found when it sent the same supabase-js calls to **Supabase** (`supabase start`: Postgres, PostgREST v16.4, GoTrue v2.197.0) and to **@supabase/lite 0.11.0** on SQLite (`driver = "sqlite-postgres"`), both loaded from the same migration and seed.

- Run: [CI run #33](https://github.com/kashaff-codes/supalite-conformance/actions/runs/51662759399), supabase-js 2.117.2, Supabase CLI 2.119.0, Node 22.
- Result: **67 of 83 cases pass**. 16 differ: 8 silent wrong data (S1), 1 wrong format (S2), 6 wrong error format (S3), 1 loud bug. Plus 2 problems in `lite db reset`.
- Every item below gives the call, what Supabase answered, what Lite answered, and where the difference comes from. Lite's source repository is not public, but the npm package ships its compiled code. For the `lite upgrade` bugs, each item points to the function in that code ([`dist/cli/index.js`](https://unpkg.com/@supabase/lite@0.11.0/dist/cli/index.js); the names are minified, so each is quoted). The other causes come from Lite's own docs ([STATUS.md](https://unpkg.com/@supabase/lite@0.11.0/STATUS.md), [LIMITATIONS.md](https://unpkg.com/@supabase/lite@0.11.0/LIMITATIONS.md)) and from probing it.
- Reproduce: `npm ci && npx supabase start && npm run env`, then `npm run lite` and `npm run conformance`; `npm run cli-checks` for the CLI items.
- Also checked, in [CI run #40](https://github.com/kashaff-codes/supalite-conformance/actions/runs/51675397780): **`lite upgrade`** to a local Supabase ([below](#lite-upgrade)), and **Lite on PGlite and on Postgres** ([below](#lite-on-pglite-and-postgres)).

**Most serious: after `lite upgrade`, no user can sign in** ([U-5](#u-5-after-the-upgrade-no-user-can-sign-in)), and the first inserts into each table fail with duplicate ids ([U-6](#u-6-after-the-upgrade-inserts-collide-with-the-migrated-ids)). Both causes are in the upgrade code, both have small fixes, and with the two repairs applied by hand all 83 cases pass on the upgraded project. Hosted upgrades go through the same migration code; only the local target was tested.

For scale: the same kit against the earlier prototype, `olirice/supabase-lite`, passed 33 of 81. The official Lite fixes case-sensitive `like`, NULL ordering, booleans, RLS `WITH CHECK`, upsert, nested embedding, `!inner`, `->>`, casts, `Prefer` on writes, 206 for partial pages, refresh tokens, and GoTrue's user shape and error codes.

## `lite upgrade`

Checked by `npm run upgrade-check`. It follows the test plan in Lite's own [UPGRADE.md](https://unpkg.com/@supabase/lite@0.11.0/UPGRADE.md) ("run the app's tests against Supalite, run `lite upgrade --target local`, point the same tests at the upgraded project"):

1. A copy of the kit's Lite project gets rows written through the API, and a user created with `auth.signUp`, as an app would.
2. `lite upgrade --target local --force --no-migrate-sessions` moves it to a second local Supabase stack (Supabase CLI 2.119.0).
3. Every row, sign-in, RLS, new inserts and all 83 cases are checked on the upgraded project, with real Supabase as the reference.

| | Check | Result |
|---|---|---|
| U-1 | Readiness report row counts | ✗ every app table listed as `0 rows` |
| U-2 | A value Postgres rejects stops the upgrade first | ✓ stopped in rehearsal, nothing created |
| U-3 | Upgrade completes | ✓ about 55 s |
| U-4 | Every row arrives unchanged | ✓ all 30 rows; timestamps reprinted in UTC, same instant |
| U-5 | Users sign in with their passwords | ✗ **no user can sign in** |
| U-6 | New rows get new ids | ✗ **first insert into each table fails** |
| U-7 | RLS still applies | anon ✓; signed-in user not testable (U-5) |
| U-8 | All cases on the upgraded project | 71 of 83 pass; the 12 failures are U-5 and U-6 |
| U-9 | All cases after repairing U-5 and U-6 by hand | ✓ **83 of 83 pass** |

So the upgrade moves schema, policies and data faithfully, and two problems stand between it and a working app.

### U-5. After the upgrade, no user can sign in

Every user gets `Invalid login credentials`: the two seeded users and the one created with `signUp` on Lite. Two things are missing from the `auth.users` rows the upgrade writes:

1. **`instance_id` is NULL.** Lite's `auth.users` has no `instance_id` column, and the upgrade copies only the columns Lite has. GoTrue looks a user up by `instance_id = '00000000-0000-0000-0000-000000000000'`, so it finds no one. After setting it, sign-in fails with `Database error querying schema` instead.
2. **Token columns are NULL**: `confirmation_token`, `recovery_token`, `email_change`, `email_change_token_new`, `email_change_token_current`, `phone_change`, `phone_change_token`, `reauthentication_token`. GoTrue reads these as plain strings, so a NULL makes the query fail. Users GoTrue creates itself have `''` there.

With both set (`instance_id` to the nil UUID, the token columns to `''`), all three users sign in with their passwords and keep their ids, and every auth and RLS case passes (U-9). The bcrypt hashes Lite stores are accepted as they are.

**In the code** ([`dist/cli/index.js`](https://unpkg.com/@supabase/lite@0.11.0/dist/cli/index.js), 0.11.0): the function that builds the auth inserts (minified as `ro`) runs `SELECT * FROM "auth.users"` and writes each row back as `INSERT INTO auth.users (…)` with the same columns, dropping only `confirmed_at`. Nothing adds `instance_id` or fills the token columns.

**Hosted upgrades write the same rows.** The default hosted target and `--target local` both call the same migration function (minified as `Lc`), and both pass `authTarget: "supabase"`, so the `auth.users` inserts are built the same way. The hosted target was not run here, so this is from the code, not from a test.

Possible fix: when writing `auth.users` for Supabase, add `instance_id = '00000000-0000-0000-0000-000000000000'` and `coalesce(…, '')` for those columns.

### U-6. After the upgrade, inserts collide with the migrated ids

```js
// after the upgrade; scratch holds ids 1–3
supabase.from('scratch').insert({ label: 'new' })
// → 409 23505 duplicate key value violates unique constraint "scratch_pkey"
```

UPGRADE.md says sequences are reset after the data is copied. In the code ([`dist/cli/index.js`](https://unpkg.com/@supabase/lite@0.11.0/dist/cli/index.js), 0.11.0), the check that picks the columns to reset (minified as `OT`) returns true only when the column's default starts with `nextval(` or its type is `serial`/`bigserial`/`smallserial`. An **identity column** (`id bigint generated by default as identity`) is neither, so its sequence stays at 1. Identity columns are what Supabase's Table Editor creates, and what the kit's schema uses for every table. After `setval(pg_get_serial_sequence(…), max(id))` on the six identity columns, the insert gets id 4.

The failure also hides itself: each failed insert moves the sequence on by one, so once it passes the highest id, inserts start working again. An app sees a run of "duplicate key" errors right after the upgrade, as many as there are rows in the table.

The reset runs inside the data copy (minified as `co`), which the shared migration function calls, so a hosted upgrade skips the same columns.

Possible fix: include columns where `information_schema.columns.is_identity = 'YES'` in the reset (`pg_get_serial_sequence` already works for them).

### U-1. The readiness report lists every app table as empty

```
Readiness Report
  auth — users: 3  sessions: …
  tables:
    auth.users: 3 rows
    public.people: 0 rows        (has 10)
    public.scratch: 0 rows       (has 3)
```

On SQLite, Lite names auth tables `"auth.users"` but app tables plain `people`. In the code ([`dist/cli/index.js`](https://unpkg.com/@supabase/lite@0.11.0/dist/cli/index.js), 0.11.0), the readiness step quotes every table with a schema as `"<schema>.<name>"` on SQLite, so it runs `SELECT COUNT(*) as c FROM "public.people"`, which fails; its `catch` records `rowCount: 0` and moves on. (The data copy itself quotes `public` tables correctly, which is why U-4 passes.) The same failure skips readiness's per-row checks (invalid UUIDs, unparseable timestamps, `varchar` overflow) for every app table. The separate shim audit (`--dry-run`) and the rehearsal still run, which is why the impossible date is caught. Someone reading the report before upgrading is told their data is empty.

### Smaller notes

- `lite upgrade --target local` needs the `postgres` npm package (an optional peer dependency of Lite). Without it the upgrade fails with `Driver 'postgres' selected but 'postgres' is not installed` about a minute in, after it has started the Supabase stack. UPGRADE.md does not mention it.
- `jsonb` objects come back with keys in Postgres's order (`{"tags":…,"team":…}` instead of as written). That is normal for `jsonb` and not a change in value.

## Silent wrong data (S1)

These return `200` with the wrong rows, so nothing tells the developer.

### 1. timestamptz is compared as text, so time zones give wrong results

```js
// rows: id 1 = '2024-01-15T10:30:00+00:00', id 2 = '2024-01-15T15:30:00+05:00' (also 10:30 UTC)
supabase.from('people').select('id').lt('created_at', '2024-01-15T12:00:00Z').order('id')
```

| Supabase | Lite |
|---|---|
| `[{id:1},{id:2}]` | `[{id:1}]` |

Lite stores timestamptz as the TEXT that was written (STATUS.md, translated types), so `lt`/`gt`/`order` compare strings. Any app whose users write local offsets (anyone not in UTC) gets wrong filters and sort order. Reads also return the text as written instead of UTC (`15:30:00+05:00` rather than `10:30:00+00:00`; case `types.timestamptz.format`, S2). Not in LIMITATIONS.md.

Possible fix: normalize to UTC ISO 8601 on write, so stored text sorts correctly and reads match PostgREST.

### 2. Text sorts by byte order

```js
supabase.from('people').select('name').order('name')
```

| Supabase | Lite |
|---|---|
| alice, Alice, ALICE, Bob, Carol, Jr., Dave, émile, Émile, Straße, Zoë | ALICE, Alice, Bob, Carol, Jr., Dave, Straße, Zoë, alice, Émile, émile |

SQLite's default `BINARY` collation puts every uppercase letter before every lowercase one and accented letters last; Supabase's database sorts linguistically. Every alphabetical list is in a different order. Not in LIMITATIONS.md.

### 3. `ilike` misses accented letters

```js
supabase.from('people').select('id,name').ilike('name', 'émile').order('id')
```

| Supabase | Lite |
|---|---|
| Émile, émile | émile |

STATUS.md: "SQLite lowers both operands before `LIKE`", marked ✅. SQLite's `lower()` only folds A–Z, so `É` is never lowered. A search box misses names in most languages other than English.

### 4. A filter value of the wrong type returns no rows instead of an error

```js
supabase.from('people').select('id').gt('id', 'abc')   // also .eq('id', 'abc')
```

| Supabase | Lite |
|---|---|
| `400` `22P02` invalid input syntax for type bigint | `200 []` |

The value is compared as text instead of being cast. The bug in the app goes unnoticed until it reaches Supabase.

### 5. A filter PostgREST cannot parse is accepted

```js
supabase.from('people').select('id').or('id.eq')
```

| Supabase | Lite |
|---|---|
| `400` `PGRST100` failed to parse logic tree | `200 []` |

### 6. An impossible date is stored

```js
supabase.from('scratch').insert({ label: 'x', due: '2024-02-30' })
```

| Supabase | Lite |
|---|---|
| `400` `22008` date/time field value out of range | `201`; reads back `2024-02-30` |

Lite checks `date` columns with `date(x) IS NOT NULL` (STATUS.md). SQLite's `date('2024-02-30')` returns `2024-03-01`, not NULL, so the check passes and the invalid text is stored. Postgres refuses that value, so the row cannot be moved to Supabase as it is. Checking `date(x) = x` would reject it.

`lite upgrade` does catch it: its rehearsal on PGlite fails on that row and stops before anything is created (U-2 below), and `lite upgrade --dry-run` names the row and says how to fix it. Until then, the app has been storing and showing the date.

### 7. `textSearch` finds nothing where Postgres finds a match (documented as partial)

```js
supabase.from('posts').select('id').textSearch('title', 'compilers')   // title "Compilers"
```

Supabase returns `[{id:3}]`; Lite returns `[]`. STATUS.md marks textSearch ⚠️ on SQLite (a LIKE-based approximation), while LIMITATIONS.md says "not implemented on SQLite". The two docs disagree, and the approximation fails silently instead of erroring.

## Loud bug

### 8. A timestamp in the form Postgres prints is rejected

```js
supabase.from('scratch').insert({ label: 'x', at: '2024-03-10 08:00:00+00' }).select('at')
```

| Supabase | Lite |
|---|---|
| `201` `2024-03-10T08:00:00+00:00` | `500` `SUP` CHECK constraint failed: `at IS NULL OR datetime(at) IS NOT NULL` |

`2024-03-10 08:00:00+00` is how Postgres itself prints a timestamptz (psql, `pg_dump`, `COPY`). SQLite's `datetime()` only understands `±HH:MM` offsets. Data copied out of Postgres does not load, and a seed file containing it fails (see CLI-2).

## Wrong error format (S3)

Database errors come back as **`500`, code `SUP`**, with SQLite's message:

| Case | Supabase | Lite |
|---|---|---|
| unknown column in select / filter | `400` `42703` | `500` `SUP` Failed to prepare statement |
| missing NOT NULL value | `400` `23502` | `500` `SUP` NOT NULL constraint failed |
| duplicate in a UNIQUE column | `409` `23505` | `500` `SUP` UNIQUE constraint failed |
| `"abc"` into an integer column | `400` `22P02` | `500` `SUP` cannot store TEXT value in INTEGER column |
| too long for `varchar(5)` | `400` `22001` | `500` `SUP` CHECK constraint failed |

Apps branch on `error.code` (`23505` → "that name is taken"), and a 500 reads as a server crash. PostgREST's SQLSTATE → HTTP table ([Error.hs:541-597](https://github.com/PostgREST/postgrest/blob/v16.4/src/library/PostgREST/Error.hs#L541-L597)) maps each of these; SQLite's constraint errors name the constraint type, so the mapping is direct.

## `lite db reset` (CLI)

Checked by `npm run cli-checks`, which builds a tiny project for each and runs `lite db reset --hard`.

### CLI-1. A policy with a bare boolean condition cannot be loaded

```sql
create policy t_read on public.t for select to anon using (is_public);
```

`lite db reset` fails with `Error: Applied migration metadata could not be rebuilt after reset.` The same policy written `using (is_public = true)` or `using (not is_public)` loads; `using ((is_public))` also fails. Postgres accepts all of them, and `using (is_public)` is the usual way to write "public rows are readable". The error does not name the policy, so it is hard to find. (The kit's schema uses `= true` because of this.)

### CLI-2. A seed that fails is reported as success

With a seed row Lite rejects (item 8), `lite db reset` prints `Seed warning: Error: Seed failed and was rolled back: …`, then `Database reset.`, and exits `0`. The tables are empty. The Supabase CLI stops with an error when `seed.sql` fails. Scripts and CI that check the exit code carry on with an empty database; the kit's own boot script checks row counts for this reason.

## Lite on PGlite and Postgres

Lite can also run on PGlite (Postgres in WASM, `driver = "pglite"`) or a Postgres server (`driver = "postgres"`, here the `postgres:17` image). Lite's docs say these backends "run your schema as real Postgres", and list features that "work exactly as they would on hosted Supabase": `rpc()`, range types, regex, quantified comparisons, full-text search and `DEFAULT auth.uid()` ([backends.mdx](https://unpkg.com/@supabase/lite@0.11.0/docs/database/backends.mdx)). That list does not cover numbers, timestamps or sorting; the differences below are in those, so they are outside what the docs promise, but an app moving from Lite to Supabase still sees them. The kit runs the same migration, seed and 83 cases on both (`npm run lite -- --driver pglite --port 54420`), with real Supabase as the reference.

| Lite database | pass | S1 | S2 | S3 |
|---|---:|---:|---:|---:|
| SQLite (default) | 67 | 8 | 1 | 6 |
| PGlite | 78 | 1 | 3 | 1 |
| Postgres 17 | 79 | 0 | 3 | 1 |

Real Postgres fixes items 1–7 and the error codes. What remains comes from Lite's API layer, not from a database, so it shows up on both:

### P-1. `numeric` comes back as a number or a string, depending on the value

```js
supabase.from('people').select('id, rating').order('id')   // rating numeric(6,2)
```

| Supabase | Lite on PGlite / Postgres |
|---|---|
| `4.5`, `3.25`, `null`, `2`, `1.1` | `"4.50"`, `3.25`, `null`, `"2.00"`, `"1.10"` |

Lite's Postgres type parser keeps a numeric as a JSON number only if printing the number gives back the same text: `"3.25"` does, `"4.50"` (→ `4.5`) does not, so it stays a string. One column then holds both types: `rating.toFixed(1)` works on one row and throws on the next, and `a.rating + b.rating` concatenates. PostgREST always returns a number. (On SQLite this case passes.)

Possible fix: always return a number, as PostgREST does.

### P-2. timestamptz is returned in Postgres's text format

Supabase returns `2024-03-10T08:00:00+00:00` (PostgREST builds JSON in Postgres, which uses ISO 8601); Lite on PGlite/Postgres returns `2024-03-10 08:00:00+00`, Postgres's text output. Both parse to the same instant in JS, but string comparisons, snapshot tests and anything that matches the format differ. Cases `types.timestamptz.format` and `writes.timestamptz.postgres-text-format` (S2).

### P-3. A filter PostgREST cannot parse becomes a Postgres error

`.or('id.eq')` gives `400 PGRST100` ("failed to parse logic tree") on Supabase. On PGlite/Postgres Lite passes an empty value to Postgres and returns `400 22P02` (invalid input for bigint). On SQLite the same call returns `200 []` (item 5). Lite's filter parser accepts it on every backend.

### P-4. PGlite sorts text by byte order

On PGlite, `order('name')` gives the byte order of item 2 (ALICE, Alice, …, alice). PGlite runs with the `C` collation; Supabase uses `en_US.UTF-8`. On the Postgres 17 image the order matches Supabase. Worth a line in the docs' backend comparison, since it is a silent difference between "PGlite" and "hosted Supabase".

## Not tested yet

- The hosted `lite upgrade` target (needs a Supabase account and creates a project), and `--migrate-sessions`. The hosted target calls the same migration code as the local one, so U-5 and U-6 are expected there too (see U-5).
- Storage (`EXPERIMENTAL_STORAGE`) and the Vite plugin.
