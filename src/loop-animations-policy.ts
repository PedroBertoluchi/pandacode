export const PULSE_FPS = 8, MOTION_FPS = 24;

export function onlyOpacity(keyframes: readonly Record<string, unknown>[]): boolean {
  const meta = new Set(['offset', 'computedOffset', 'easing', 'composite']);
  return keyframes.every(frame => Object.keys(frame).every(key => meta.has(key) || key === 'opacity'));
}

export function loopEasing(durationMs: number, opacityOnly: boolean): string {
  const steps = Math.max(4, Math.round((durationMs / 1000) * (opacityOnly ? PULSE_FPS : MOTION_FPS)));
  return `steps(${steps}, jump-end)`;
}

export function isLoop(timing: { iterations?: number; duration?: number | string | CSSNumericValue }): boolean {
  return timing.iterations === Infinity;
}
