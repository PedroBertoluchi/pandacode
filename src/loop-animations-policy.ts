export const LOOP_FPS = 8;

export function loopSteps(durationMs: number): number {
  return Math.max(4, Math.round((durationMs / 1000) * LOOP_FPS));
}

export function isLoop(timing: { iterations?: number; duration?: number | string | CSSNumericValue }): boolean {
  return timing.iterations === Infinity;
}
