/**
 * Where the two backends live. Everything comes from the environment so the kit
 * stays black-box: point TARGET_URL at any Supabase-compatible server and the
 * same cases run against it.
 *
 *   REFERENCE_URL / REFERENCE_KEY  real Supabase (`supabase start`, Postgres)
 *   TARGET_URL    / TARGET_KEY     the Lite implementation under test
 */
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Load .env (KEY=value lines) without a dependency. Real env vars win.
const envFile = fileURLToPath(new URL('../.env', import.meta.url));
if (existsSync(envFile)) {
  for (const line of readFileSync(envFile, 'utf8').split('\n')) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m && process.env[m[1]!] === undefined) process.env[m[1]!] = m[2]!.replace(/^["']|["']$/g, '');
  }
}

/** Port and key of the Lite target, fixed in targets/lite/supabase/config.toml. */
export const LITE_PORT = 54400;
export const LITE_PUBLISHABLE_KEY = 'sb_publishable_conformance_kit_local_only';

export interface Target {
  readonly name: 'reference' | 'target';
  readonly label: string;
  readonly url: string;
  readonly key: string;
}

export function loadTargets(): { reference: Target | null; target: Target } {
  const reference =
    process.env.REFERENCE_URL && process.env.REFERENCE_KEY
      ? {
          name: 'reference' as const,
          label: process.env.REFERENCE_LABEL ?? 'Supabase (Postgres)',
          url: process.env.REFERENCE_URL,
          key: process.env.REFERENCE_KEY,
        }
      : null;
  const target = {
    name: 'target' as const,
    label: process.env.TARGET_LABEL ?? 'Supabase Lite (@supabase/lite, SQLite)',
    url: process.env.TARGET_URL ?? `http://127.0.0.1:${LITE_PORT}`,
    key: process.env.TARGET_KEY ?? LITE_PUBLISHABLE_KEY,
  };
  return { reference, target };
}
