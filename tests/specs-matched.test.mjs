import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { matchesGlob } from 'node:path';
import test from 'node:test';

test('every tests/*.spec.ts is matched by a Playwright configuration', () => {
  const config = readFileSync('playwright.config.ts', 'utf8');
  const fork = readFileSync('playwright.fork.config.ts', 'utf8');
  const forkList = fork.match(/testMatch:\s*\[([^\]]*)\]/)?.[1];
  assert.ok(forkList, 'testMatch array not found in playwright.fork.config.ts');
  const list = config.match(/testMatch:\s*\[([^\]]*)\]/)?.[1];
  assert.ok(list, 'testMatch array not found in playwright.config.ts');
  const perf = config.match(/perfSpecs\s*=[^[]*\[([^\]]*)\]/)?.[1] ?? '';
  const globs = [...`${list},${perf},${forkList}`.matchAll(/'([^']+)'/g)].map((m) => m[1]);
  const unmatched = readdirSync('tests')
    .filter((name) => name.endsWith('.spec.ts'))
    .filter((name) => !globs.some((glob) => matchesGlob(`tests/${name}`, glob)));
  assert.deepEqual(unmatched, [], 'add these specs to testMatch in the appropriate Playwright configuration');
});
