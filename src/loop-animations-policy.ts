export type LoopKind = 'pulse' | 'motion';

const FRAME_MS: Record<LoopKind, { live: number; calm: number }> = {
  pulse: { live: 125, calm: 500 },
  motion: { live: 125 / 3, calm: 125 },
};
const PULSE_PROPERTIES = new Set(['opacity', 'strokeDashoffset']);
const META = new Set(['offset', 'computedOffset', 'easing', 'composite']);

export function loopKind(keyframes: readonly Record<string, unknown>[]): LoopKind {
  return keyframes.every(frame => Object.keys(frame).every(key => META.has(key) || PULSE_PROPERTIES.has(key))) ? 'pulse' : 'motion';
}

export function loopFlows(keyframes: readonly Record<string, unknown>[]): boolean {
  return keyframes.every(frame => Object.keys(frame).every(key => META.has(key) || key === 'strokeDashoffset'));
}

export function loopFrameMs(kind: LoopKind, calm: boolean): number {
  return FRAME_MS[kind][calm ? 'calm' : 'live'];
}

export const loopBeat = (now: number, frame: number): number => Math.floor(now / frame + 1e-6);

export function nextBeatIn(now: number, frame: number): number {
  return Math.max(1, (loopBeat(now, frame) + 1) * frame - now);
}

export function isLoop(timing: { iterations?: number; duration?: number | string | CSSNumericValue }): boolean {
  return timing.iterations === Infinity;
}
