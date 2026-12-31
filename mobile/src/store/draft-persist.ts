import { File, Paths } from 'expo-file-system';
import { useEffect } from 'react';
import { AppState } from 'react-native';
import { decodeDrafts, encodeDrafts, hydrateDrafts, useDrafts } from './draft.ts';
import { useConnect } from './index.ts';

const SAVE_MS = 300;
const file = () => new File(Paths.document, 'drafts.json');
let timer: ReturnType<typeof setTimeout> | null = null;
let loaded = false;

const demo = () => useConnect.getState().demo;

function writeNow(): void {
  if (timer) { clearTimeout(timer); timer = null; }
  if (!loaded || demo()) return;
  try {
    const encoded = encodeDrafts(useDrafts.getState().text);
    const f = file();
    if (encoded === '{}') { if (f.exists) f.delete(); return; }
    if (!f.exists) f.create();
    f.write(encoded);
  } catch { /* rewritten on the next edit or background transition */ }
}

function scheduleWrite(): void {
  if (!loaded || demo()) return;
  if (timer) clearTimeout(timer);
  timer = setTimeout(writeNow, SAVE_MS);
}

export async function loadDrafts(): Promise<void> {
  if (demo()) { loaded = true; return; }
  try {
    const f = file();
    if (f.exists) hydrateDrafts(decodeDrafts(await f.text()));
  } catch { /* start empty if unreadable */ }
  loaded = true;
  if (encodeDrafts(useDrafts.getState().text) !== '{}') scheduleWrite();
}

export function clearDrafts(): void {
  if (timer) { clearTimeout(timer); timer = null; }
  useDrafts.setState({ text: {}, focus: {} });
  try {
    const f = file();
    if (f.exists) f.delete();
  } catch { /* nothing to delete */ }
}

export function useDraftPersistence(): void {
  useEffect(() => {
    const unsubscribe = useDrafts.subscribe((state, prev) => {
      if (state.text !== prev.text) scheduleWrite();
    });
    const appState = AppState.addEventListener('change', next => {
      if (next === 'background' || next === 'inactive') writeNow();
    });
    return () => {
      writeNow();
      unsubscribe();
      appState.remove();
    };
  }, []);
}
