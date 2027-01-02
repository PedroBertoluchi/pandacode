import { File, Paths } from 'expo-file-system';
import { useEffect } from 'react';
import { AppState } from 'react-native';
import { decodeDrafts, encodeDrafts, hydrateDrafts, useDrafts } from './draft.ts';
import { useConnect } from './index.ts';

const SAVE_MS = 300;
const RETRY_MS = 2000;
const MAX_RETRIES = 3;
const file = () => new File(Paths.document, 'drafts.json');
let timer: ReturnType<typeof setTimeout> | null = null;
let owner: string | null = null;
let loaded = false;
let reading: string | null = null;
let retries = 0;
let unsaved: Readonly<Record<string, string>> = {};

const accountId = () => {
  const { demo, account } = useConnect.getState();
  return demo ? null : account?.id ?? null;
};

export function flushDrafts(): void {
  if (timer) { clearTimeout(timer); timer = null; }
  const id = accountId();
  if (!id) return;
  if (id !== owner || !loaded) { void loadDrafts(); return; }
  try {
    const encoded = encodeDrafts(id, useDrafts.getState().text);
    const f = file();
    if (!encoded) { if (f.exists) f.delete(); return; }
    if (!f.exists) f.create();
    f.writeSync(encoded);
  } catch (error) {
    console.warn('Could not save drafts', error);
  }
}

function scheduleWrite(): void {
  if (!accountId()) return;
  if (timer) clearTimeout(timer);
  timer = setTimeout(flushDrafts, SAVE_MS);
}

export async function loadDrafts(): Promise<void> {
  const id = accountId();
  if (!id || id === reading || (id === owner && loaded)) return;
  reading = id;
  if (id !== owner) {
    const previous = owner;
    owner = id;
    loaded = false;
    retries = 0;
    unsaved = {};
    if (previous) useDrafts.setState({ text: {}, focus: {} });
  }
  try {
    const f = file();
    const stored = f.exists ? decodeDrafts(await f.text(), id) : {};
    if (accountId() !== id || loaded) return;
    hydrateDrafts(unsaved);
    if (stored) hydrateDrafts(stored);
    else f.delete();
    unsaved = {};
    loaded = true;
    flushDrafts();
  } catch (error) {
    console.warn('Could not load drafts', error);
    if (retries++ < MAX_RETRIES) setTimeout(() => void loadDrafts(), RETRY_MS);
  } finally {
    if (reading === id) reading = null;
  }
}

export function clearDrafts(): void {
  if (timer) { clearTimeout(timer); timer = null; }
  useDrafts.setState({ text: {}, focus: {} });
  if (useConnect.getState().demo) return;
  loaded = true;
  try {
    const f = file();
    if (f.exists) f.delete();
  } catch (error) {
    console.warn('Could not delete drafts', error);
  }
}

const removedDraft = (before: Readonly<Record<string, string>>, after: Readonly<Record<string, string>>) =>
  Object.entries(before).some(([key, value]) => after[key] !== value && !!value.trim() && !after[key]?.trim());

function releaseDrafts(fromDemo: boolean): void {
  if (!fromDemo) unsaved = useDrafts.getState().text;
  loaded = false;
  if (timer) { clearTimeout(timer); timer = null; }
  useDrafts.setState({ text: {}, focus: {} });
}

export function watchDrafts(): () => void {
  const unsubscribe = useDrafts.subscribe((state, prev) => {
    if (state.text === prev.text) return;
    if (removedDraft(prev.text, state.text)) flushDrafts();
    else scheduleWrite();
  });
  const unsubscribeAccount = useConnect.subscribe((state, prev) => {
    if (state.account === prev.account && state.demo === prev.demo) return;
    if (prev.account && !state.account) releaseDrafts(prev.demo);
    void loadDrafts();
  });
  const appState = AppState.addEventListener('change', next => {
    if (next === 'background' || next === 'inactive') flushDrafts();
    else if (next === 'active') void loadDrafts();
  });
  void loadDrafts();
  return () => {
    flushDrafts();
    unsubscribe();
    unsubscribeAccount();
    appState.remove();
  };
}

export function useDraftPersistence(): void {
  useEffect(watchDrafts, []);
}
