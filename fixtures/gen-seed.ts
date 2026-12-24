/**
 * schema.pg.sql + seed.json → the migration and seed for both sides, so both always
 * hold the same tables and the same rows.
 *
 *   npx tsx fixtures/gen-seed.ts          write the generated files
 *   npx tsx fixtures/gen-seed.ts --check  fail if they are out of date (CI)
 *
 * Writes:
 *   supabase/migrations/00000000000000_schema.sql            reference (`supabase start`)
 *   supabase/seed.sql                                        reference: auth users + rows
 *   targets/lite/supabase/migrations/00000000000000_schema.sql   target (@supabase/lite)
 *   targets/lite/supabase/seed.sql                               target: auth users + rows
 *
 * The migration is the same file on both sides. The seeds differ in two places only,
 * both forced by the target and neither changing the data:
 *   - users: GoTrue's auth.users is filled with pgcrypto's crypt(); Lite has its own
 *     auth.users and no pgcrypto, so it gets a bcrypt hash computed here.
 *   - sequences: Postgres needs setval() after explicit ids; Lite does not support
 *     pg_get_serial_sequence() and SQLite continues after the highest id by itself.
 */
import bcrypt from 'bcryptjs';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from '../src/isMain.ts';

type Value = null | boolean | number | string | Value[] | { [k: string]: Value };
type Row = Record<string, Value>;
export interface Seed {
  users: { id: string; email: string; password: string }[];
  tables: Record<string, Row[]>;
}
export type Side = 'reference' | 'lite';

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
export const seed: Seed = JSON.parse(readFileSync(here('./seed.json'), 'utf8'));

const quote = (s: string) => `'${s.replace(/'/g, "''")}'`;

export function literal(v: Value): string {
  if (v === null) return 'NULL';
  if (typeof v === 'boolean' || typeof v === 'number') return String(v);
  if (typeof v === 'string') return quote(v);
  return `${quote(JSON.stringify(v))}::jsonb`;
}

export function inserts(side: Side, data: Seed = seed): string {
  const out: string[] = [];
  for (const [table, rows] of Object.entries(data.tables)) {
    if (rows.length === 0) continue;
    const cols = Object.keys(rows[0]!);
    const values = rows.map((r) => `  (${cols.map((c) => literal(r[c] ?? null)).join(', ')})`);
    out.push(`INSERT INTO public.${table} (${cols.join(', ')}) VALUES\n${values.join(',\n')};`);
  }
  if (side === 'reference') out.push(sequenceResets(data));
  return out.join('\n\n') + '\n';
}

/**
 * Explicit ids do not advance identity sequences on Postgres; move them past the seed.
 * Also appended by targets/lite-boot.ts when Lite runs on PGlite or Postgres.
 */
export function sequenceResets(data: Seed = seed): string {
  return Object.keys(data.tables)
    .map(
      (table) =>
        `SELECT setval(pg_get_serial_sequence('public.${table}', 'id'), ` +
        `greatest((SELECT coalesce(max(id), 0) FROM public.${table}), 1), ` +
        `(SELECT count(*) > 0 FROM public.${table}));`,
    )
    .join('\n\n');
}

/** Fixed-uuid users for GoTrue, so RLS cases see the same auth.uid() on both sides. */
export function authUsersReference(data: Seed = seed): string {
  return data.users
    .map(
      (u) => `INSERT INTO auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
  confirmation_token, recovery_token, email_change, email_change_token_new,
  email_change_token_current, reauthentication_token
) VALUES (
  '00000000-0000-0000-0000-000000000000', ${quote(u.id)}, 'authenticated', 'authenticated', ${quote(u.email)},
  extensions.crypt(${quote(u.password)}, extensions.gen_salt('bf')), now(),
  '{"provider":"email","providers":["email"]}', '{}', now(), now(),
  '', '', '', '', '', ''
);
INSERT INTO auth.identities (id, user_id, provider_id, identity_data, provider, last_sign_in_at, created_at, updated_at)
VALUES (
  gen_random_uuid(), ${quote(u.id)}, ${quote(u.id)},
  jsonb_build_object('sub', ${quote(u.id)}, 'email', ${quote(u.email)}, 'email_verified', true),
  'email', now(), now(), now()
);`,
    )
    .join('\n\n');
}

/**
 * The same users for Lite's own auth.users. The salt is fixed so the file is
 * reproducible (`--check`); these are throwaway local test accounts.
 */
export function authUsersLite(data: Seed = seed): string {
  const salt = '$2b$10$conformancekitfixedsal';
  return data.users
    .map(
      (u, i) => `INSERT INTO auth.users (id, aud, role, email, encrypted_password, email_confirmed_at, raw_app_meta_data, raw_user_meta_data)
VALUES (${quote(u.id)}, 'authenticated', 'authenticated', ${quote(u.email)}, ${quote(bcrypt.hashSync(u.password, salt))}, now(),
  '{"provider":"email","providers":["email"]}', '{}');
INSERT INTO auth.identities (id, provider, provider_id, user_id, identity_data)
VALUES ('00000000-0000-4000-8000-00000000000${i + 1}', 'email', ${quote(u.id)}, ${quote(u.id)},
  ${quote(JSON.stringify({ sub: u.id, email: u.email, email_verified: true }))});`,
    )
    .join('\n\n');
}

const HEADER = '-- GENERATED by fixtures/gen-seed.ts from fixtures/seed.json. Do not edit.\n\n';

export function generatedFiles(): Record<string, string> {
  const migration =
    '-- GENERATED: copy of fixtures/schema.pg.sql. Edit that file, then run `npm run seed`.\n\n' +
    readFileSync(here('./schema.pg.sql'), 'utf8');
  return {
    [here('../supabase/migrations/00000000000000_schema.sql')]: migration,
    [here('../supabase/seed.sql')]: HEADER + authUsersReference() + '\n\n' + inserts('reference'),
    [here('../targets/lite/supabase/migrations/00000000000000_schema.sql')]: migration,
    [here('../targets/lite/supabase/seed.sql')]: HEADER + authUsersLite() + '\n\n' + inserts('lite'),
  };
}

/** Row counts per table, to check that a seed really loaded. */
export function expectedCounts(data: Seed = seed): Record<string, number> {
  return Object.fromEntries(Object.entries(data.tables).map(([t, rows]) => [t, rows.length]));
}

if (isMain(import.meta.url)) {
  const check = process.argv.includes('--check');
  let stale = 0;
  for (const [path, body] of Object.entries(generatedFiles())) {
    let current = '';
    try {
      current = readFileSync(path, 'utf8');
    } catch {}
    if (current === body) continue;
    if (check) {
      console.error(`stale: ${path}`);
      stale++;
    } else {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, body);
      console.log(`wrote ${path}`);
    }
  }
  if (stale) {
    console.error('Generated seed files are out of date. Run `npm run seed`.');
    process.exit(1);
  }
}
