/**
 * Tests `lite upgrade` end to end, the way Lite's UPGRADE.md describes its intended
 * fixture suite: run an app on Lite, upgrade to a local Supabase, then check the same
 * app against the upgraded project.
 *
 *   npm run upgrade-check            needs Docker (the upgrade starts a Supabase stack);
 *                                    U-8 also needs the reference from `npm run env`
 *   npm run upgrade-check -- --keep  leave the upgraded stack running afterwards
 *
 * Steps:
 *   1. Start a copy of targets/lite (same migration and seed) on its own port.
 *   2. Write rows through the API the way an app would, including a date Postgres rejects.
 *   3. Upgrade with that row still there: Lite must refuse before touching anything.
 *   4. Fix the row, record every row and what anon / a signed-in user can read.
 *   5. Stop Lite, run `lite upgrade --target local --force --no-migrate-sessions`.
 *   6. Compare: every row, sign-in with the same passwords, RLS, new ids, and all
 *      conformance cases against the upgraded project, with real Supabase as reference.
 *
 * Writes results/upgrade-checks.json. Written up in docs/lite-findings.md.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import postgres from 'postgres';
import { bootLite, liteCli, liteEnv, liteProjectCopy, LITE_SECRET_KEY, liteVersion } from '../targets/lite-boot.ts';
import { LITE_PUBLISHABLE_KEY } from '../targets/config.ts';
import { seed } from '../fixtures/gen-seed.ts';
import { isMain } from '../src/isMain.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const UPGRADE_LITE_PORT = 54410;
const TABLES = ['people', 'authors', 'posts', 'comments', 'notes', 'scratch'] as const;
type Row = Record<string, unknown>;
type Snapshot = Record<string, Row[]>;

export interface UpgradeCheck {
  id: string;
  title: string;
  /** What should happen, by Lite's own docs or by Postgres. */
  expected: string;
  /** What happened, in one or two lines. */
  observed: string;
  pass: boolean | null; // null: not run, because an earlier step failed
  /** When it fails: what that means, in a few words (shown in the report's summary). */
  finding?: string;
  /** Real but small: shown in its section, left out of the report's summary. */
  minor?: boolean;
  detail?: unknown;
}

/** Rows an app writes on Lite before upgrading. `app-feb30` is fixed before the real upgrade. */
const APP_ROWS: Row[] = [
  { label: 'app-offset', qty: 7, done: true, due: '2024-03-01', code: 'AB', at: '2024-03-10T15:30:00+05:00' },
  { label: 'app-utc', qty: 0, at: '2024-03-10T10:30:00Z' },
  { label: 'app-feb30', due: '2024-02-30' },
];

/** auth.users columns GoTrue scans into Go strings (NULL is an error there). */
const TOKEN_COLUMNS = [
  'confirmation_token', 'recovery_token', 'email_change_token_new', 'email_change',
  'email_change_token_current', 'phone_change', 'phone_change_token', 'reauthentication_token',
];

/** A user created the way an app creates one (auth.signUp on Lite), next to the seeded users. */
const APP_USER = { email: 'carol@example.com', password: 'carol-password-1' };

const client = (url: string, key: string) => createClient(url, key, { auth: { persistSession: false } });

/** The Supabase CLI the upgrade should drive: LITE_SUPABASE_CLI, else `supabase` on PATH, else the kit's pinned one. */
function supabaseCli(): string {
  if (process.env.LITE_SUPABASE_CLI) return process.env.LITE_SUPABASE_CLI;
  if (spawnSync('supabase', ['--version'], { encoding: 'utf8' }).status === 0) return 'supabase';
  return join(root, 'node_modules/.bin/supabase');
}

function cliVersion(cli: string): string {
  const [cmd, ...args] = cli.split(/\s+/);
  return (spawnSync(cmd!, [...args, '--version'], { encoding: 'utf8' }).stdout ?? '').trim() || '?';
}

function upgrade(projectDir: string, localDir: string, cli: string) {
  const started = Date.now();
  const r = spawnSync(
    process.execPath,
    [liteCli, '--no-telemetry', 'upgrade', '--target', 'local', '--local-dir', localDir, '--force', '--no-migrate-sessions'],
    { cwd: projectDir, env: { ...liteEnv, LITE_SUPABASE_CLI: cli }, encoding: 'utf8', timeout: 15 * 60_000 },
  );
  // eslint-disable-next-line no-control-regex
  const output = `${r.stdout ?? ''}${r.stderr ?? ''}`.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').trim();
  return { status: r.status, output, seconds: Math.round((Date.now() - started) / 1000) };
}

async function snapshot(sb: SupabaseClient): Promise<Snapshot> {
  const out: Snapshot = {};
  for (const t of TABLES) {
    const { data, error } = await sb.from(t).select('*').order('id');
    if (error) throw new Error(`reading ${t}: ${error.message}`);
    out[t] = data as Row[];
  }
  return out;
}

async function visibleNotes(url: string, key: string, user?: { email: string; password: string }) {
  const sb = client(url, key);
  if (user) {
    const { error } = await sb.auth.signInWithPassword(user);
    if (error) return `sign-in failed: ${error.message}`;
  }
  const { data, error } = await sb.from('notes').select('id').order('id');
  return error ? `error: ${error.message}` : (data as { id: number }[]).map((r) => r.id);
}

const TIMESTAMP = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/;

/** Same value after the upgrade? Timestamps are compared as instants; reprinting in UTC is not a change. */
const canonical = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(canonical) : v && typeof v === 'object'
    ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical((v as Row)[k])]))
    : v;

function sameValue(a: unknown, b: unknown): 'same' | 'reformatted' | 'changed' {
  if (JSON.stringify(a) === JSON.stringify(b)) return 'same';
  // jsonb keeps keys in its own order; the object is the same.
  if (a && b && typeof a === 'object' && typeof b === 'object' && JSON.stringify(canonical(a)) === JSON.stringify(canonical(b))) return 'reformatted';
  if (typeof a === 'string' && typeof b === 'string' && TIMESTAMP.test(a) && TIMESTAMP.test(b)) {
    return Date.parse(a) === Date.parse(b) ? 'reformatted' : 'changed';
  }
  if ((typeof a === 'number' || typeof a === 'string') && (typeof b === 'number' || typeof b === 'string')) {
    if (a !== '' && b !== '' && Number(a) === Number(b)) return 'reformatted';
  }
  return 'changed';
}

function compareRows(before: Snapshot, after: Snapshot) {
  const changed: { table: string; id: unknown; column: string; before: unknown; after: unknown }[] = [];
  const reformatted: typeof changed = [];
  const missing: { table: string; id: unknown }[] = [];
  const extra: { table: string; id: unknown }[] = [];
  for (const t of TABLES) {
    const afterById = new Map((after[t] ?? []).map((r) => [r.id, r]));
    const beforeIds = new Set((before[t] ?? []).map((r) => r.id));
    for (const row of before[t] ?? []) {
      const other = afterById.get(row.id);
      if (!other) {
        missing.push({ table: t, id: row.id });
        continue;
      }
      for (const col of new Set([...Object.keys(row), ...Object.keys(other)])) {
        const v = sameValue(row[col], other[col]);
        if (v !== 'same') (v === 'changed' ? changed : reformatted).push({ table: t, id: row.id, column: col, before: row[col], after: other[col] });
      }
    }
    for (const row of after[t] ?? []) if (!beforeIds.has(row.id)) extra.push({ table: t, id: row.id });
  }
  return { changed, reformatted, missing, extra };
}

/** `public.people: 0 rows` lines from the readiness report. */
function readinessCounts(output: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const m of output.matchAll(/^\s*public\.(\w+): (\d+) rows/gm)) out[m[1]!] = Number(m[2]);
  return out;
}

function statusEnv(cli: string, workdir: string): Record<string, string> {
  const [cmd, ...args] = cli.split(/\s+/);
  const r = spawnSync(cmd!, [...args, 'status', '--workdir', workdir, '-o', 'env'], { encoding: 'utf8' });
  return Object.fromEntries(
    `${r.stdout ?? ''}`
      .split(/\r?\n/)
      .map((l) => /^([A-Z_]+)="?(.*?)"?$/.exec(l.trim()))
      .filter((m): m is RegExpExecArray => !!m)
      .map((m) => [m[1]!, m[2]!]),
  );
}

const firstLines = (s: string, re: RegExp, n = 3) =>
  s.split('\n').map((l) => l.trim()).filter((l) => re.test(l)).slice(0, n).join(' / ');

/** Runs every conformance case with real Supabase (from .env) as reference and `url` as target. */
function runCases(id: string, title: string, url: string, key: string, out: string): UpgradeCheck {
  const outDir = join(root, 'results', out);
  const run = spawnSync(process.execPath, ['--import', 'tsx', join(root, 'src/runner.ts'), '--out', outDir], {
    cwd: root,
    env: { ...process.env, TARGET_URL: url, TARGET_KEY: key, TARGET_LABEL: 'Supabase after lite upgrade', RUN_ID: `${id.toLowerCase()}${Date.now().toString(36)}` },
    encoding: 'utf8',
    timeout: 10 * 60_000,
  });
  const expected = 'Every conformance case passes against the upgraded project, as it would on a project created on Supabase.';
  const file = join(outDir, 'results.json');
  if (run.status === 2 || !existsSync(file)) {
    return { id, title, expected, observed: 'Not run: no reference (start Supabase and run `npm run env`).', pass: null };
  }
  const r = JSON.parse(readFileSync(file, 'utf8'));
  const failing = (r.cases as { id: string; verdict: string }[]).filter((c) => c.verdict !== 'pass');
  return {
    id,
    title,
    expected,
    observed: failing.length ? `${r.totals.pass} of ${r.cases.length} pass; ${failing.map((c) => `${c.verdict} ${c.id}`).join(', ')}.` : `All ${r.cases.length} cases pass.`,
    pass: failing.length === 0,
    detail: { totals: r.totals, failing: failing.map((c) => c.id) },
  };
}

export async function runUpgradeChecks(opts: { keep?: boolean } = {}) {
  const checks: UpgradeCheck[] = [];
  const cli = supabaseCli();
  const projectDir = liteProjectCopy({ port: UPGRADE_LITE_PORT });
  const localDir = join(projectDir, 'upgraded');
  mkdirSync(localDir, { recursive: true });
  const lite = await bootLite({ projectDir, port: UPGRADE_LITE_PORT });
  let before!: Snapshot;
  let liteAnon: unknown, liteAlice: unknown;
  let guard!: ReturnType<typeof upgrade>;
  let appUserId = '';
  try {
    // 2. Write like an app: publishable key, one row per insert.
    const app = client(lite.url, LITE_PUBLISHABLE_KEY);
    for (const row of APP_ROWS) {
      const { error } = await app.from('scratch').insert(row);
      if (error) throw new Error(`Lite refused app row ${row.label}: ${error.message}`);
    }
    const { data: signedUp, error: signUpError } = await client(lite.url, LITE_PUBLISHABLE_KEY).auth.signUp(APP_USER);
    if (signUpError || !signedUp.user) throw new Error(`Lite refused signUp for ${APP_USER.email}: ${signUpError?.message}`);
    appUserId = signedUp.user.id;

    // 3. Upgrade with the impossible date still stored. The Supabase CLI is replaced by a
    //    guard that records any call, so nothing can start if Lite does not stop first.
    const marker = join(projectDir, 'guard-called');
    const guardScript = join(projectDir, 'guard.cjs');
    writeFileSync(guardScript, `require('fs').appendFileSync(${JSON.stringify(marker)}, process.argv.slice(2).join(' ') + '\\n'); process.exit(3);\n`);
    guard = upgrade(projectDir, join(projectDir, 'guarded'), `${process.execPath} ${guardScript}`);
    const touched = existsSync(marker);
    const named = /2024-02-30/.test(guard.output);
    checks.push({
      id: 'U-2',
      title: 'Upgrade refuses a value Postgres cannot store, before changing anything',
      expected: 'A stored date of 2024-02-30 stops the upgrade with a message naming it, before a Supabase project is created.',
      observed:
        guard.status !== 0 && !touched
          ? `Stopped before calling the Supabase CLI (exit ${guard.status})${named ? ', naming the row: ' + firstLines(guard.output, /out of range/, 1) : ''}.`
          : touched
            ? `Went on to call the Supabase CLI (${readFileSync(marker, 'utf8').trim().split('\n')[0]}).`
            : `Exited ${guard.status} without calling the Supabase CLI.`,
      pass: guard.status !== 0 && !touched,
    });

    // 4. Fix the row the way the error suggests, then record what the app sees.
    const { error: fixError } = await app.from('scratch').update({ due: '2024-02-29' }).eq('label', 'app-feb30');
    if (fixError) throw new Error(`could not fix app-feb30: ${fixError.message}`);
    before = await snapshot(client(lite.url, LITE_SECRET_KEY));
    liteAnon = await visibleNotes(lite.url, LITE_PUBLISHABLE_KEY);
    liteAlice = await visibleNotes(lite.url, LITE_PUBLISHABLE_KEY, seed.users[0]!);
  } finally {
    lite.child.kill();
    await new Promise((r) => (lite.child.exitCode !== null ? r(null) : lite.child.once('exit', r)));
  }

  // U-1 from the guarded run's readiness report (identical data apart from the fixed date).
  const reported = readinessCounts(guard.output);
  const wrong = TABLES.filter((t) => reported[t] !== before[t]!.length);
  checks.unshift({
    id: 'U-1',
    finding: 'the readiness report lists every app table as empty',
    minor: true,
    title: 'The readiness report shows how many rows each table will move',
    expected: 'Each public table is listed with its row count, as the auth tables are.',
    observed: wrong.length
      ? `Lists ${wrong.map((t) => `${t}: ${reported[t] ?? 'missing'} (has ${before[t]!.length})`).join(', ')}.`
      : 'Every table count matches.',
    pass: wrong.length === 0,
    detail: { reported, actual: Object.fromEntries(TABLES.map((t) => [t, before[t]!.length])) },
  });

  // 5. The real upgrade.
  const up = upgrade(projectDir, localDir, cli);
  checks.push({
    id: 'U-3',
    title: 'lite upgrade --target local completes',
    expected: 'Exit 0, with a local Supabase stack holding the schema, users and data.',
    observed: up.status === 0 ? `Completed in ${up.seconds}s.` : `Exit ${up.status} after ${up.seconds}s: ${firstLines(up.output, /error|fail|✗/i)}`,
    pass: up.status === 0,
    detail: { output: up.output.split('\n').slice(-40).join('\n') },
  });

  // The upgrade leaves its stack running, also when it fails part-way.
  const stopStack = () => {
    if (opts.keep) return;
    const [cmd, ...args] = cli.split(/\s+/);
    spawnSync(cmd!, [...args, 'stop', '--workdir', localDir, '--no-backup'], { encoding: 'utf8', timeout: 120_000 });
  };
  const notRun = (id: string, title: string, expected: string) =>
    checks.push({ id, title, expected, observed: 'Not run: the upgrade did not complete.', pass: null });
  const status = up.status === 0 ? statusEnv(cli, localDir) : {};
  if (!status.API_URL || !status.ANON_KEY || !status.SERVICE_ROLE_KEY) {
    if (up.status === 0) checks[checks.length - 1]!.observed += ' But `supabase status` reported no API URL and keys.';
    notRun('U-4', 'Every row arrives unchanged', '');
    notRun('U-5', 'Users sign in with the same passwords', '');
    notRun('U-6', 'New rows get new ids', '');
    notRun('U-7', 'Row-level security still applies', '');
    notRun('U-8', 'App answers after the upgrade match Supabase', '');
    notRun('U-9', 'App answers after those repairs', '');
    stopStack();
    return { checks, cli, upgrade: up };
  }
  const url = status.API_URL;
  const admin = client(url, status.SERVICE_ROLE_KEY);

  try {
    // U-4
    const after = await snapshot(admin);
    const cmp = compareRows(before!, after);
    const bad = cmp.changed.length + cmp.missing.length + cmp.extra.length;
    checks.push({
      id: 'U-4',
      title: 'Every row arrives unchanged',
      expected: 'Same rows and values; a timestamp may be printed in UTC but must be the same instant.',
      observed: bad
        ? [
            cmp.missing.length && `${cmp.missing.length} rows missing (${cmp.missing.slice(0, 3).map((m) => `${m.table} ${m.id}`).join(', ')})`,
            cmp.extra.length && `${cmp.extra.length} extra rows`,
            cmp.changed.length &&
              `${cmp.changed.length} values changed, e.g. ${cmp.changed
                .slice(0, 2)
                .map((c) => `${c.table}.${c.column} #${c.id}: ${JSON.stringify(c.before)} → ${JSON.stringify(c.after)}`)
                .join('; ')}`,
          ]
            .filter(Boolean)
            .join('; ') + '.'
        : `All ${TABLES.reduce((n, t) => n + before![t]!.length, 0)} rows match (${cmp.reformatted.length} values reprinted, same instant or number).`,
      pass: bad === 0,
      detail: cmp,
    });

    // U-5
    const users = [...seed.users.map((u) => ({ ...u, how: 'seeded' })), { ...APP_USER, id: appUserId, how: 'signUp on Lite' }];
    const trySignIn = async () => {
      const failed: string[] = [];
      for (const u of users) {
        const { data, error } = await client(url, status.ANON_KEY).auth.signInWithPassword({ email: u.email, password: u.password });
        if (error || data.user?.id !== u.id) failed.push(`${u.email} (${u.how}): ${error ? error.message : `id ${data.user?.id}`}`);
      }
      return failed;
    };
    const signIn = await trySignIn();
    const u5: UpgradeCheck = {
      id: 'U-5',
      finding: 'no user can sign in',
      title: 'Users sign in with the same passwords',
      expected: `Each user from Lite, seeded or created with signUp, signs in with their password and keeps their id (a local upgrade does not move sessions, so signing in again is expected).`,
      observed: signIn.length ? signIn.join('; ') + '.' : `All ${users.length} users signed in with their ids.`,
      pass: signIn.length === 0,
    };
    checks.push(u5);

    // U-6
    const maxId = Math.max(0, ...before!.scratch!.map((r) => Number(r.id)));
    const tryInsert = async () => {
      const { data, error } = await admin.from('scratch').insert({ label: 'upgrade-new-row' }).select('id').single();
      if (!error) await admin.from('scratch').delete().eq('label', 'upgrade-new-row');
      return { id: data ? Number((data as Row).id) : null, error };
    };
    const ins = await tryInsert();
    const u6: UpgradeCheck = {
      id: 'U-6',
      finding: 'the first inserts fail with duplicate ids',
      title: 'New rows get new ids',
      expected: `An insert without an id gets one above the migrated ids (UPGRADE.md: sequences are reset after the data). Highest migrated id in scratch: ${maxId}.`,
      observed: ins.error ? `Insert failed: ${ins.error.code} ${ins.error.message}.` : `Got id ${ins.id}.`,
      pass: !ins.error && ins.id! > maxId,
    };
    checks.push(u6);

    // U-7
    const anon = await visibleNotes(url, status.ANON_KEY);
    const alice = await visibleNotes(url, status.ANON_KEY, seed.users[0]!);
    const same = JSON.stringify(anon) === JSON.stringify(liteAnon) && JSON.stringify(alice) === JSON.stringify(liteAlice);
    checks.push({
      id: 'U-7',
      title: 'Row-level security still applies',
      expected: `notes visible to anon and to ${seed.users[0]!.email} are the same as on Lite before the upgrade.`,
      observed: `anon ${JSON.stringify(liteAnon)} → ${JSON.stringify(anon)}; ${seed.users[0]!.email} ${JSON.stringify(liteAlice)} → ${JSON.stringify(alice)}.`,
      pass: same,
    });

    // U-8: the conformance cases, reference = real Supabase, target = the upgraded project.
    checks.push(runCases('U-8', 'App answers after the upgrade match Supabase', url, status.ANON_KEY, 'upgrade'));

    // Diagnosis: apply the smallest repair for U-5 and U-6 directly in the upgraded
    // database, then try again. A repair that works confirms the cause.
    if (status.DB_URL && (u5.pass === false || u6.pass === false)) {
      const db = postgres(status.DB_URL, { max: 1, onnotice: () => {} });
      try {
        if (u5.pass === false) {
          const rows = await db`select email, instance_id::text as instance_id from auth.users order by email`;
          const nullIds = rows.filter((r) => r.instance_id === null).length;
          await db`update auth.users set instance_id = '00000000-0000-0000-0000-000000000000' where instance_id is null`;
          const again = await trySignIn();
          u5.observed += ` auth.users.instance_id is NULL for ${nullIds} of ${rows.length} users (GoTrue looks users up by instance_id = 00000000-0000-0000-0000-000000000000). After setting it: ${again.length ? again.join('; ') : `all ${users.length} sign in`}.`;
          let third: string[] | undefined;
          let nullTokens: Row[] = [];
          if (again.length) {
            // GoTrue reads these token columns as plain strings, so NULL fails the query.
            const present = (await db`select column_name from information_schema.columns
              where table_schema = 'auth' and table_name = 'users' and column_name in ${db(TOKEN_COLUMNS)}`).map((r) => r.column_name as string);
            nullTokens = (await db.unsafe(
              `select email, ${present.map((c) => `(${c} is null) as "${c}"`).join(', ')} from auth.users where instance_id is not null order by email`,
            )) as Row[];
            await db.unsafe(`update auth.users set ${present.map((c) => `${c} = coalesce(${c}, '')`).join(', ')}`);
            third = await trySignIn();
            const cols = present.filter((c) => nullTokens.some((r) => r[c] === true));
            u5.observed += ` NULL in ${cols.join(', ')} for users from Lite. After setting those to '': ${third.length ? third.join('; ') : `all ${users.length} sign in`}.`;
          }
          u5.detail = { users: rows, afterInstanceId: again, nullTokens, afterTokens: third };
        }
        if (u6.pass === false) {
          const cols = await db`select table_name, column_name from information_schema.columns
            where table_schema = 'public' and is_identity = 'YES' order by table_name`;
          for (const c of cols) {
            await db.unsafe(`select setval(pg_get_serial_sequence('public.${c.table_name}', '${c.column_name}'), coalesce((select max("${c.column_name}") from public."${c.table_name}"), 1))`);
          }
          const again = await tryInsert();
          u6.observed += ` The ${cols.length} id columns are identity columns (generated by default as identity), which Lite does not reset. After setval on them: ${again.error ? `still fails: ${again.error.message}` : `insert gets id ${again.id}`}.`;
          u6.detail = { identityColumns: cols, afterRepair: again };
        }
      } finally {
        await db.end();
      }
      checks.push(runCases('U-9', 'App answers after those repairs', url, status.ANON_KEY, 'upgrade-repaired'));
    } else {
      checks.push({ id: 'U-9', title: 'App answers after those repairs', expected: '', observed: 'Not needed: sign-in and new ids worked.', pass: null });
    }
  } finally {
    stopStack();
  }
  return { checks, cli, upgrade: up };
}

if (isMain(import.meta.url)) {
  const keep = process.argv.includes('--keep');
  const { checks, cli } = await runUpgradeChecks({ keep });
  const version = liteVersion();
  for (const c of checks) console.log(`${c.pass === null ? 'SKIP' : c.pass ? 'PASS' : 'FAIL'}  ${c.id}  ${c.title}\n      ${c.observed}`);
  mkdirSync(join(root, 'results'), { recursive: true });
  writeFileSync(
    join(root, 'results/upgrade-checks.json'),
    JSON.stringify({ liteVersion: version, supabaseCli: cliVersion(cli), generatedAt: new Date().toISOString(), checks }, null, 2) + '\n',
  );
  const failed = checks.filter((c) => c.pass === false).length;
  console.log(`${failed} of ${checks.length} upgrade checks found a problem (@supabase/lite ${version}, Supabase CLI ${cliVersion(cli)})`);
}
