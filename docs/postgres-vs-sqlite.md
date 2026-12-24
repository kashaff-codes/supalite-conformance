# Postgres vs SQLite: where a Supabase-compatible API leaks

A one-page summary of the database-level differences that make "same supabase-js call, different answer" possible. Each item names the cases that measure it. The [report](https://kashaff-codes.github.io/supalite-conformance/) shows the current result for each case.

Not affiliated with Supabase.

## 1. Text matching

| | Postgres | SQLite |
|---|---|---|
| `LIKE` | case-sensitive | case-insensitive for ASCII by default (`PRAGMA case_sensitive_like` is off) |
| `ILIKE` | folds case using the database locale, including `É`/`é`, `Ü`/`ü` | no `ILIKE`; implementations fall back to `LIKE` or `lower()`, and both fold ASCII only |
| collation | defined by the database; the Supabase image sorts linguistically (`alice, Alice, ALICE, …, émile, Émile`) | `BINARY` (byte order: `ALICE, Alice, …, alice, Émile`) unless declared |

Risk: **S1**. A search box built on `.like()` returns extra rows on Lite. One built on `.ilike()` returns fewer rows for non-English names.
Cases: `filters.like.*`, `filters.ilike.*`, `ordering.text.collation`.

## 2. NULL ordering

Postgres treats NULL as larger than any value: `ASC` puts NULLs **last** and `DESC` puts them **first**. SQLite treats NULL as smaller than any value, so it does the opposite. PostgREST's `nullsfirst`/`nullslast` modifiers make the order explicit. Without them, an implementation has to emit `NULLS LAST` for `ASC` to match Postgres.

Risk: **S1**. A leaderboard sorted by score shows unscored users at the top.
Cases: `ordering.nulls.*`.

## 3. Types

SQLite has five storage classes (NULL, INTEGER, REAL, TEXT, BLOB) and *type affinity*: a declared column type is a hint, not a constraint.

| Postgres type | What SQLite stores | Visible effect |
|---|---|---|
| `boolean` | INTEGER 0/1 | JSON `1`/`0` instead of `true`/`false` (**S2**); `eq.true` matches no rows (**S1**); writing a JS boolean fails to bind (**bug**) |
| `timestamptz` | TEXT as written | no normalization to UTC ISO 8601: `2024-01-15T15:30:00+05:00` comes back as written, not as `2024-01-15T10:30:00+00:00` (**S2**); filtering and sorting compare the text, so `created_at < 12:00Z` misses a row written as `15:30+05:00` (**S1**) |
| `numeric(p,s)` | INTEGER or REAL | scale is lost; values beyond 2^53 lose precision |
| `jsonb` | TEXT | needs parsing on read; no `@>`, `->`, `->>` operators unless emulated with `json_extract` |
| `date` | TEXT | invalid dates such as `2024-02-30` are accepted; even a `date(x) IS NOT NULL` check lets them through, because SQLite rolls them over to the next month |
| `varchar(n)` | TEXT | length is not enforced |
| `uuid` | TEXT | not validated; comparison is case-sensitive |

Cases: `types.*`, `filters.eq.boolean`, `filters.timestamptz.offset`, `writes.boolean-value`, `writes.timestamptz.postgres-text-format`, `upgrade.*`.

## 4. Input validation

Postgres casts every filter value to the column type and rejects bad input: `id=gt.abc` → `400`, `22P02 invalid input syntax for type bigint`. SQLite compares across storage classes without complaint (an INTEGER is always less than TEXT), so the same request returns `[]` with `200`.

Risk: **S1**. Bugs that would surface immediately on Supabase hide on Lite.
Cases: `filters.gt.invalid-integer`, `errors.invalid-integer.eq`.

## 5. Error codes

supabase-js surfaces `error.code`, and apps branch on it: `23505` (unique violation) → "already taken", `PGRST116` → "not found", `42501` → "permission denied". PostgREST passes Postgres SQLSTATE codes through and adds its own `PGRSTxxx` codes, each with a specific HTTP status ([table](https://docs.postgrest.org/en/stable/references/errors.html)). SQLite reports `SQLITE_CONSTRAINT_*` with English messages, so an implementation has to map them back to SQLSTATE.

Risk: **S3**.
Cases: `errors.*`, `auth.*` error cases.

## 6. Writes and returning

PostgREST honors `Prefer: return=minimal|representation`, applies `select=` to the returned rows, answers inserts with `201` and partial pages with `206`, and implements upsert as `INSERT ... ON CONFLICT DO UPDATE`. SQLite has `RETURNING` (3.35+) and `ON CONFLICT` (3.24+), so all of this is possible. It just has to be mapped.

Cases: `writes.*`, `ordering.count.exact-with-range`.

## 7. Row Level Security

Postgres enforces RLS inside the database for every statement. A `WITH CHECK` failure is an error (`42501`, HTTP 403 for a signed-in user, 401 for anon). SQLite has no RLS, so it must be emulated in the API layer.

The earlier prototype (`olirice/supabase-lite`) emulated `WITH CHECK` after the fact: it inserted the rows, checked each one, deleted the ones that failed, and answered `201 []`, so the app was told a forbidden write succeeded. The official `@supabase/lite` 0.11.0 passes every `rls.*` case, including the read-backs (`*.not-stored`) that check a rejected row was not kept. Its documented limit is narrower: a `WITH CHECK` with a subquery throws, and a policy whose condition is a bare boolean column cannot be loaded at all ([`lite-findings.md`](lite-findings.md), CLI-1).

Risk: **S1** if a forbidden write is reported as success.
Cases: `rls.*`.

## 8. Auth (GoTrue)

GoTrue issues a short opaque refresh token next to a JWT access token, rotates it on `grant_type=refresh_token`, ties tokens to a session id (`session_id` claim), and returns structured error codes (`invalid_credentials`, `user_already_exists`, `weak_password`, `session_not_found`) through `error_code`. A lighter implementation that reuses the access token as the refresh token cannot support the refresh flow. supabase-js will then fail to refresh after `expires_in`.

Cases: `auth.*`.

## 9. Upgrade hazards

Lite's promise is an upgrade path to full Supabase (`lite upgrade`). Anything SQLite accepted that Postgres rejects blocks that path: text in integer columns, impossible dates, over-length varchar, free-form booleans. The official Lite now rejects most of these, but still stores `2024-02-30`: its date check is SQLite's `date(x) IS NOT NULL`, and SQLite rolls Feb 30 over to Mar 1 instead of returning NULL. The kit writes such values to both backends and compares. Postgres refuses them; if Lite stores them, the case is **S1**, because the data will not migrate. This is not a full export-and-import migration test; it checks values one at a time.

Cases: `upgrade.*`.
