import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';

// The pure parts of the updater: modes, when a downloaded update may restart the app, and what About says.
const { readyToRestart, restartNow, downloadsOnItsOwn, parseUpdateMode, updatePrompt, describeUpdate, CHECK_EVERY, IDLE_BEFORE_RESTART, MAX_WAIT_FOR_AGENTS, AWAY_BEFORE_RESTART_OVER_AGENTS } = await import('../src/app-updates-policy.ts');

async function desktop(t, candidate = null, call = async () => false, busy = () => false) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1_000_000 });
  const globals = {
    window: { setTimeout, clearTimeout, setInterval: t.mock.fn(setInterval), clearInterval },
    localStorage: { getItem: () => null, setItem() {} },
    addEventListener(name, listener) { if (name === "keydown") window.input = listener; }, candidate, updaterCall: call,
  };
  for (const [key, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => { if (original) Object.defineProperty(globalThis, key, original); else delete globalThis[key]; });
  }
  const stubs = {
    './bridge': 'export const nativeDesktop = true, preview = false, call = (...args) => globalThis.updaterCall(...args);',
    '@tauri-apps/api/app': 'export const getVersion = async () => "1";',
    '@tauri-apps/api/core': 'export class Channel {}',
    './project-links': 'export const PROJECT_LINKS = {};',
    '@tauri-apps/plugin-updater': 'export const check = async () => globalThis.candidate;',
  };
  const hooks = registerHooks({
    resolve(name, context, next) {
      if (context.parentURL?.endsWith('/src/app-updates.ts')) {
        if (Object.hasOwn(stubs, name)) return { url: `data:text/javascript,${encodeURIComponent(stubs[name])}`, shortCircuit: true };
        if (name.startsWith('./')) return next(`${name}.ts`, context);
      }
      return next(name, context);
    },
  });
  t.after(() => hooks.deregister());
  const { startAppUpdates } = await import('../src/app-updates.ts');
  return startAppUpdates({ busy, notify: () => assert.fail('unexpected notification') });
}

// The fork remembers running tasks before asking the app to install, one native call more than upstream.
const flush = () => new Promise(resolve => setImmediate(resolve));

test('a phone claim leaves the desktop ready for the next regular retry', async t => {
  let phone = true, installs = 0, attempts = 0, downloads = 0;
  const candidate = { rid: 7, version: '2', async download() {}, async install() { installs++; } };
  const updates = await desktop(t, candidate, async (command, args) => {
    if (command === 'app_update_install_supported') return true;
    if (command === 'app_update_download') { downloads++; assert.equal(args.rid, 7); return 8; }
    if (command === 'app_update_install') {
      assert.equal(args.rid, 8);
      attempts++;
      if (phone) return false;
      installs++;
      return true;
    }
  });
  await updates.check();
  assert.equal(updates.state.kind, 'ready');
  await Promise.all([updates.restart(), updates.restart()]);
  assert.equal(installs, 0);
  assert.equal(updates.state.kind, 'ready');
  t.mock.timers.tick(29_999);
  assert.equal(attempts, 1);
  phone = false;
  t.mock.timers.tick(1);
  await flush();
  assert.deepEqual([attempts, installs, downloads], [2, 1, 1]);
  assert.equal(updates.state.kind, 'installing');
});

test('refused automatic installs still wait for idle after new input', async t => {
  let attempts = 0;
  const updates = await desktop(t, { rid: 1, version: '2' }, async command => {
    if (command === 'app_update_install_supported') return true;
    if (command === 'app_update_download') return 2;
    if (command === 'app_update_install') { attempts++; return false; }
  });
  await updates.check();
  t.mock.timers.tick(IDLE_BEFORE_RESTART + 30_000);
  await flush();
  assert.equal(attempts, 1);
  assert.equal(updates.state.kind, 'ready');
  t.mock.timers.tick(29_999);
  window.input();
  t.mock.timers.tick(1);
  await flush();
  assert.equal(attempts, 1);
});

/** A ready update held by a running agent, with `idle` answering the computer's idle time. */
async function heldByAgents(t, idle) {
  const seen = { installs: 0, idleReads: 0 };
  const updates = await desktop(t, { rid: 1, version: '2' }, async command => {
    if (command === 'app_update_install_supported') return true;
    if (command === 'app_update_download') return 2;
    if (command === 'app_update_user_idle') { seen.idleReads++; return idle(); }
    if (command === 'app_update_install') { seen.installs++; return false; }
  }, () => true);
  await updates.check();
  assert.equal(updates.state.kind, 'ready');
  return { updates, seen };
}

test('an update held by agents waits for the user to leave the computer, not just this window', async t => {
  let away = IDLE_BEFORE_RESTART;
  const { seen } = await heldByAgents(t, () => away);
  t.mock.timers.tick(MAX_WAIT_FOR_AGENTS - 30_000);
  await flush();
  assert.deepEqual(seen, { installs: 0, idleReads: 0 });
  t.mock.timers.tick(30_000);
  await flush();
  assert.deepEqual(seen, { installs: 0, idleReads: 1 });
  away = AWAY_BEFORE_RESTART_OVER_AGENTS;
  t.mock.timers.tick(30_000);
  await flush();
  assert.deepEqual(seen, { installs: 1, idleReads: 2 });
});

test('an unreadable idle time never restarts over agents', async t => {
  t.mock.method(console, 'warn', () => {});
  const { seen } = await heldByAgents(t, () => { throw new Error('no answer'); });
  t.mock.timers.tick(MAX_WAIT_FOR_AGENTS);
  await flush();
  assert.ok(seen.idleReads > 0);
  assert.equal(seen.installs, 0);
});

test('without a system clock the window itself must go untouched for as long', async t => {
  const { seen } = await heldByAgents(t, () => null);
  t.mock.timers.tick(MAX_WAIT_FOR_AGENTS - 30_000);
  window.input();
  t.mock.timers.tick(30_000);
  await flush();
  assert.deepEqual(seen, { installs: 0, idleReads: 1 });
  t.mock.timers.tick(AWAY_BEFORE_RESTART_OVER_AGENTS - 30_000);
  await flush();
  assert.equal(seen.installs, 1);
});

test('Restart to update installs at once over running agents', async t => {
  const { updates, seen } = await heldByAgents(t, () => 0);
  await updates.restart();
  assert.deepEqual(seen, { installs: 1, idleReads: 0 });
});

test('the idle automatic updater sleeps between release checks', async t => {
  const updates = await desktop(t);
  assert.equal(updates.mode, 'automatic');
  assert.equal(window.setInterval.mock.callCount(), 0);
  t.mock.timers.tick(29_999);
  assert.equal(updates.state.kind, 'idle');
  t.mock.timers.tick(1);
  assert.equal(updates.state.kind, 'checking');
  await updates.check();
  const first = updates.state;
  assert.equal(first.kind, 'current');

  t.mock.timers.tick(CHECK_EVERY - 1);
  assert.equal(updates.state, first);
  t.mock.timers.tick(1);
  assert.equal(updates.state.kind, 'checking');
  await updates.check();
  assert.equal(updates.state.checkedAt, first.checkedAt + CHECK_EVERY);
  assert.equal(window.setInterval.mock.callCount(), 0);

  updates.setMode('off');
  const last = updates.state;
  t.mock.timers.tick(CHECK_EVERY);
  assert.equal(updates.state, last);
});

test('a downloaded update restarts only when no agent works and the user stepped away', () => {
  const now = 10_000_000;
  assert.equal(readyToRestart(false, now - IDLE_BEFORE_RESTART, now), true);
  assert.equal(readyToRestart(false, now - IDLE_BEFORE_RESTART + 1, now), false);
  assert.equal(readyToRestart(true, now - 60 * 60_000, now), false);
});

test('the old boolean preference keeps its behavior', () => {
  assert.equal(parseUpdateMode(null), 'automatic');
  assert.equal(parseUpdateMode('on'), 'automatic');
  assert.equal(parseUpdateMode('off'), 'off');
  assert.equal(parseUpdateMode('notify'), 'notify');
  assert.equal(parseUpdateMode('automatic'), 'automatic');
  assert.equal(parseUpdateMode('junk'), 'automatic');
});

test('only Automatic on an installable copy downloads by itself', () => {
  assert.equal(downloadsOnItsOwn('automatic', true), true);
  assert.equal(downloadsOnItsOwn('automatic', false), false);
  assert.equal(downloadsOnItsOwn('notify', true), false);
  assert.equal(downloadsOnItsOwn('off', true), false);
});

test('Notify me restarts only after Install and restart and never over a running agent; Automatic waits for agents, then restarts over them only with the user away', () => {
  const now = 10_000_000, idle = now - IDLE_BEFORE_RESTART, active = now;
  assert.equal(restartNow('notify', false, false, idle, now), false);
  assert.equal(restartNow('notify', true, false, active, now), true);
  assert.equal(restartNow('notify', true, true, idle, now), false);
  assert.equal(restartNow('automatic', false, false, idle, now), true);
  assert.equal(restartNow('automatic', false, false, active, now), false);
  assert.equal(restartNow('automatic', true, true, idle, now), true);
  const away = AWAY_BEFORE_RESTART_OVER_AGENTS, waited = now - MAX_WAIT_FOR_AGENTS;
  assert.equal(restartNow('automatic', false, true, idle, now, waited), false);
  assert.equal(restartNow('automatic', false, true, idle, now, waited, away - 1), false);
  assert.equal(restartNow('automatic', false, true, idle, now, waited, away), true);
  assert.equal(restartNow('automatic', false, true, idle, now, waited + 1, away), false);
  assert.equal(restartNow('automatic', false, false, idle, now, waited, 0), true);
  assert.equal(restartNow('notify', false, true, idle, now, waited, away), false);
  assert.equal(restartNow('off', false, false, idle, now), false);
});

test('the header prompt offers Install and restart / Later until dismissed', () => {
  const available = { kind: 'available', version: '0.3.40' };
  assert.deepEqual(updatePrompt(available, true, null), { label: 'Install and restart', title: 'PandaCode 0.3.40 is available. Installs when your agents are done.', later: true });
  assert.equal(updatePrompt(available, true, '0.3.40'), null);
  assert.ok(updatePrompt(available, true, '0.3.39'));
  assert.match(updatePrompt(available, false, null).title, /GitHub Releases/);
  assert.equal(updatePrompt({ kind: 'ready', version: '0.3.40' }, true, '0.3.40').label, 'Restart to update');
  assert.equal(updatePrompt({ kind: 'checking' }, true, null), null);
});

test('About explains each state in one line', () => {
  const now = Date.parse('2026-10-18T12:00:00Z');
  assert.equal(describeUpdate({ kind: 'current', checkedAt: now - 5 * 60_000 }, 'automatic', now), 'Up to date · checked 5m ago');
  assert.equal(describeUpdate({ kind: 'downloading', version: '0.3.1', percent: 42 }, 'automatic'), 'Downloading 0.3.1 · 42%');
  assert.equal(describeUpdate({ kind: 'ready', version: '0.3.1' }, 'automatic'), '0.3.1 is ready. Restarts when agents finish, or after 2 h if you’re away for 15 min.');
  assert.equal(describeUpdate({ kind: 'ready', version: '0.3.1' }, 'notify'), '0.3.1 is ready. Restart to finish.');
  assert.equal(describeUpdate({ kind: 'idle' }, 'off'), 'Automatic updates are off.');
  assert.equal(describeUpdate({ kind: 'idle' }, 'notify'), 'Checks GitHub Releases automatically.');
  assert.match(describeUpdate({ kind: 'available', version: '0.3.1' }, 'automatic', now, false), /installed by its package or a new AppImage/);
  assert.match(describeUpdate({ kind: 'error', message: 'offline' }, 'automatic'), /offline$/);
});


test('the setup suggestion says when an update may restart over agents', async () => {
  const { recommendations } = await import('../src/settings-recommendations.ts');
  assert.equal(recommendations({ updateMode: 'automatic' }).find(item => item.id === 'updates').why, 'Installs with no agent working, or after 2 h if you’re away.');
});

test('running tasks are remembered before the installer can exit the process (Windows exits inside install)', async () => {
  const source = await readFile(new URL('../src/app-updates.ts', import.meta.url), 'utf8');
  const remember = source.indexOf("call('prepare_update_restart')");
  assert.ok(remember > -1 && remember < source.indexOf("'app_update_install',"));
});
