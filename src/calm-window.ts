import { onWindowFocus, windowFocused } from './window-focus.ts';

export const CALM_AFTER_MS = 120_000;

const listeners = new Set<(calm: boolean) => void>();
let used = 0;
let calm = false;
let timer: ReturnType<typeof setTimeout> | undefined;

function sync(): void {
  clearTimeout(timer);
  timer = undefined;
  const focused = windowFocused(), left = document.hasFocus() ? used + CALM_AFTER_MS - performance.now() : CALM_AFTER_MS;
  if (focused && left > 0) timer = setTimeout(sync, left + 1);
  const next = !focused || left <= 0;
  if (next === calm) return;
  calm = next;
  for (const listener of listeners) listener(calm);
}

export const windowCalm = (): boolean => calm;

export function onWindowCalm(listener: (calm: boolean) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function startCalmWindow(): void {
  const touched = (): void => { used = performance.now(); if (calm) sync(); };
  for (const type of ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart']) window.addEventListener(type, touched, { capture: true, passive: true });
  const focus = (): void => { used = performance.now(); sync(); };
  window.addEventListener('focus', focus);
  window.addEventListener('blur', () => setTimeout(sync, 0));
  onWindowFocus(focused => { if (focused) focus(); else sync(); });
  focus();
}
