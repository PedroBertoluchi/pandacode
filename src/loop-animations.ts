import { onWindowCalm, startCalmWindow, windowCalm } from './calm-window';
import { isLoop, loopBeat, loopFrameMs, loopKind, nextBeatIn, type LoopKind } from './loop-animations-policy';

const loops = new Map<Animation, LoopKind>();
const beats: Record<LoopKind, number> = { pulse: -1, motion: -1 };
let timer = 0;

function show(animation: Animation, kind: LoopKind): void {
  animation.currentTime = beats[kind] * loopFrameMs(kind, windowCalm());
}

function tick(): void {
  timer = 0;
  if (document.hidden) return;
  const now = performance.now(), due: Record<LoopKind, boolean> = { pulse: false, motion: false };
  for (const kind of ['pulse', 'motion'] as const) {
    const beat = loopBeat(now, loopFrameMs(kind, windowCalm()));
    due[kind] = beat !== beats[kind];
    beats[kind] = beat;
  }
  const ended = [...loops.keys()].filter(animation => animation.playState === 'idle');
  for (const animation of ended) loops.delete(animation);
  for (const [animation, kind] of loops) if (due[kind]) show(animation, kind);
  arm();
}

function arm(): void {
  if (timer || !loops.size || document.hidden) return;
  const motion = [...loops.values()].includes('motion');
  timer = window.setTimeout(tick, nextBeatIn(performance.now(), loopFrameMs(motion ? 'motion' : 'pulse', windowCalm())));
}

function restart(): void {
  window.clearTimeout(timer);
  timer = 0;
  beats.pulse = beats.motion = -1;
  tick();
}

function adopt(animation: Animation): void {
  if (loops.has(animation) || animation.timeline !== document.timeline || !animation.effect) return;
  const timing = animation.effect.getTiming();
  if (!isLoop(timing) || typeof timing.duration !== 'number') return;
  const kind = loopKind((animation.effect as KeyframeEffect).getKeyframes());
  if (beats[kind] < 0 || ![...loops.values()].includes(kind)) beats[kind] = loopBeat(performance.now(), loopFrameMs(kind, windowCalm()));
  animation.pause();
  loops.set(animation, kind);
  show(animation, kind);
  if (timer && kind === 'motion') { window.clearTimeout(timer); timer = 0; }
  arm();
}

export function startLoopAnimations(): void {
  startCalmWindow();
  document.addEventListener('animationstart', event => {
    const target = event.target as Element | null;
    for (const animation of target?.getAnimations?.({ subtree: true }) ?? []) adopt(animation);
  }, true);
  for (const animation of document.getAnimations()) adopt(animation);
  onWindowCalm(restart);
  document.addEventListener('visibilitychange', restart);
}
