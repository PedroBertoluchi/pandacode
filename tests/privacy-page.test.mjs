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

test('the privacy page and the README say where unsent text is kept and when the phone deletes it', () => {
  for (const path of ['website/src/pages/privacy.astro', 'README.md']) {
    const text = read(path).replace(/\s+/g, ' ');
    assert.match(text, /Unsaved text in board tasks, pull request descriptions, bots, recipes, schedules, workflows and queued message edits is saved the same way/, path);
    assert.match(text, /phone backup can include them\)\. Signing out deletes them; if the sign-in expires by itself, they stay until you sign in again/, path);
  }
});

test('every note about the automatic update check gives the interval the app uses', () => {
  for (const path of ['src/app-updates.ts', 'src-tauri/src/app_updates.rs', 'src-tauri/src/remote/methods/host_methods.rs', 'docs/remote-access.md']) {
    const text = read(path).replace(/\n\s*(\*|\/\/!|\/\/)?\s*/g, ' ');
    assert.match(text, /(every 15 minutes|15 minute check)/, path);
    assert.doesNotMatch(text, /every six hours|six-hourly/, path);
  }
});
