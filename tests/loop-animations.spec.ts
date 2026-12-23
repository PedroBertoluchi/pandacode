import { expect, test, type Page } from '@playwright/test';

const setHidden = (page: Page, hidden: boolean) => page.evaluate(value => {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => value });
  document.dispatchEvent(new Event('visibilitychange'));
}, hidden);
const setFocus = (page: Page, focused: boolean) => page.evaluate(value => (window as unknown as { __windowFocus: { set(focused: boolean): void } }).__windowFocus.set(value), focused);
const PROBE = `<div class="task-item"><div class="task-line"><span class="task-indicator running"></span></div></div>
  <button class="lead-child" data-state="running"><svg class="lead-line" viewBox="0 0 14 100"><path class="lead-line-in" d="M3 0V50H14"/></svg></button>
  <button class="lead-child" data-state="running"><svg class="lead-line" viewBox="0 0 14 100"><path class="lead-line-in" d="M3 0V50H14"/></svg></button>`;

async function open(page: Page, extra = ''): Promise<void> {
  await page.goto('/');
  await page.waitForFunction(() => document.documentElement.hasAttribute('data-ready'));
  await page.evaluate(html => {
    const probe = document.createElement('div');
    probe.id = 'loop-probe';
    probe.className = 'sidebar';
    probe.innerHTML = html;
    probe.style.cssText = 'position:fixed;inset:0 auto auto 0;width:240px;height:200px;z-index:9999';
    document.body.append(probe);
  }, PROBE + extra);
  await expect.poll(() => page.evaluate(() => document.querySelector('#loop-probe')!.getAnimations({ subtree: true }).every(a => a.playState === 'paused'))).toBe(true);
}

const watch = (page: Page, ms: number) => page.evaluate(async ms => {
  const loops = document.querySelector('#loop-probe')!.getAnimations({ subtree: true });
  const poses = loops.map(() => new Set<number>());
  let last = '', changes = 0;
  const end = performance.now() + ms;
  while (performance.now() < end) {
    await new Promise(requestAnimationFrame);
    const now = loops.map(loop => Number(loop.currentTime));
    now.forEach((time, i) => poses[i].add(time));
    if (now.join() !== last) { last = now.join(); changes++; }
  }
  return { loops: loops.length, changes, poses: poses.map(set => set.size) };
}, ms);

test('running dots and lead lines share one 8 fps beat, pseudo-elements included, so together they ask for no more frames than one', async ({ page }) => {
  await open(page);
  const seen = await watch(page, 2000);
  expect(seen.loops).toBe(3);
  expect(seen.changes).toBeGreaterThan(6);
  expect(seen.changes).toBeLessThanOrEqual(18);
  for (const poses of seen.poses) expect(poses).toBe(seen.changes);
});

test('a spinner still turns at 24 fps', async ({ page }) => {
  await open(page, '<style>@keyframes probe-spin{to{transform:rotate(360deg)}}#loop-probe .spin{animation:probe-spin .9s linear infinite}</style><i class="spin"></i>');
  const seen = await watch(page, 2000);
  expect(Math.max(...seen.poses)).toBeGreaterThan(24);
  expect(Math.max(...seen.poses)).toBeLessThanOrEqual(50);
});

test('without focus the loops slow to 2 fps, and quicken again when focus returns', async ({ page }) => {
  await open(page);
  await setFocus(page, false);
  const calm = await watch(page, 2000);
  expect(calm.changes).toBeGreaterThan(1);
  expect(calm.changes).toBeLessThanOrEqual(6);
  await setFocus(page, true);
  expect((await watch(page, 2000)).changes).toBeGreaterThan(6);
});

test('a loop scrolled out of view holds still, and moves again once it is back', async ({ page }) => {
  await open(page);
  const move = (top: string) => page.evaluate(async top => {
    document.querySelector<HTMLElement>('#loop-probe')!.style.top = top;
    await new Promise(done => setTimeout(done, 300));
  }, top);
  await move('5000px');
  expect((await watch(page, 1000)).changes).toBeLessThanOrEqual(1);
  await move('0px');
  expect(Math.min(...(await watch(page, 1000)).poses)).toBeGreaterThan(3);
});

test('a calm window keeps the dots beating and the lead lines still', async ({ page }) => {
  await open(page);
  await setFocus(page, false);
  const [dot, ...lines] = (await watch(page, 2000)).poses;
  expect(dot).toBeGreaterThan(1);
  for (const line of lines) expect(line).toBe(1);
  await setFocus(page, true);
  expect(Math.min(...(await watch(page, 1000)).poses)).toBeGreaterThan(3);
});

test('two minutes without input calm a focused window, and the first key wakes it', async ({ page }) => {
  await page.clock.install();
  await open(page);
  const calm = () => page.evaluate(async () => (await import('/src/calm-window.ts' as string)).windowCalm());
  expect(await calm()).toBe(false);
  await page.clock.runFor(121_000);
  expect(await calm()).toBe(true);
  await page.keyboard.press('Shift');
  expect(await calm()).toBe(false);
});

test('the in-app browser holding the focus is use of the window, not two idle minutes', async ({ page }) => {
  await page.clock.install();
  await open(page);
  await setFocus(page, true);
  await page.evaluate(() => { document.hasFocus = () => false; window.dispatchEvent(new Event('blur')); });
  await page.clock.runFor(125_000);
  expect(await page.evaluate(async () => (await import('/src/calm-window.ts' as string)).windowCalm())).toBe(false);
});

test('a result card opened in a calm window still rests before its trace folds', async ({ page }) => {
  await open(page);
  await setFocus(page, false);
  const wait = await page.evaluate(async () => {
    const { choreograph, foldWait } = await import('/src/trace-motion.ts' as string);
    const activity = document.createElement('details');
    activity.className = 'turn-activity';
    activity.open = true;
    activity.innerHTML = '<summary>Turn</summary><div class="turn-activity-body"><details class="tool-trace" data-tool-key="a" data-tool-status="done"><summary>Step</summary><div class="tool-activity-body"><p>Result</p></div></details></div>';
    document.body.append(activity);
    choreograph(activity, 'calm-rest', { answering: false, expandAll: false });
    return { open: activity.querySelector<HTMLDetailsElement>('.tool-trace')!.open, wait: foldWait(activity) };
  });
  expect(wait.open).toBe(true);
  expect(wait.wait).toBeGreaterThan(200);
});

test('a hidden window holds every loop still and shows them again when it comes back', async ({ page }) => {
  await open(page);
  await setHidden(page, true);
  expect((await watch(page, 1000)).changes).toBeLessThanOrEqual(1);
  await setHidden(page, false);
  expect((await watch(page, 1000)).changes).toBeGreaterThan(3);
});

test('a loop whose element leaves the page is let go', async ({ page }) => {
  await open(page);
  const state = await page.evaluate(async () => {
    const [loop] = document.querySelector('#loop-probe')!.getAnimations({ subtree: true });
    document.querySelector('#loop-probe')!.remove();
    await new Promise(done => setTimeout(done, 400));
    return loop.playState;
  });
  expect(state).toBe('idle');
});
