# Findings: @supabase/lite 0.11.0 against Supabase

What this kit found when it sent the same supabase-js calls to **Supabase** (`supabase start`: Postgres, PostgREST v16.4, GoTrue v2.197.0) and to **@supabase/lite 0.11.0** on SQLite (`driver = "sqlite-postgres"`), both loaded from the same migration and seed.

- Run: [CI run #32](https://github.com/kashaff-codes/supalite-conformance/actions/runs/51662094895), supabase-js 2.117.2, Supabase CLI 2.119.0, Node 22.
- Result: **67 of 83 cases pass**. 16 differ: 8 silent wrong data (S1), 1 wrong format (S2), 6 wrong error format (S3), 1 loud bug. Plus 2 problems in `lite db reset`.
- Every item below gives the call, what Supabase answered, what Lite answered, and where the difference comes from. Lite's source is not public, so causes are inferred from its own docs ([STATUS.md](https://unpkg.com/@supabase/lite@0.11.0/STATUS.md), [LIMITATIONS.md](https://unpkg.com/@supabase/lite@0.11.0/LIMITATIONS.md)) and from probing it.
- Reproduce: `npm ci && npx supabase start && npm run env`, then `npm run lite` and `npm run conformance`; `npm run cli-checks` for the CLI items.

For scale: the same kit against the earlier prototype, `olirice/supabase-lite`, passed 33 of 81. The official Lite fixes case-sensitive `like`, NULL ordering, booleans, RLS `WITH CHECK`, upsert, nested embedding, `!inner`, `->>`, casts, `Prefer` on writes, 206 for partial pages, refresh tokens, and GoTrue's user shape and error codes.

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
| alice, Alice, ALICE, Bob, Carol Jr., Dave, émile, Émile, Straße, Zoë | ALICE, Alice, Bob, Carol Jr., Dave, Straße, Zoë, alice, Émile, émile |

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

## Not tested yet

- `lite upgrade` end to end (move a project to Supabase and compare answers before and after). Items 1, 6 and 8 are the values most likely to break it.
- The PGlite and Postgres backends of Lite, Storage (`EXPERIMENTAL_STORAGE`), and the Vite plugin.
