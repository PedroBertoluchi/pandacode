// Each task's unsent composer text. Generative UI (chips, buttons, forms) fills it; the Composer
// reads and edits it and focuses the field when `focus` ticks. Nothing here sends. Also the pure
// keys for labelling steered prompts (kept here, free of native imports, so tests can run them).
import { create } from 'zustand';

type Drafts = { text: Record<string, string>; focus: Record<string, number>; submitting: boolean };

export const draftKey = (deviceId: string, sessionId: string) => `${deviceId}\u0000${sessionId}`;
export const roomDraftKey = (deviceId: string, roomId: string) => `room\u0000${deviceId}\u0000${roomId}`;

/** The New task sheet's prompt, so swiping the sheet away never loses it. */
export const NEW_TASK_DRAFT = 'new-task';
export const MAX_STORED_DRAFT_CHARS = 250_000;

export const useDrafts = create<Drafts>(() => ({ text: {}, focus: {}, submitting: false }));

export async function submitNewTask(submit: () => Promise<void>) {
  if (useDrafts.getState().submitting) return;
  useDrafts.setState({ submitting: true });
  try { await submit(); } finally { useDrafts.setState({ submitting: false }); }
}

export function clearMatchingDraft(key: string, prompt: string) {
  if ((useDrafts.getState().text[key] ?? '') !== prompt) return false;
  setDraft(key, '');
  return true;
}

export function clearSubmittedDraft(prompt: string) {
  return clearMatchingDraft(NEW_TASK_DRAFT, prompt);
}

export function encodeDrafts(text: Readonly<Record<string, string>>, maxChars = MAX_STORED_DRAFT_CHARS): string {
  const kept: Record<string, string> = {};
  let used = 0;
  for (const [key, value] of Object.entries(text)) {
    if (!key || typeof value !== 'string' || !value.trim()) continue;
    const cost = key.length + value.length;
    if (used + cost > maxChars) continue;
    kept[key] = value;
    used += cost;
  }
  return JSON.stringify(kept);
}

export function decodeDrafts(raw: string | null): Record<string, string> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (key && typeof value === 'string' && value.trim()) out[key] = value;
    }
    return out;
  } catch { return {}; }
}

/** Merges persisted drafts without overwriting anything already typed in this launch. */
export function hydrateDrafts(stored: Readonly<Record<string, string>>): void {
  if (!Object.keys(stored).length) return;
  useDrafts.setState(s => {
    const next: Record<string, string> = { ...stored };
    for (const [key, value] of Object.entries(s.text)) next[key] = value;
    return { text: next };
  });
}

export type SendMode = 'queue' | 'steer';
export function sendActions(choice: SendMode, canSteer: boolean) {
  const steer = canSteer && choice === 'steer';
  return { tap: steer ? 'steer' : 'send', hold: canSteer ? (steer ? 'send' : 'steer') : undefined } as const;
}

/** Adds `text` after what is already typed, as the desktop's fillComposer does. */
export const appendDraft = (current: string, text: string) => (current.trimEnd() ? `${current.trimEnd()}\n\n${text}` : text);

export function setDraft(key: string, text: string): void {
  useDrafts.setState(s => ({ text: { ...s.text, [key]: text } }));
}

/** Puts a prompt in the task's composer for the user to review, and focuses it. */
export function fillDraft(key: string, text: string): void {
  useDrafts.setState(s => ({ text: { ...s.text, [key]: appendDraft(s.text[key] ?? '', text) }, focus: { ...s.focus, [key]: (s.focus[key] ?? 0) + 1 } }));
}

/** Puts back the text of a failed send, unless something was typed while it was in flight. */
export function restoreDraft(key: string, text: string): void {
  useDrafts.setState(s => (s.text[key]?.trim() ? s : { text: { ...s.text, [key]: text } }));
}

export const steerKey = (taskKey: string, text: string) => `${taskKey}\u0000${text.trim()}`;

/** When this message was steered: same task and text, created at or after the steer. Else undefined. */
export function steeredAt(steers: Readonly<Record<string, number>>, taskKey: string, text: string, createdAt: number): number | undefined {
  const at = steers[steerKey(taskKey, text)];
  return at !== undefined && createdAt >= at ? at : undefined;
}
