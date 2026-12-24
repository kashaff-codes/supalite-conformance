import { defineCase } from '../src/defineCase.ts';
import { DOCS } from './_helpers.ts';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { CaseContext } from '../src/defineCase.ts';

// Upgrade check: data Postgres rejects. If Lite stores it, an app that upgrades to
// Supabase (`lite upgrade`) cannot move those rows without fixing them first.
// Each case writes the value and reads it back; Postgres refuses the write.

const cleanup = (sb: SupabaseClient, ctx: CaseContext) => sb.from('scratch').delete().like('label', `${ctx.runId}-up%`);

function writeAndRead(row: Record<string, unknown>, column: string) {
  return async (sb: SupabaseClient, ctx: CaseContext) => {
    const label = `${ctx.runId}-up-${column}`;
    const ins = await sb.from('scratch').insert({ label, ...row });
    if (ins.error) return ins;
    return sb.from('scratch').select(column).eq('label', label);
  };
}

defineCase({
  id: 'upgrade.text-in-integer-column',
  category: 'upgrade',
  rootCause: 'error-codes-not-mapped',
  why: 'Postgres rejects "abc" for an integer column (22P02). SQLite type affinity would store it.',
  docs: DOCS.pgErrors,
  run: writeAndRead({ qty: 'abc' }, 'qty'),
  teardown: cleanup,
});

defineCase({
  id: 'upgrade.impossible-date',
  category: 'upgrade',
  rootCause: 'impossible-dates-accepted',
  why: 'Postgres rejects "2024-02-30" (22008). Stored anyway, it blocks the move to Supabase.',
  docs: DOCS.pgErrors,
  run: writeAndRead({ due: '2024-02-30' }, 'due'),
  teardown: cleanup,
});

defineCase({
  id: 'upgrade.varchar-overflow',
  category: 'upgrade',
  rootCause: 'error-codes-not-mapped',
  why: 'Postgres rejects a value longer than VARCHAR(5) (22001). SQLite ignores the length.',
  docs: DOCS.pgErrors,
  run: writeAndRead({ code: 'TOO-LONG' }, 'code'),
  teardown: cleanup,
});

defineCase({
  id: 'upgrade.boolean-from-text',
  category: 'upgrade',
  rootCause: 'no-input-type-validation',
  why: 'Postgres parses "yes" into boolean true; SQLite stores the string "yes" in a BOOLEAN column.',
  docs: DOCS.types,
  run: writeAndRead({ done: 'yes' }, 'done'),
  teardown: cleanup,
});
