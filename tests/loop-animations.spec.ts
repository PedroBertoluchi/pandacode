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

test('looping pulses, pseudo-elements included, step at 8 fps and pause while the window is hidden', async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => {
    const probe = document.createElement('div');
    probe.id = 'loop-probe';
    probe.className = 'sidebar';
    probe.innerHTML = '<div class="task-item"><div class="task-line"><span class="task-indicator running"></span></div></div>';
    document.body.append(probe);
  });
  const steps = { easing: expect.stringMatching(/^steps\(13,/), state: 'running' };
  await expect.poll(() => loops(page)).toEqual([{ ...steps, pseudo: '::before' }]);
  await setHidden(page, true);
  await expect.poll(() => loops(page)).toEqual([expect.objectContaining({ state: 'paused' })]);
  await setHidden(page, false);
  await expect.poll(() => loops(page)).toEqual([expect.objectContaining({ state: 'running' })]);
});
