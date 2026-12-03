import { expect, test, type Page } from '@playwright/test';

const loops = (page: Page) => page.evaluate(() =>
  (document.querySelector('#loop-probe')?.getAnimations({ subtree: true }) ?? [])
    .filter(a => a.effect?.getTiming().iterations === Infinity)
    .map(a => ({ pseudo: (a.effect as KeyframeEffect).pseudoElement, easing: a.effect!.getTiming().easing, state: a.playState }))
    .sort((a, b) => String(a.pseudo).localeCompare(String(b.pseudo))));
const setHidden = (page: Page, hidden: boolean) => page.evaluate(value => {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => value });
  document.dispatchEvent(new Event('visibilitychange'));
}, hidden);

test('looping pulses step at 8 fps and spinners at 24, pseudo-elements included, and pause while the window is hidden', async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => {
    const probe = document.createElement('div');
    probe.id = 'loop-probe';
    probe.className = 'sidebar';
    probe.innerHTML = '<div class="task-item"><div class="task-line"><span class="task-indicator running"></span></div></div><style>@keyframes probe-spin{to{transform:rotate(360deg)}}#loop-probe .spin{animation:probe-spin .9s linear infinite}</style><i class="spin"></i>';
    document.body.append(probe);
  });
  await expect.poll(() => loops(page)).toEqual([
    { pseudo: '::before', easing: 'steps(13)', state: 'running' },
    { pseudo: null, easing: 'steps(22)', state: 'running' },
  ]);
  await setHidden(page, true);
  await expect.poll(() => loops(page)).toEqual([expect.objectContaining({ state: 'paused' }), expect.objectContaining({ state: 'paused' })]);
  await setHidden(page, false);
  await expect.poll(() => loops(page)).toEqual([expect.objectContaining({ state: 'running' }), expect.objectContaining({ state: 'running' })]);
});
