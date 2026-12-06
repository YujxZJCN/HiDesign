import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

function walkTsxFiles(dir: string, acc: string[] = []): string[] {
  if (!fs.existsSync(dir)) return acc;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.next' || entry.name === 'dist') {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkTsxFiles(full, acc);
    } else if (entry.isFile() && entry.name.endsWith('.tsx')) {
      acc.push(full);
    }
  }
  return acc;
}

function findSelectOpenTags(src: string): Array<{ tag: string; line: number }> {
  const results: Array<{ tag: string; line: number }> = [];
  const cleaned = src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
  let idx = 0;
  while (idx < cleaned.length) {
    const pos = cleaned.indexOf('<select', idx);
    if (pos < 0) break;
    const after = cleaned[pos + 7] || '';
    if (after && !/[\s>]/.test(after)) {
      idx = pos + 7;
      continue;
    }
    let cur = pos + 7;
    let braceDepth = 0;
    let quote: '"' | "'" | '`' | null = null;
    while (cur < cleaned.length) {
      const ch = cleaned[cur];
      if (quote) {
        if (ch === '\\') {
          cur += 2;
          continue;
        }
        if (ch === quote) quote = null;
      } else {
        if (ch === '"' || ch === "'" || ch === '`') quote = ch;
        else if (ch === '{') braceDepth += 1;
        else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
        else if (ch === '>' && braceDepth === 0) {
          cur += 1;
          break;
        }
      }
      cur += 1;
    }
    const line = cleaned.slice(0, pos).split('\n').length;
    results.push({ tag: cleaned.slice(pos, cur), line });
    idx = cur;
  }
  return results;
}

test('Every native <select> across apps and packages uses opacity-0 overlay to guarantee zero OS flush-right or duplicate arrows', () => {
  const roots = [
    path.resolve(process.cwd(), 'apps/web/src'),
    path.resolve(process.cwd(), 'apps/web/app'),
    path.resolve(process.cwd(), 'packages'),
  ];
  const files = roots.flatMap((r) => walkTsxFiles(r));
  const violations: string[] = [];
  let totalChecked = 0;

  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8');
    const rel = path.relative(process.cwd(), file);
    for (const { tag, line } of findSelectOpenTags(src)) {
      totalChecked += 1;
      if (!/\bopacity-0\b/.test(tag)) {
        violations.push(`${rel}:${line}`);
      }
    }
  }

  assert.ok(totalChecked >= 3, 'should scan at least StudioSelect and overlay selects');
  assert.deepEqual(
    violations,
    [],
    `Found visible native <select> without opacity-0 overlay (risks flush-right or duplicate OS arrow): ${violations.join(', ')}`
  );
});

test('StudioSelect renders a symmetric flex shell with Lucide ChevronDown and opacity-0 native select overlay', () => {
  const src = fs.readFileSync(
    path.resolve(process.cwd(), 'apps/web/src/components/od/StudioSelect.tsx'),
    'utf8'
  );
  assert.match(src, /ChevronDown/);
  assert.match(src, /opacity-0/);
  assert.match(src, /justify-between/);
  assert.match(src, /resolveSelectedOptionLabel/);
});
