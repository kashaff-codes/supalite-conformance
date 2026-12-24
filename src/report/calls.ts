/**
 * Each case's supabase-js call, read from cases/*.ts as written, for the report.
 * `run: (sb) => sb.from('people')...` gives `sb.from('people')...`; a block body is kept whole.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';

export function caseCalls(casesDir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of readdirSync(casesDir).filter((f) => /\.ts$/.test(f) && !/\.test\.ts$/.test(f))) {
    const src = ts.createSourceFile(f, readFileSync(join(casesDir, f), 'utf8'), ts.ScriptTarget.Latest, true);
    const visit = (n: ts.Node): void => {
      if (ts.isCallExpression(n) && n.expression.getText(src) === 'defineCase' && n.arguments[0] && ts.isObjectLiteralExpression(n.arguments[0])) {
        const prop = (name: string) => n.arguments[0] && ts.isObjectLiteralExpression(n.arguments[0])
          ? n.arguments[0].properties.find((p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && p.name.getText(src) === name)
          : undefined;
        const id = prop('id')?.initializer;
        const run = prop('run')?.initializer;
        if (id && ts.isStringLiteralLike(id) && run && (ts.isArrowFunction(run) || ts.isFunctionExpression(run))) {
          out[id.text] = dedent(run.body.getText(src));
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(src);
  }
  return out;
}

function dedent(text: string): string {
  const lines = text.split('\n');
  const indents = lines.slice(1).filter((l) => l.trim()).map((l) => /^ */.exec(l)![0].length);
  // A block's closing brace sits at the original indent; a chained call's lines sit one step past it.
  const last = lines[lines.length - 1]!;
  const cut = !indents.length ? 0 : last.trim() === '}' ? /^ */.exec(last)![0].length : Math.min(...indents) - 2;
  return lines.map((l, i) => (i && cut > 0 ? l.slice(Math.min(cut, /^ */.exec(l)![0].length)) : l)).join('\n');
}
