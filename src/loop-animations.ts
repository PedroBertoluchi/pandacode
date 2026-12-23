import { onWindowCalm, startCalmWindow, windowCalm } from './calm-window';
import { isLoop, loopBeat, loopFlows, loopFrameMs, loopKind, nextBeatIn, type LoopKind } from './loop-animations-policy';

interface Loop { kind: LoopKind; flows: boolean; anchor: Element | null; seen: boolean }

const loops = new Map<Animation, Loop>();
const beats: Record<LoopKind, number> = { pulse: -1, motion: -1 };
let timer = 0;

const view = new IntersectionObserver(entries => {
  for (const { target, isIntersecting } of entries) for (const [animation, loop] of loops) {
    if (loop.anchor !== target || loop.seen === isIntersecting) continue;
    if (!target.isConnected || animation.playState === 'idle') { drop(animation); continue; }
    loop.seen = isIntersecting;
    if (isIntersecting) show(animation, loop.kind);
  }
  arm();
});

const moves = (loop: Loop): boolean => loop.seen && !(loop.flows && windowCalm());

function drop(animation: Animation): void {
  const anchor = loops.get(animation)?.anchor;
  loops.delete(animation);
  if (anchor && ![...loops.values()].some(loop => loop.anchor === anchor)) view.unobserve(anchor);
}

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
  for (const animation of ended) drop(animation);
  for (const [animation, loop] of loops) if (due[loop.kind] && moves(loop)) show(animation, loop.kind);
  arm();
}

function arm(): void {
  if (timer || document.hidden) return;
  const moving = [...loops.values()].filter(moves);
  if (!moving.length) return;
  const motion = moving.some(loop => loop.kind === 'motion');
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
  const effect = animation.effect as KeyframeEffect, keyframes = effect.getKeyframes(), kind = loopKind(keyframes);
  const anchor = (effect.target as SVGElement | null)?.ownerSVGElement ?? effect.target;
  if (beats[kind] < 0 || ![...loops.values()].some(loop => loop.kind === kind)) beats[kind] = loopBeat(performance.now(), loopFrameMs(kind, windowCalm()));
  animation.pause();
  loops.set(animation, { kind, flows: loopFlows(keyframes), anchor, seen: [...loops.values()].find(loop => loop.anchor === anchor)?.seen ?? true });
  if (anchor) view.observe(anchor);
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
