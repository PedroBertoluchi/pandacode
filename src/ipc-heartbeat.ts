import { call, nativeDesktop } from './bridge';
import { BEAT_EVERY, BEAT_TIMEOUT, shouldReload } from './ipc-heartbeat-policy';

const KEY = 'pandacode.ipcReloadAt';

export function startIpcHeartbeat(): void {
  if (!nativeDesktop) return;
  let misses = 0, inFlight = false;
  window.setInterval(async () => {
    if (inFlight) return;
    inFlight = true;
    const answered = await Promise.race([
      call<string>('app_version').then(() => true, () => true),
      new Promise<boolean>(resolve => window.setTimeout(() => resolve(false), BEAT_TIMEOUT)),
    ]);
    inFlight = false;
    misses = answered ? 0 : misses + 1;
    const last = Number(localStorage.getItem(KEY) ?? 0);
    if (!shouldReload(misses, last)) return;
    console.warn(`PandaCode's window lost contact with the app for ${misses} checks; reloading the window.`);
    localStorage.setItem(KEY, String(Date.now()));
    location.reload();
  }, BEAT_EVERY);
}
