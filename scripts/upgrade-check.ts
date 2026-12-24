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
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { bootLite, liteCli, liteEnv, LITE_SECRET_KEY, liteVersion } from '../targets/lite-boot.ts';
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
  detail?: unknown;
}

/** Rows an app writes on Lite before upgrading. `app-feb30` is fixed before the real upgrade. */
const APP_ROWS: Row[] = [
  { label: 'app-offset', qty: 7, done: true, due: '2024-03-01', code: 'AB', at: '2024-03-10T15:30:00+05:00' },
  { label: 'app-utc', qty: 0, at: '2024-03-10T10:30:00Z' },
  { label: 'app-feb30', due: '2024-02-30' },
];

const client = (url: string, key: string) => createClient(url, key, { auth: { persistSession: false } });

function copyProject(): string {
  const dir = mkdtempSync(join(tmpdir(), 'lite-upgrade-'));
  cpSync(join(root, 'targets/lite/supabase'), join(dir, 'supabase'), {
    recursive: true,
    filter: (src) => !src.includes(`${join('supabase', '.temp')}`),
  });
  const cfg = join(dir, 'supabase/config.toml');
  writeFileSync(cfg, readFileSync(cfg, 'utf8').replace(/^port = 54400$/m, `port = ${UPGRADE_LITE_PORT}`));
  return dir;
}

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
function sameValue(a: unknown, b: unknown): 'same' | 'reformatted' | 'changed' {
  if (JSON.stringify(a) === JSON.stringify(b)) return 'same';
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

export async function runUpgradeChecks(opts: { keep?: boolean } = {}) {
  const checks: UpgradeCheck[] = [];
  const cli = supabaseCli();
  const projectDir = copyProject();
  const localDir = join(projectDir, 'upgraded');
  mkdirSync(localDir, { recursive: true });
  const lite = await bootLite({ projectDir, port: UPGRADE_LITE_PORT });
  let before!: Snapshot;
  let liteAnon: unknown, liteAlice: unknown;
  let guard!: ReturnType<typeof upgrade>;
  try {
    // 2. Write like an app: publishable key, one row per insert.
    const app = client(lite.url, LITE_PUBLISHABLE_KEY);
    for (const row of APP_ROWS) {
      const { error } = await app.from('scratch').insert(row);
      if (error) throw new Error(`Lite refused app row ${row.label}: ${error.message}`);
    }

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
    const signIn: string[] = [];
    for (const u of seed.users) {
      const { data, error } = await client(url, status.ANON_KEY).auth.signInWithPassword(u);
      if (error || data.user?.id !== u.id) signIn.push(`${u.email}: ${error ? error.message : `id ${data.user?.id}`}`);
    }
    checks.push({
      id: 'U-5',
      title: 'Users sign in with the same passwords',
      expected: 'Each user from Lite signs in with their password and keeps their id (sessions are not moved by a local upgrade).',
      observed: signIn.length ? signIn.join('; ') : `All ${seed.users.length} users signed in with their ids.`,
      pass: signIn.length === 0,
    });

    // U-6
    const maxId = Math.max(0, ...before!.scratch!.map((r) => Number(r.id)));
    const { data: inserted, error: insertError } = await admin.from('scratch').insert({ label: 'upgrade-new-row' }).select('id').single();
    if (!insertError) await admin.from('scratch').delete().eq('label', 'upgrade-new-row');
    checks.push({
      id: 'U-6',
      title: 'New rows get new ids',
      expected: `An insert without an id gets one above the migrated ids (UPGRADE.md: sequences are reset). Highest migrated id in scratch: ${maxId}.`,
      observed: insertError ? `Insert failed: ${insertError.code} ${insertError.message}` : `Got id ${inserted!.id}.`,
      pass: !insertError && Number(inserted!.id) > maxId,
    });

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
    const outDir = join(root, 'results/upgrade');
    const run = spawnSync(process.execPath, ['--import', 'tsx', join(root, 'src/runner.ts'), '--out', outDir], {
      cwd: root,
      env: { ...process.env, TARGET_URL: url, TARGET_KEY: status.ANON_KEY, TARGET_LABEL: 'Supabase after lite upgrade', RUN_ID: `up${Date.now().toString(36)}` },
      encoding: 'utf8',
      timeout: 10 * 60_000,
    });
    const resultsFile = join(outDir, 'results.json');
    if (run.status === 2 || !existsSync(resultsFile)) {
      checks.push({
        id: 'U-8',
        title: 'App answers after the upgrade match Supabase',
        expected: 'Every conformance case passes against the upgraded project.',
        observed: 'Not run: no reference (start Supabase and run `npm run env`).',
        pass: null,
      });
    } else {
      const r = JSON.parse(readFileSync(resultsFile, 'utf8'));
      const failing = (r.cases as { id: string; verdict: string }[]).filter((c) => c.verdict !== 'pass');
      checks.push({
        id: 'U-8',
        title: 'App answers after the upgrade match Supabase',
        expected: 'Every conformance case passes against the upgraded project, as it would on a project created on Supabase.',
        observed: failing.length
          ? `${r.totals.pass} of ${r.cases.length} pass; ${failing.map((c) => `${c.verdict} ${c.id}`).join(', ')}.`
          : `All ${r.cases.length} cases pass.`,
        pass: failing.length === 0,
        detail: { totals: r.totals, failing },
      });
    }
  } finally {
    if (!opts.keep) {
      const [cmd, ...args] = cli.split(/\s+/);
      spawnSync(cmd!, [...args, 'stop', '--workdir', localDir, '--no-backup'], { encoding: 'utf8', timeout: 120_000 });
    }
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
