/// <reference types="node" />
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

const files = new Map<string, string>();
const host = { files, secrets: new Map<string, string>(), expired: new Set<string>(), readFailures: 0, relay: null as any };
(globalThis as any).draftSession = host;

const stubs: Record<string, string> = {
  'expo-constants': `export default { expoConfig: { extra: { relayUrl: 'https://relay.test', githubClientId: 'id' } } };`,
  'expo-crypto': 'export const getRandomValues = a => globalThis.crypto.getRandomValues(a); export const randomUUID = () => globalThis.crypto.randomUUID();',
  'expo-secure-store': `
    const { secrets } = globalThis.draftSession;
    export const AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY = 1;
    export const getItemAsync = async name => secrets.get(name) ?? null;
    export const setItemAsync = async (name, value) => { secrets.set(name, value); };
    export const deleteItemAsync = async name => { secrets.delete(name); };`,
  'expo-file-system': `
    const host = globalThis.draftSession;
    export const Paths = { document: 'document', cache: 'cache' };
    export class Directory {
      exists = false;
      create() {}
      delete() {}
      list() { return []; }
    }
    export class File {
      constructor(...parts) { this.name = parts.filter(p => typeof p === 'string').join('/'); }
      get exists() { return host.files.has(this.name); }
      create() { host.files.set(this.name, ''); }
      delete() { host.files.delete(this.name); }
      writeSync(text) { host.files.set(this.name, text); }
      async write(text) { host.files.set(this.name, text); }
      async text() {
        if (this.name.endsWith('drafts.json') && host.readFailures > 0) { host.readFailures--; throw new Error('read failed'); }
        return host.files.get(this.name);
      }
    }`,
  'react-native': `
    export const AppState = { currentState: 'active', addEventListener: () => ({ remove() {} }) };
    export const Alert = { alert() {} };
    export const Platform = { OS: 'ios', select: o => o.ios ?? o.default };`,
  auth: `
    const host = globalThis.draftSession;
    export const SIGNED_OUT = 'signed out';
    export class SignedOut extends Error {}
    export const expired = token => host.expired.has(token);
    export const needsRefresh = () => false;
    export const finishSignIn = async code => ({ token: code.token, account: code.account, deviceId: 'phone' });
    export const deleteAccount = async () => ({ ok: true });
    export const listDevices = async () => [];`,
  socket: `
    export class RelaySocket {
      constructor(options) { globalThis.draftSession.relay = options; }
      open = false;
      start() {}
      stop() {}
      dispose() {}
      send() { return false; }
    }`,
};
registerHooks({
  resolve(specifier, context, nextResolve) {
    const fromClient = context.parentURL?.endsWith('/src/connect/client.ts');
    const name = fromClient && specifier === './auth.ts' ? 'auth' : fromClient && specifier === './socket.ts' ? 'socket' : specifier;
    return name in stubs ? { url: `stub:${name}`, shortCircuit: true } : nextResolve(specifier, context);
  },
  load: (url, context, nextLoad) => (url.startsWith('stub:') ? { format: 'module', shortCircuit: true, source: stubs[url.slice(5)] } : nextLoad(url, context)),
});

const { connect } = await import('../src/connect/client.ts');
const { useConnect } = await import('../src/store/index.ts');
const { NEW_TASK_DRAFT, setDraft, useDrafts } = await import('../src/store/draft.ts');
const { watchDrafts } = await import('../src/store/draft-persist.ts');

const FILE = 'document/drafts.json';
const stop = watchDrafts();
test.after(stop);

const until = async (done: () => boolean) => {
  for (let i = 0; i < 500 && !done(); i++) await new Promise(resolve => setTimeout(resolve, 2));
  assert.ok(done(), 'timed out');
};
let sessions = 0;

async function signIn(account: string): Promise<string> {
  const token = `token-${++sessions}`;
  await connect.signInFinish({ token, account: { id: account, login: account, avatarUrl: '' } } as never);
  await new Promise(resolve => setTimeout(resolve, 5));
  return token;
}

async function refused(token: string, { expired = false, revoked = false }) {
  if (expired) host.expired.add(token);
  host.relay.onRefused(token, revoked);
  await until(() => useConnect.getState().error !== null);
}

async function start(account: string): Promise<string> {
  if (useConnect.getState().account) await connect.signOut();
  files.clear();
  host.readFailures = 0;
  return signIn(account);
}

const draft = () => useDrafts.getState().text[NEW_TASK_DRAFT];

test('an expired session keeps what was typed, shows it to nobody, and gives it back to the same account', async () => {
  const token = await start('a');
  setDraft(NEW_TASK_DRAFT, 'Not saved yet');
  await refused(token, { expired: true });
  assert.equal(useConnect.getState().account, null);
  assert.deepEqual(useDrafts.getState().text, {});
  assert.deepEqual(JSON.parse(files.get(FILE)!), { account: 'a', drafts: { [NEW_TASK_DRAFT]: 'Not saved yet' } });
  await signIn('a');
  assert.equal(draft(), 'Not saved yet');
});

test('a session refused as revoked deletes the drafts even after it expired', async () => {
  const token = await start('a');
  setDraft(NEW_TASK_DRAFT, 'Gone');
  await refused(token, { expired: true, revoked: true });
  assert.equal(files.has(FILE), false);
  await signIn('a');
  assert.equal(draft(), undefined);
});

test('another account signing in after an expired session sees nothing', async () => {
  const token = await start('a');
  setDraft(NEW_TASK_DRAFT, 'From A');
  await refused(token, { expired: true });
  await signIn('b');
  assert.deepEqual(useDrafts.getState().text, {});
  assert.equal(files.has(FILE), false);
  await connect.signOut();
  await signIn('a');
  assert.equal(draft(), undefined);
});

test('text typed while the file could not be read survives an expired session', async () => {
  await start('a');
  await connect.signOut();
  files.set(FILE, JSON.stringify({ account: 'a', drafts: { old: 'Stored' } }));
  host.readFailures = 2;
  const token = await signIn('a');
  setDraft(NEW_TASK_DRAFT, 'Typed meanwhile');
  await refused(token, { expired: true });
  assert.deepEqual(useDrafts.getState().text, {});
  await signIn('a');
  assert.equal(draft(), 'Typed meanwhile');
  assert.equal(useDrafts.getState().text.old, 'Stored');
});

test('a revoked token that has not expired deletes the drafts', async () => {
  const token = await start('a');
  setDraft(NEW_TASK_DRAFT, 'Gone');
  await refused(token, { revoked: true });
  assert.equal(files.has(FILE), false);
  await signIn('a');
  assert.equal(draft(), undefined);
});

test('Sign out and account deletion delete the drafts', async () => {
  for (const leave of [() => connect.signOut(), () => connect.deleteAccount()]) {
    await start('a');
    setDraft(NEW_TASK_DRAFT, 'Gone');
    await leave();
    assert.equal(files.has(FILE), false);
    await signIn('a');
    assert.equal(draft(), undefined);
  }
});
