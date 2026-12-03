import { isLoop, loopEasing, onlyOpacity } from './loop-animations-policy';

let away = false;

function tame(animation: Animation): void {
  if (!(animation.timeline === document.timeline) || !animation.effect) return;
  const timing = animation.effect.getTiming();
  if (!isLoop(timing) || typeof timing.duration !== 'number') return;
  if (!timing.easing?.startsWith('steps')) animation.effect.updateTiming({ easing: loopEasing(timing.duration, onlyOpacity((animation.effect as KeyframeEffect).getKeyframes())) });
  if (away && animation.playState === 'running') animation.pause();
}

function setAway(next: boolean): void {
  if (away === next) return;
  away = next;
  for (const animation of document.getAnimations()) {
    if (animation.timeline !== document.timeline || !animation.effect || !isLoop(animation.effect.getTiming())) continue;
    if (away && animation.playState === 'running') animation.pause();
    else if (!away && animation.playState === 'paused') animation.play();
  }
}

export function startLoopAnimations(): void {
  document.addEventListener('animationstart', event => {
    const target = event.target as Element | null;
    for (const animation of target?.getAnimations?.({ subtree: true }) ?? []) tame(animation);
  }, true);
  for (const animation of document.getAnimations()) tame(animation);
  const sync = () => setAway(document.hidden);
  document.addEventListener('visibilitychange', sync);
  sync();
}
