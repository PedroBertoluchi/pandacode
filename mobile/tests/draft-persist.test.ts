/// <reference types="node" />
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test, { type TestContext } from 'node:test';
import {
  clearMatchingDraft,
  decodeDrafts,
  draftKey,
  encodeDrafts,
  hydrateDrafts,
  NEW_TASK_DRAFT,
  roomDraftKey,
  setDraft,
  useDrafts,
} from '../src/store/draft.ts';

const disk = { content: null as string | null, readFailures: 0, writeFailure: false };
let appStateChange: (next: string) => void = () => {};
(globalThis as any).draftDisk = {
  get exists() { return disk.content !== null; },
  create() { disk.content = ''; },
  delete() { disk.content = null; },
  writeSync(next: string) {
    if (disk.writeFailure) throw new Error('disk full');
    disk.content = next;
  },
  async text() {
    if (disk.readFailures > 0) { disk.readFailures--; throw new Error('read failed'); }
    return disk.content!;
  },
};
(globalThis as any).draftAppState = { addEventListener: (_: string, listener: (next: string) => void) => { appStateChange = listener; return { remove() {} }; } };
const stubs: Record<string, string> = {
  'expo-file-system': 'export const Paths = { document: "" }; export class File { constructor() { return globalThis.draftDisk; } }',
  'react-native': 'export const AppState = globalThis.draftAppState;',
  'expo-constants': 'export default {};',
};
registerHooks({
  resolve: (specifier, context, nextResolve) => (specifier in stubs ? { url: `stub:${specifier}`, shortCircuit: true } : nextResolve(specifier, context)),
  load: (url, context, nextLoad) => (url.startsWith('stub:') ? { format: 'module', shortCircuit: true, source: stubs[url.slice(5)] } : nextLoad(url, context)),
});
const { useConnect } = await import('../src/store/index.ts');

const flush = () => new Promise<void>(resolve => setImmediate(resolve));
const account = (id: string) => ({ id, login: id, avatarUrl: '' });
const signIn = async (id: string) => { useConnect.setState({ account: account(id) }); await flush(); };
const stored = (id: string, drafts: Record<string, string>) => JSON.stringify({ account: id, drafts });
let launches = 0;

async function launch(t: TestContext, content: string | null, id: string | null, readFailures = 0) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const warn = t.mock.method(console, 'warn', () => undefined);
  Object.assign(disk, { content, readFailures, writeFailure: false });
  useDrafts.setState({ text: {}, focus: {} });
  useConnect.setState({ account: id ? account(id) : null, demo: false });
  const persist: typeof import('../src/store/draft-persist.ts') = await import(`../src/store/draft-persist.ts?launch=${++launches}`);
  const stop = persist.watchDrafts();
  t.after(() => { stop(); disk.readFailures = 0; });
  await flush();
  return { persist, warn };
}

test('an expired token keeps the draft file for the same account to come back to', async t => {
  const file = stored('a', { [NEW_TASK_DRAFT]: 'From A' });
  await launch(t, file, null);
  assert.deepEqual(useDrafts.getState().text, {});
  appStateChange('background');
  assert.equal(disk.content, file);
  await signIn('a');
  assert.equal(useDrafts.getState().text[NEW_TASK_DRAFT], 'From A');
});

test('another account never sees the drafts, and clears the file before saving its own', async t => {
  await launch(t, stored('a', { [NEW_TASK_DRAFT]: 'From A' }), null);
  await signIn('b');
  assert.deepEqual(useDrafts.getState().text, {});
  assert.equal(disk.content, null);
  setDraft(NEW_TASK_DRAFT, 'From B');
  t.mock.timers.tick(300);
  assert.equal(disk.content, stored('b', { [NEW_TASK_DRAFT]: 'From B' }));
});

test('drafts in memory never follow a change of account', async t => {
  await launch(t, stored('a', { [NEW_TASK_DRAFT]: 'From A' }), 'a');
  await signIn('b');
  assert.deepEqual(useDrafts.getState().text, {});
  assert.equal(disk.content, null);
});

test('a file without an account is discarded', async t => {
  await launch(t, JSON.stringify({ [NEW_TASK_DRAFT]: 'Old format' }), 'a');
  assert.deepEqual(useDrafts.getState().text, {});
  assert.equal(disk.content, null);
});

test('a failed read is logged and retried, and never deletes or overwrites the file', async t => {
  const file = stored('a', { [NEW_TASK_DRAFT]: 'Saved' });
  const { warn } = await launch(t, file, 'a', 2);
  assert.equal(warn.mock.calls[0]?.arguments[0], 'Could not load drafts');
  setDraft(draftKey('mac', 's1'), 'Typed meanwhile');
  t.mock.timers.tick(300);
  assert.equal(disk.content, file);
  await flush();
  assert.equal(disk.content, file);
  t.mock.timers.tick(2000);
  await flush();
  assert.equal(useDrafts.getState().text[NEW_TASK_DRAFT], 'Saved');
  assert.equal(disk.content, stored('a', { [NEW_TASK_DRAFT]: 'Saved', [draftKey('mac', 's1')]: 'Typed meanwhile' }));
});

test('going to the background after a failed read keeps the file', async t => {
  const file = stored('a', { [NEW_TASK_DRAFT]: 'Saved' });
  await launch(t, file, 'a', 100);
  appStateChange('background');
  await flush();
  assert.equal(disk.content, file);
});

test('a failed write is logged', async t => {
  const { warn } = await launch(t, null, 'a');
  disk.writeFailure = true;
  setDraft(NEW_TASK_DRAFT, 'Text');
  t.mock.timers.tick(300);
  assert.equal(warn.mock.calls[0]?.arguments[0], 'Could not save drafts');
});

test('a sent draft leaves the file at once, while typing waits', async t => {
  await launch(t, null, 'a');
  setDraft(NEW_TASK_DRAFT, 'Send me');
  assert.equal(disk.content, null);
  setDraft(draftKey('mac', 's1'), 'Keep me');
  t.mock.timers.tick(300);
  clearMatchingDraft(NEW_TASK_DRAFT, 'Send me');
  assert.equal(disk.content, stored('a', { [draftKey('mac', 's1')]: 'Keep me' }));
});

test('leaving the demo keeps the file held for a signed-out account', async t => {
  const file = stored('a', { [NEW_TASK_DRAFT]: 'From A' });
  const { persist } = await launch(t, file, null);
  useConnect.setState({ demo: true, account: account('demo') });
  await flush();
  persist.clearDrafts();
  assert.equal(disk.content, file);
});

test('a read still running at sign-out brings nothing back', async t => {
  const { persist } = await launch(t, stored('a', { [NEW_TASK_DRAFT]: 'From A' }), 'a', 1);
  appStateChange('active');
  persist.clearDrafts();
  await flush();
  assert.deepEqual(useDrafts.getState().text, {});
  assert.equal(disk.content, null);
});

test('signing out deletes the file', async t => {
  const { persist } = await launch(t, stored('a', { [NEW_TASK_DRAFT]: 'From A' }), 'a');
  persist.clearDrafts();
  assert.equal(disk.content, null);
});

test('encodeDrafts and decodeDrafts round-trip non-empty drafts and drop blanks or malformed values', t => {
  const encoded = encodeDrafts('a', {
    [NEW_TASK_DRAFT]: 'Ship the fix',
    [draftKey('mac', 's1')]: 'Follow up',
    [roomDraftKey('mac', 'r1')]: 'Hello room',
    empty: '   \n  ',
  })!;
  const decoded = decodeDrafts(encoded, 'a');
  assert.deepEqual(decoded, {
    [NEW_TASK_DRAFT]: 'Ship the fix',
    [draftKey('mac', 's1')]: 'Follow up',
    [roomDraftKey('mac', 'r1')]: 'Hello room',
  });
  t.mock.method(console, 'warn', () => undefined);
  assert.equal(decodeDrafts(encoded, 'b'), null);
  assert.equal(decodeDrafts('not json', 'a'), null);
  assert.equal(decodeDrafts('[]', 'a'), null);
  assert.deepEqual(decodeDrafts(JSON.stringify({ account: 'a', drafts: { ok: 'kept', bad: 123, blank: '  ' } }), 'a'), { ok: 'kept' });
  assert.equal(encodeDrafts('a', { blank: ' ' }), null);
});

test('encodeDrafts gives the size budget to the most recent draft', () => {
  const encoded = encodeDrafts('a', { a: '123456', b: 'abcdef' }, 10)!;
  assert.deepEqual(decodeDrafts(encoded, 'a'), { b: 'abcdef' });
});

test('editing or restoring a draft makes it the most recent', () => {
  useDrafts.setState({ text: {} });
  setDraft('a', '123456');
  setDraft('b', 'abcdef');
  setDraft('a', '654321');
  assert.deepEqual(decodeDrafts(encodeDrafts('a', useDrafts.getState().text, 10)!, 'a'), { a: '654321' });
  hydrateDrafts({ b: 'stored', c: 'older' });
  assert.deepEqual(Object.keys(useDrafts.getState().text), ['c', 'b', 'a']);
});

test('hydrateDrafts restores saved drafts without overwriting text already typed in memory', () => {
  useDrafts.setState({ text: { [roomDraftKey('mac', 'r1')]: 'Typed now' } });
  hydrateDrafts({
    [NEW_TASK_DRAFT]: 'Restored new task',
    [roomDraftKey('mac', 'r1')]: 'Older stored text',
  });
  assert.equal(useDrafts.getState().text[NEW_TASK_DRAFT], 'Restored new task');
  assert.equal(useDrafts.getState().text[roomDraftKey('mac', 'r1')], 'Typed now');
});

test('clearMatchingDraft clears only when the draft still equals what was sent', () => {
  const key = roomDraftKey('mac', 'r2');
  setDraft(key, 'First message');
  assert.equal(clearMatchingDraft(key, 'Old message'), false);
  assert.equal(useDrafts.getState().text[key], 'First message');
  assert.equal(clearMatchingDraft(key, 'First message'), true);
  assert.equal(useDrafts.getState().text[key], '');
});
