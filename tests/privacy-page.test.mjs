import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');

test('the privacy page says that database backups stay on the computer and when updates are checked', () => {
  const page = read('website/src/pages/privacy.astro');
  assert.match(page, /up to two backup copies of that database[^<]*never sent/);
  assert.match(page, /once the window has loaded and about every 15 minutes/);
  assert.match(page, /docs\/crash-recovery\.md#database-backups/);
  assert.match(read('docs/crash-recovery.md'), /^#+ Database backups$/m);
});
