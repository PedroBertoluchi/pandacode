import { isMac } from './platform.ts';

const MIC = '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" aria-hidden="true"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v3m-4 0h8"/></svg>';
/** The dictation shortcut as this platform writes it (both chords work; the tooltip names the native one). */
export const SHORTCUT = isMac ? '⌘⇧D' : 'Ctrl⇧D';
export const voiceButtonHtml = `<button type="button" class="icon-button voice-mic" data-voice="toggle" aria-label="Start dictation" aria-keyshortcuts="Meta+Shift+D Control+Shift+D" data-tip="Start dictation · ${SHORTCUT}">${MIC}</button>`;
