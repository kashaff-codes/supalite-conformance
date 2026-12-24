/**
 * results.json → static HTML report (one self-contained file, no external assets).
 *
 *   npm run report                     results/results.json → site/index.html
 *   npm run report -- in.json outdir
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { SEVERITY } from '../classify.ts';
import { caseCalls } from './calls.ts';

const root = (p: string) => fileURLToPath(new URL(`../../${p}`, import.meta.url));
const input = process.argv[2] ?? root('results/results.json');
const outDir = process.argv[3] ?? root('site');

const results = JSON.parse(readFileSync(input, 'utf8'));
// Lite CLI checks (npm run cli-checks), shown as their own section when present.
const cliChecks = root('results/cli-checks.json');
if (existsSync(cliChecks)) results.cliChecks = JSON.parse(readFileSync(cliChecks, 'utf8'));
// lite upgrade checks (npm run upgrade-check), likewise.
const upgradeChecks = root('results/upgrade-checks.json');
if (existsSync(upgradeChecks)) results.upgradeChecks = JSON.parse(readFileSync(upgradeChecks, 'utf8'));
// The same cases on Lite's PGlite and Postgres drivers (CI writes results/backends/<driver>/).
results.backends = ['pglite', 'postgres']
  .map((driver) => ({ driver, file: root(`results/backends/${driver}/results.json`) }))
  .filter((b) => existsSync(b.file))
  .map(({ driver, file }) => {
    const r = JSON.parse(readFileSync(file, 'utf8'));
    return {
      driver,
      totals: r.totals,
      total: r.cases.length,
      failing: r.cases
        .filter((c: { verdict: string }) => c.verdict !== 'pass')
        .map((c: { id: string; verdict: string; differences?: unknown[] }) => ({ id: c.id, verdict: c.verdict, first: c.differences?.[0] ?? null })),
    };
  });
// Each case's call as written in cases/*.ts (results.json predates this, so it is joined here).
const calls = caseCalls(root('cases'));
for (const c of results.cases) if (calls[c.id] && !c.call) c.call = calls[c.id];
const template = readFileSync(fileURLToPath(new URL('./template.html', import.meta.url)), 'utf8');

// Safe to embed in <script type="application/json">.
const embed = (v: unknown) => JSON.stringify(v).replace(/</g, '\\u003c');

const html = template
  .replace('/*__RESULTS__*/', () => embed(results))
  .replace('/*__SEVERITY__*/', () => embed(SEVERITY))
  .replace('/*__REPO__*/', () => embed(process.env.GITHUB_REPOSITORY ?? 'kashaff-codes/supalite-conformance'));

mkdirSync(outDir, { recursive: true });
writeFileSync(`${outDir}/index.html`, html);
copyFileSync(input, `${outDir}/results.json`);
console.log(`wrote ${outDir}/index.html`);
