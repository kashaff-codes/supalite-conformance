/**
 * Starts the TARGET: the official Supabase Lite (@supabase/lite, pinned in package.json)
 * on SQLite, with the same migration and seed as the reference, on port 54400.
 *
 *   npm run lite
 *
 * Steps: `lite db reset --hard` (fresh database file, migration, seed), then
 * `lite start --no-admin`, then a check that the seed really loaded. That check exists
 * because `lite db reset` prints "Database reset." even when the seed was rolled back
 * (docs/lite-findings.md, CLI-2); without it every case would run against empty tables.
 *
 * Telemetry is switched off (--no-telemetry, LITE_TELEMETRY=0, DO_NOT_TRACK=1).
 */
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createClient } from '@supabase/supabase-js';
import { LITE_PORT, LITE_PUBLISHABLE_KEY } from './config.ts';
import { expectedCounts, seed } from '../fixtures/gen-seed.ts';
import { isMain } from '../src/isMain.ts';

const defaultProjectDir = fileURLToPath(new URL('./lite/', import.meta.url));
const liteCli = fileURLToPath(new URL('../node_modules/@supabase/lite/dist/cli/index.js', import.meta.url));
export const LITE_SECRET_KEY = 'sb_secret_conformance_kit_local_only';
export const liteEnv = { ...process.env, LITE_TELEMETRY: '0', DO_NOT_TRACK: '1' };
export { liteCli };
const env = liteEnv;

export function liteVersion(): string {
  const pkg = fileURLToPath(new URL('../node_modules/@supabase/lite/package.json', import.meta.url));
  return JSON.parse(readFileSync(pkg, 'utf8')).version;
}

function resetDatabase(projectDir: string): void {
  const r = spawnSync(process.execPath, [liteCli, '--no-telemetry', 'db', 'reset', '--hard'], {
    cwd: projectDir,
    env,
    encoding: 'utf8',
  });
  const out = `${r.stdout}${r.stderr}`;
  if (r.status !== 0) throw new Error(`lite db reset failed:\n${out}`);
  // Lite reports success even when the seed was rolled back, so look for its warning too.
  const warning = /Seed (warning|failed)[^\n]*/i.exec(out);
  if (warning) throw new Error(`lite db reset loaded the migration but not the seed: ${warning[0]}`);
}

async function waitForServer(url: string, ms = 30_000): Promise<void> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    try {
      if ((await fetch(`${url}/health`)).ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Lite did not answer on ${url}/health within ${ms / 1000}s`);
}

/** Every table has the seeded row count and every seeded user can sign in. */
async function checkSeed(url: string): Promise<void> {
  const admin = createClient(url, LITE_SECRET_KEY, { auth: { persistSession: false } });
  const problems: string[] = [];
  for (const [table, n] of Object.entries(expectedCounts())) {
    const { count, error } = await admin.from(table).select('*', { count: 'exact', head: true });
    if (error || count !== n) problems.push(`${table}: expected ${n} rows, got ${error ? error.message : count}`);
  }
  for (const u of seed.users) {
    const sb = createClient(url, LITE_PUBLISHABLE_KEY, { auth: { persistSession: false } });
    const { data, error } = await sb.auth.signInWithPassword({ email: u.email, password: u.password });
    if (error || data.user?.id !== u.id) problems.push(`user ${u.email}: ${error ? error.message : `id ${data.user?.id}`}`);
  }
  if (problems.length) throw new Error(`Lite started but the seed is not what the reference has:\n  ${problems.join('\n  ')}`);
}

/**
 * Resets and starts a Lite project. Defaults to targets/lite on LITE_PORT; the upgrade
 * check passes a copy of that project with its own port.
 */
export async function bootLite(opts: { projectDir?: string; port?: number } = {}) {
  const projectDir = opts.projectDir ?? defaultProjectDir;
  resetDatabase(projectDir);
  const child = spawn(process.execPath, [liteCli, '--no-telemetry', 'start', '--no-admin'], {
    cwd: projectDir,
    env,
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  const url = `http://127.0.0.1:${opts.port ?? LITE_PORT}`;
  const exited = new Promise<never>((_, reject) =>
    child.once('exit', (code) => reject(new Error(`lite start exited with code ${code}`))),
  );
  try {
    await Promise.race([waitForServer(url), exited]);
    await checkSeed(url);
  } catch (e) {
    child.kill();
    throw e;
  }
  return { child, url, key: LITE_PUBLISHABLE_KEY, version: liteVersion() };
}

if (isMain(import.meta.url)) {
  try {
    const { child, url, key, version } = await bootLite();
    console.log(`@supabase/lite ${version} on SQLite, listening on ${url} (seed checked)`);
    console.log(`TARGET_URL=${url}`);
    console.log(`TARGET_KEY=${key}`);
    for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => child.kill(sig));
    child.on('exit', (code) => process.exit(code ?? 0));
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  }
}
