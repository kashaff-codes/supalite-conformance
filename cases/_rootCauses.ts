/**
 * Root causes behind failing cases, so the report can say "N distinct problems"
 * instead of counting every case that trips over the same one.
 *
 * Cases reference these ids with `rootCause`. The report shows a cause only for cases
 * that actually fail, and lists failing cases without one as "unattributed".
 *
 * Written for @supabase/lite 0.11.0. Its source repository is not public, so causes are
 * attributed from its published docs (STATUS.md and LIMITATIONS.md ship in the npm
 * package, linked below) and from probing it. Causes the official Lite no longer shows
 * (e.g. case-insensitive LIKE) are kept, worded neutrally, so a regression is still
 * explained; the notes written for the earlier prototype are in commit 75197bc.
 */
export interface SourceRef {
  /** e.g. "PostgREST (Haskell) · SqlFragment.hs:432" */
  readonly label: string;
  readonly url: string;
}

export interface RootCause {
  readonly title: string;
  readonly detail: string;
  /**
   * Where the reference stack implements the correct behavior, pinned to the versions the
   * kit tests against (PostgREST v16.4, GoTrue v2.197.0). Explained in docs/reference-sources.md.
   */
  readonly reference?: readonly SourceRef[];
  /** Where Lite's own docs describe the behavior (or say it is partial). */
  readonly target?: readonly SourceRef[];
}

const PGRST = 'https://github.com/PostgREST/postgrest/blob/v16.4/src/library/PostgREST/';
const GOTRUE = 'https://github.com/supabase/auth/blob/v2.197.0/';
const LITE_DOCS = 'https://unpkg.com/@supabase/lite@0.11.0/';
const lite = (file: 'STATUS.md' | 'LIMITATIONS.md', what: string): SourceRef => ({
  label: `Lite ${file}: ${what}`,
  url: LITE_DOCS + file,
});
const hs = (file: string, lines: string): SourceRef => ({
  label: `PostgREST (Haskell) · ${file.split('/').pop()}:${lines}`,
  url: `${PGRST}${file}#L${lines.replace('-', '-L')}`,
});
const go = (file: string, lines: string): SourceRef => ({
  label: `GoTrue (Go) · ${file.split('/').pop()}:${lines}`,
  url: `${GOTRUE}${file}#L${lines.replace('-', '-L')}`,
});

export const ROOT_CAUSES = {
  'timestamps-stored-as-text': {
    title: 'timestamptz is stored as the text that was written',
    detail: 'SQLite has no timestamp type, so Lite keeps timestamptz as TEXT. Reads return the text as inserted, and filters and ORDER BY compare text, so one instant written with two offsets (10:30Z, 15:30+05:00) compares wrong. Postgres stores the instant and prints it in UTC.',
    target: [lite('STATUS.md', 'timestamptz → TEXT')],
  },
  'timestamp-input-formats': {
    title: "Postgres's own timestamp spelling is rejected",
    detail: 'Lite checks timestamptz with SQLite `datetime(x) IS NOT NULL`. SQLite only understands ±HH:MM offsets, so `2024-03-10 08:00:00+00`, which is how Postgres prints a timestamptz, fails the check and the insert errors.',
    target: [lite('STATUS.md', 'datetime() validation')],
  },
  'impossible-dates-accepted': {
    title: 'Impossible dates pass the date check',
    detail: 'Lite checks date columns with SQLite `date(x) IS NOT NULL`. SQLite rolls `2024-02-30` over to 2024-03-01 instead of returning NULL, so the check passes and the invalid text is stored. Postgres rejects it (22008), so the row cannot move to Supabase.',
    target: [lite('STATUS.md', 'date → TEXT, date() validation')],
  },
  'ilike-ascii-only': {
    title: 'ILIKE folds only ASCII case',
    detail: 'Lite runs `ilike` as LIKE over SQLite `lower()` of both sides, and SQLite folds A–Z only, so É/é and Ü/ü never match each other.',
    reference: [hs('Query/SqlFragment.hs', '149-150')],
    target: [lite('STATUS.md', 'ilike lowers both operands')],
  },
  'no-input-type-validation': {
    title: 'Filter values are not checked against column types',
    detail: '`gt.abc` on a bigint column is compared as text and returns 200 with no rows. PostgREST casts the value and answers 400 (22P02), so the app sees its mistake.',
    reference: [hs('Query/SqlFragment.hs', '429'), hs('Error.hs', '597')],
  },
  'error-codes-not-mapped': {
    title: 'Database errors are not mapped to SQLSTATE / PGRST codes',
    detail: 'SQLite errors come back with SQLite\'s message and a status and code PostgREST would not use. PostgREST returns 42703 (unknown column), 23502 (NOT NULL), 23505 (UNIQUE, status 409), 22P02, 22001, PGRST100, PGRST205, which apps check for.',
    reference: [hs('Error.hs', '541-597'), hs('Error.hs', '146'), hs('Error.hs', '232-242')],
  },
  'malformed-filter-accepted': {
    title: 'A filter PostgREST cannot parse is accepted',
    detail: '`or=(id.eq)` has no value. PostgREST rejects it with 400 PGRST100 ("failed to parse logic tree"); Lite answers 200 with no rows, so the bug in the app goes unnoticed.',
    reference: [hs('Error.hs', '146')],
  },
  'fts-approximation': {
    title: 'Full-text search is approximated',
    detail: 'On SQLite, textSearch is a LIKE-based approximation without Postgres parsing or stemming, so a search Postgres matches can return no rows, with no error.',
    target: [lite('STATUS.md', 'textSearch ⚠️ on SQLite'), lite('LIMITATIONS.md', 'textSearch')],
  },
  'like-case-insensitive': {
    title: 'LIKE is case-insensitive',
    detail: "SQLite LIKE ignores ASCII case. Postgres LIKE is case-sensitive.",
    reference: [hs('Query/SqlFragment.hs', '432-433'), hs('Query/SqlFragment.hs', '458')],
  },
  'null-ordering': {
    title: 'NULL sort position differs',
    detail: 'SQLite sorts NULL as the smallest value. Postgres puts NULL last for ASC and first for DESC; the query needs an explicit NULLS LAST/FIRST.',
    reference: [hs('Query/SqlFragment.hs', '389-408'), hs('ApiRequest/QueryParams.hs', '826-833')],
  },
  'binary-collation': {
    title: 'Text sorts by byte order',
    detail: 'SQLite uses BINARY collation; the Supabase database sorts linguistically (alice, Alice, ALICE, …).',
  },
  'boolean-as-integer': {
    title: 'Booleans are stored and returned as 0/1',
    detail: 'SQLite has no boolean type. Without a conversion layer, reads return 1/0 and `eq.true` compares against the text "true".',
    reference: [hs('Query/SqlFragment.hs', '429'), hs('Query/SqlFragment.hs', '582-583')],
  },
  'partial-content-status': {
    title: 'Partial pages return 200, not 206',
    detail: 'PostgREST answers a ranged request with a count with 206 Partial Content.',
    reference: [hs('RangeQuery.hs', '96-110')],
  },
  'write-projection-ignored': {
    title: '`select=` is ignored on insert/update/delete',
    detail: 'Writes return other columns than the select list asks for.',
  },
  'write-prefer-ignored': {
    title: '`Prefer` is ignored on writes',
    detail: 'return=minimal, count=exact on DELETE, or single() on a write behave differently from PostgREST.',
  },
  'rls-check-reports-success': {
    title: 'RLS WITH CHECK violations are reported as success',
    detail: 'A write the policy forbids is answered with success instead of being rejected. Postgres rejects the statement with 42501.',
    reference: [hs('Error.hs', '591')],
  },
  'upsert-not-implemented': {
    title: 'Upsert does not update the existing row',
    detail: 'INSERT ... ON CONFLICT DO UPDATE is not applied; the request hits the UNIQUE constraint or inserts.',
  },
  'nested-embedding-broken': {
    title: 'Two-level embedding fails',
    detail: 'authors → posts → comments does not return the nested rows PostgREST returns.',
  },
  'inner-hint-misparsed': {
    title: '`!inner` is not applied',
    detail: '`!inner` should filter out parents with no matching child.',
  },
  'json-path-select': {
    title: 'JSON paths in select (`->>`) fail',
    detail: '`meta->>team` in a select list is not supported.',
  },
  'select-casts': {
    title: 'Casts in select (`::text`) fail',
    detail: '`score::text` in a select list is not supported.',
  },
  'json-contains-unsupported': {
    title: 'Containment operator `cs` is unsupported',
    detail: 'jsonb `@>` has no SQLite equivalent.',
    target: [lite('STATUS.md', 'contains/containedBy partial')],
  },
  'no-refresh-tokens': {
    title: 'No working refresh tokens',
    detail: 'supabase-js cannot keep a session alive past expires_in.',
    reference: [go('internal/models/refresh_token.go', '175-178'), go('internal/models/refresh_token.go', '67')],
  },
  'gotrue-error-format': {
    title: 'Auth errors lack GoTrue error codes and statuses',
    detail: 'GoTrue sets error_code (user_already_exists, invalid_credentials, weak_password, session_not_found) and specific statuses that apps check for.',
    reference: [go('internal/api/apierrors/errorcode.go', '20-103'), go('internal/api/signup.go', '294'), go('internal/api/token.go', '111'), go('internal/api/auth.go', '155'), go('internal/api/errors.go', '121-125')],
  },
  'gotrue-user-shape': {
    title: 'Auth user object differs from GoTrue',
    detail: 'Fields such as email_confirmed_at, phone, is_anonymous, identities or app_metadata.provider are missing or different.',
    reference: [go('internal/models/user.go', '25-74')],
  },
} as const satisfies Record<string, RootCause>;

export type RootCauseId = keyof typeof ROOT_CAUSES;
