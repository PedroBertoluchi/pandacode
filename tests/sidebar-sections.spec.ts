import { expect, test, type Locator, type Page } from '@playwright/test';

// ?sections adds preview threads for every section: running, waiting for approval, a failed run
// and a usage limit (Active); two unseen finished turns (Finished); a pinned task; a chat; a long
// worktree title with a PR; enough project tasks for "Show more"; and twelve settled tasks.
const section = (page: Page, name: string) => page.locator(`#navigation [data-thread-group="${name}"]`);
const row = (page: Page, id: string) => page.locator(`#navigation .task-item[data-id="${id}"]`);
const toggle = (page: Page) => page.getByRole('button', { name: /^Settled/ });
const action = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const menu = (page: Page) => page.getByRole('dialog', { name: 'Task actions', exact: true });
const ids = (page: Page, name: string) => section(page, name).locator('.task-item').evaluateAll(rows => rows.map(r => (r as HTMLElement).dataset.id));

async function open(page: Page): Promise<void> {
  await page.goto('/?sections');
  await expect(page.locator('.task-item.selected')).toHaveCount(1);
}
async function requestAnswer(page: Page): Promise<void> {
  await page.evaluate(() => (window as any).__previewEmit('agent-event', {
    sessionId: 'sections-running', requestId: 'sidebar:question', kind: 'input_request', text: '',
    data: { kind: 'questions', questions: [{ id: 'theme', header: 'Theme', question: 'Which theme?' }] },
  }));
}
/** Finished is capped per section; lift the cap to reach every row. */
const showAllFinished = (page: Page) => section(page, 'review').getByRole('button', { name: /^Show \d+ more$/ }).click();

// Inspect the actual ?sections rows in a single layout pass. A loaded, correctly sized
// image can still be the wrong provider, clipped by its row or covered by the actions.
async function expectInlineRows(page: Page, width: number) {
  const tasks = page.locator('#navigation .task-item');
  await expect(tasks).toHaveCount(33); // All 18 finished and the first 10 settled, plus Pinned and Active.
  const issues = await tasks.evaluateAll(async (items, width) => {
    const issues: string[] = [];
    const visible = (el: Element) => el.getBoundingClientRect().width > 0 && el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
    const assets = { claude: 'claude.svg', codex: 'openai.svg', kimi: 'kimi.png' };
    const names = { claude: 'Claude Code', codex: 'Codex', kimi: 'Kimi Code' };
    await Promise.all(items.map(item => item.querySelector<HTMLImageElement>('.task-provider')!.decode()));
    for (const item of items) {
      const id = item.getAttribute('data-id')!;
      const fail = (reason: string) => issues.push(`${id}: ${reason}`);
      const provider = ['sections-approval', 'sections-review-2', 'session-2', 'session-4'].includes(id) ? 'codex'
        : ['session-3', 'sections-done-3'].includes(id) ? 'kimi' : 'claude';
      const line = item.querySelector<HTMLElement>(':scope > .task-line.task-top:only-child')!;
      const logo = line.querySelector<HTMLImageElement>(':scope > .task-provider.provider-logo:first-child')!;
      const tile = line.querySelector<HTMLElement>(':scope > .task-app-icon')!;
      const title = line.querySelector<HTMLElement>(':scope > .task-title')!;
      const project = line.querySelector<HTMLElement>(':scope > .task-project')!.textContent!;
      const indicator = line.querySelector<HTMLElement>(':scope > .task-indicator')!;
      const signal = line.querySelector<HTMLElement>(':scope > :is(.task-status, .task-age)')!;
      const row = item.getBoundingClientRect();
      if (!item.matches('.task-row.task-row-oneline > button.task-item.task-oneline') ||
          !item.nextElementSibling?.matches('.task-actions') || !tile.matches('.task-provider + .task-app-icon') ||
          !title.matches('.task-app-icon + .task-title') || indicator.nextElementSibling !== signal) fail('row structure');
      if (item.querySelectorAll('.provider-logo').length !== 1 || logo.dataset.provider !== provider ||
          !new URL(logo.src).pathname.endsWith('/' + assets[provider]) || logo.getAttribute('aria-hidden') !== 'true') fail('provider');
      // Codex scales its canvas to compensate for whitespace. The layout slot remains 16px.
      if (!visible(logo) || logo.offsetWidth !== 16 || logo.offsetHeight !== 16) fail('hidden or undersized provider');
      const mark = logo.getBoundingClientRect();
      if (Math.abs(mark.left + mark.width / 2 - row.left - 16) > 0.5) fail('agent column misaligned');
      if (visible(tile) !== (width === 235) || (width === 235 && (tile.offsetWidth !== 16 || tile.offsetHeight !== 16))) fail('project tile');
      if (visible(signal) !== (width === 235 || signal.matches('.task-runtime, .task-status'))) fail('status or age visibility');
      if (signal.matches('.task-status') && (signal.scrollWidth > signal.clientWidth || getComputedStyle(signal).clipPath !== 'none')) fail('clipped status');
      for (const attr of ['aria-label', 'data-tip']) {
        const detail = item.getAttribute(attr) ?? '';
        if (![title.textContent!, names[provider], project, indicator.getAttribute('aria-label') ?? ''].every(value => detail.includes(value))) fail(attr);
      }
      if (row.height !== 32 || !visible(title) || title.clientWidth < 32) fail('row or title size');
      let edge = row.left;
      for (const part of line.querySelectorAll(':scope > :not(.task-project)')) {
        if (!visible(part)) continue;
        // A decision's transparent 6px slot stays in the DOM when its redundant glyph disappears.
        if (part === indicator && signal.matches('.task-status')) {
          const glyph = getComputedStyle(part, '::before');
          if (width === 190) {
            if (glyph.content !== 'none') fail('redundant decision glyph');
            continue;
          }
          if (glyph.content === 'none' || glyph.maskImage === 'none') fail('missing decision glyph');
        }
        const box = part.getBoundingClientRect();
        if (box.left < edge - 0.5 || box.right > row.right + 0.5 || box.top < row.top - 0.5 || box.bottom > row.bottom + 0.5) {
          fail(`${part.className} overlaps or leaves row`);
        }
        edge = box.right;
      }
    }
    return issues;
  }, width);
  expect(issues).toEqual([]);
}

async function expectDecision(task: Locator, word: string) {
  const status = task.locator('.task-status');
  await expect(status).toBeVisible();
  await expect(status).toHaveText(word, { useInnerText: true });
  await expect(task.locator('.task-provider')).toBeVisible();
  const problems = await task.evaluate(item => {
    const label = item.querySelector<HTMLElement>('.task-status')!;
    const rect = label.getBoundingClientRect(), row = item.getBoundingClientRect();
    const title = item.querySelector('.task-title')!.getBoundingClientRect();
    const actions = [...item.nextElementSibling!.querySelectorAll('button')].map(el => el.getBoundingClientRect());
    return {
      clipped: label.scrollWidth > label.clientWidth || label.scrollHeight > label.clientHeight || getComputedStyle(label).clipPath !== 'none',
      overlap: rect.left < title.right || rect.right > row.right || actions.some(button => button.width && button.left < rect.right),
      missing: !label.checkVisibility({ opacityProperty: true, visibilityProperty: true }),
    };
  });
  expect(problems, word).toEqual({ clipped: false, overlap: false, missing: false });
}

for (const theme of ['light', 'dark']) {
  for (const width of [235, 190]) {
    test(`inline decisions preserve agents, labels and controls at ${width}px in ${theme} mode`, async ({ page }) => {
      await page.setViewportSize({ width: 1440, height: 800 });
      await page.addInitScript(({ theme, width }) => {
        localStorage.setItem('pandacode.theme', theme);
        localStorage.setItem('pandacode.sidebarWidth', String(width));
      }, { theme, width });
      await open(page);
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      const sidebar = page.locator('.workspace > .sidebar');
      expect((await sidebar.boundingBox())!.width).toBe(width);
      const strip = sidebar.locator('.sidebar-actions');
      await expect(strip.getByRole('button', { name: /^New task/ })).toBeVisible();
      await expect(strip.getByRole('button', { name: 'New chat', exact: true })).toBeVisible();
      await expect(strip.getByRole('button', { name: 'Search everything', exact: true })).toBeVisible();
      // Fork: Schedules shares the strip as an icon.
      await expect(strip.getByRole('button', { name: 'Schedules', exact: true })).toBeVisible();
      await expect(sidebar.getByRole('searchbox', { name: 'Filter tasks', exact: true })).toBeVisible();
      const buttons = await strip.locator('button').evaluateAll(nodes => nodes.map(el => el.getBoundingClientRect().toJSON()));
      expect(buttons).toHaveLength(4);
      for (const [i, button] of buttons.entries()) {
        expect(button.top).toBe(buttons[0].top);
        expect(button.height).toBe(32);
        expect(button.width).toBeGreaterThanOrEqual(24);
        if (i) expect(button.left).toBeGreaterThanOrEqual(buttons[i - 1].right);
      }
      await expect(sidebar.locator('.section-count:visible')).toHaveText(['1', '4', '18', '12']);
      await showAllFinished(page);
      await toggle(page).click();
      await page.mouse.move(1000, 400);
      await expect(row(page, 'sections-pinned')).toHaveAttribute('aria-current', 'page');
      await expectInlineRows(page, width);
      const overflow = await sidebar.evaluate(el => [el, ...el.querySelectorAll('.sidebar-actions, .sidebar-projects, .sidebar-search, #navigation, .task-list, .task-item')]
        .filter(node => node.scrollWidth > node.clientWidth + 1).map(node => node.className));
      expect(overflow).toEqual([]);
      await toggle(page).click();
      await page.mouse.move(1000, 400);

      const approval = row(page, 'sections-approval');
      const running = row(page, 'sections-running');
      const unread = row(page, 'sections-review-1');
      // The actions replace an old age, while a live clock and an unread dot must stay clear.
      for (const [task, selector] of [[running, '.task-runtime'], [unread, '.task-indicator.unread']] as const) {
        await task.hover({ position: { x: 16, y: 16 } });
        await expect(task.locator('.task-provider')).toBeVisible();
        const state = task.locator(selector);
        await expect(state).toBeVisible();
        const start = task.locator('+ .task-actions > button:visible').first();
        await expect(start).toBeVisible();
        const stateBox = (await state.boundingBox())!;
        expect(stateBox.x + stateBox.width).toBeLessThanOrEqual((await start.boundingBox())!.x);
      }
      await page.mouse.move(1000, 400);
      await expect(running.locator('.task-runtime')).toBeVisible();
      const arc = running.locator('.task-indicator.running');
      await expect(arc).toBeVisible();
      expect(await arc.evaluate(el => getComputedStyle(el, '::after').content)).not.toBe('none');
      await expect(unread.locator('.task-indicator.unread')).toBeVisible();
      await expect(row(page, 'sections-limited').locator('.task-status > .task-reset')).toHaveText(/· .*\d/);
      await running.press('ArrowDown');
      await expect(approval).toBeFocused();
      await expect(approval.locator('.task-provider[data-provider="codex"]')).toBeVisible();
      await expect(page.getByRole('tooltip')).toContainText('Migrate settings storage');
      for (const detail of ['pandacode', 'Codex', 'Needs approval']) await expect(page.getByRole('tooltip')).toContainText(detail);
      await expectDecision(approval, 'Approval');
      await page.keyboard.press('Shift+F10');
      await expect(menu(page)).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(approval).toBeFocused();
      await approval.press('Enter');
      await expect(approval).toHaveAttribute('aria-current', 'page');

      // Exercise a real question as well as the three static decision fixtures.
      await requestAnswer(page);
      for (const [id, word] of [['approval', 'Approval'], ['failed', 'Failed'], ['limited', 'Limited'], ['running', 'Answer']]) {
        const task = row(page, 'sections-' + id);
        await expectDecision(task, word);
        const left = (await task.locator('.task-title').boundingBox())!.x;
        await task.hover({ position: { x: 16, y: 16 } });
        await expectDecision(task, word);
        expect((await task.locator('.task-title').boundingBox())!.x).toBe(left);
        const more = action(page, 'Task actions: ' + await task.locator('.task-title').textContent());
        await expect(more).toBeVisible();
        const button = (await more.boundingBox())!;
        expect(Math.min(button.width, button.height)).toBeGreaterThanOrEqual(24);
        if (id === 'approval') {
          await expect(more).toHaveAccessibleDescription(/Codex/);
          await more.click();
          await expect(menu(page)).toBeVisible();
          await page.keyboard.press('Escape');
        }
      }
    });
  }
}

test.describe('sidebar sections', () => {
  for (const trigger of ['hover', 'keyboard focus']) {
    test(`live task tooltip follows elapsed time and a question during ${trigger}`, async ({ page }) => {
      // Leave room to centre the wider answer text without hitting the viewport margin.
      await page.addInitScript(() => localStorage.setItem('pandacode.sidebarWidth', '320'));
      await page.clock.install();
      await open(page);
      const task = row(page, 'sections-running'), timer = task.locator('.task-runtime');
      await expect(timer).toBeVisible();
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
      if (trigger === 'hover') await task.hover({ position: { x: 16, y: 16 } });
      else await row(page, 'sections-approval').press('ArrowUp');
      const tip = page.getByRole('tooltip');
      await expect(tip).toContainText('orbit · Claude Code · Running');
      const button = await task.elementHandle(), bubble = await tip.elementHandle();
      const initial = await timer.textContent();
      await page.clock.runFor(2100);
      await expect(timer).not.toHaveText(initial!);
      const elapsed = await timer.textContent();
      await expect(task).toHaveAttribute('data-tip', new RegExp(`Running · ${elapsed}$`));
      expect.soft(await tip.textContent()).toBe(await task.getAttribute('data-tip'));

      await requestAnswer(page);
      await page.clock.runFor(100);
      await expect(task.locator('.task-status')).toHaveText('Answer');
      await expect(task).toHaveAccessibleName(/Speed up the search index.*orbit · Claude Code · Needs your answer/);
      expect(await tip.textContent()).toBe(await task.getAttribute('aria-label'));
      expect(await button.evaluate((el, pseudo) => el.matches(pseudo), trigger === 'hover' ? ':hover' : ':focus')).toBe(true);
      expect(await bubble.evaluate(el => el.isConnected)).toBe(true);
      const rowBox = (await task.boundingBox())!, tipBox = (await tip.boundingBox())!;
      expect(Math.abs(tipBox.x + tipBox.width / 2 - rowBox.x - rowBox.width / 2)).toBeLessThan(1);
      if (trigger === 'hover') await page.mouse.wheel(0, 30);
      else await page.keyboard.press('Escape');
      await expect(tip).toHaveCount(0);
    });
  }

  test('lists pinned, then work that needs you, finished work and chats, each under a heading with a count', async ({ page }) => {
    await open(page);
    const active = page.getByRole('region', { name: 'Active tasks', exact: true });
    const review = page.getByRole('region', { name: 'Finished tasks', exact: true });
    await expect(active.locator('.section-heading')).toHaveText('Active4');
    // Latest start first: running, approval, the failed run, then the usage limit.
    expect(await ids(page, 'active')).toEqual(['sections-running', 'sections-approval', 'sections-failed', 'sections-limited']);
    // Only Active, Finished and Settled: everything not running or settled is Finished, newest first.
    await expect(review.locator('.section-heading')).toHaveText('Finished18');
    expect(await ids(page, 'review')).toEqual(expect.arrayContaining(['sections-review-1', 'sections-review-2', 'sections-chat', 'session-2']));
    await expect(row(page, 'sections-approval').locator('.task-indicator')).toHaveAttribute('aria-label', 'Needs approval');
    await expect(row(page, 'sections-approval').locator('.task-status')).toHaveText('Approval');
    await expect(row(page, 'sections-failed').locator('.task-indicator')).toHaveAttribute('aria-label', 'Failed');
    await expect(row(page, 'sections-limited').locator('.task-indicator')).toHaveAttribute('aria-label', /^Usage limit · /);
    await expect(row(page, 'sections-limited').locator('.task-status')).toHaveText(/^Limited · (?:[A-Z][a-z]{2} )?\d/);
    await expect(row(page, 'sections-running').locator('.task-runtime')).toBeVisible();
    await expect(row(page, 'sections-review-1')).toHaveClass(/\bunread\b/);
    await expect(row(page, 'sections-review-1').locator('.task-indicator.unread')).toHaveAttribute('aria-label', 'Unread');
    expect(await ids(page, 'pinned')).toEqual(['sections-pinned']);
    expect(await page.locator('#navigation > .task-group').evaluateAll(groups => groups.slice(0, 3).map(g => (g as HTMLElement).dataset.threadGroup))).toEqual(['pinned', 'active', 'review']);
    await expect(section(page, 'chats')).toHaveCount(0);
    await expect(section(page, 'all')).toHaveCount(0);
    expect((await row(page, 'sections-approval').boundingBox())!.height).toBe(32);
    // Each thread appears once.
    for (const id of ['sections-running', 'sections-review-1', 'session-1', 'sections-chat']) await expect(row(page, id)).toHaveCount(1);
  });

  test('Finished follows the per-section cap with Show more; Pinned is never capped', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('pandacode.sidebar.sort', JSON.stringify({ perProject: 3 })));
    await open(page);
    await expect(section(page, 'review').locator('.task-item')).toHaveCount(3);
    // Its text starts under the titles, past the provider and project.
    const textLeft = (node: Element) => { const range = document.createRange(); range.selectNodeContents(node); return range.getBoundingClientRect().left; };
    const titleLeft = await section(page, 'review').locator('.task-title').first().evaluate(textLeft);
    const moreLeft = await section(page, 'review').getByRole('button', { name: 'Show 15 more', exact: true }).evaluate(textLeft);
    expect(Math.abs(moreLeft - titleLeft)).toBeLessThan(1);
    await section(page, 'review').getByRole('button', { name: 'Show 15 more', exact: true }).click();
    await expect(section(page, 'review').locator('.task-item')).toHaveCount(18);
    await section(page, 'review').getByRole('button', { name: 'Show less', exact: true }).click();
    await expect(section(page, 'review').locator('.task-item')).toHaveCount(3);
    await expect(section(page, 'pinned').locator('.folder-more')).toHaveCount(0);
  });

  test('a long title keeps its PR and worktree mark, with full branch details in the tooltip', async ({ page }) => {
    await open(page);
    await showAllFinished(page);
    const long = row(page, 'sections-long');
    await expect(long.locator('.task-link')).toHaveText('#482');
    await expect(long.locator('.task-link')).toBeVisible();
    await expect(long.locator('.task-worktree')).toHaveAttribute('aria-label', 'Worktree');
    await expect(long.locator('.task-worktree')).toBeVisible();
    await expect(long.locator('.task-title')).toHaveCSS('text-overflow', 'ellipsis');
    await expect(long).toHaveAttribute('title', /pandacode\/sidebar-redesign-compact-rows/);
    await expect(long).toHaveAttribute('data-tip', /pandacode\/sidebar-redesign-compact-rows/);
    await long.hover({ position: { x: 50, y: 16 } });
    const tip = page.getByRole('tooltip');
    await expect(tip).toContainText('Redesign the sidebar rows so long titles, branches and pull requests all fit on one line');
    await expect(tip).toContainText('pandacode/sidebar-redesign-compact-rows');
    await expect(tip).toContainText('Claude Code');
  });

  test('Active and Finished fold from their headings and stay folded after reload', async ({ page }) => {
    await open(page);
    const heading = section(page, 'review').locator('.section-heading');
    await expect(heading).toHaveAttribute('aria-expanded', 'true');
    await expect(heading.locator('.section-rule')).toHaveCount(1);
    await heading.click();
    await expect(heading).toHaveAttribute('aria-expanded', 'false');
    await expect(section(page, 'review').locator('.task-item')).toHaveCount(0);
    await expect(heading).toHaveText('Finished18');
    await page.reload();
    await expect(heading).toHaveAttribute('aria-expanded', 'false');
    await expect(section(page, 'active').locator('.task-item')).toHaveCount(4);
    await heading.click();
    await expect(section(page, 'review').locator('.task-item')).toHaveCount(6);
  });
  test('All projects draws no folders: only Pinned, Active, Finished and Settled', async ({ page }) => {
    await open(page);
    await expect(page.locator('#navigation .folder-heading')).toHaveCount(0);
    expect(await page.locator('#navigation > .task-group').evaluateAll(groups => groups.map(g => (g as HTMLElement).dataset.threadGroup))).toEqual(['pinned', 'active', 'review', 'completed']);
    await expect(section(page, 'review').locator('.task-item').first().locator('.task-app-icon')).toBeVisible();
  });

  test('Settled starts closed, opens on click, pages in more and stays open after reload', async ({ page }) => {
    await open(page);
    await expect(toggle(page)).toHaveAttribute('aria-expanded', 'false');
    await expect(toggle(page)).toContainText('12');
    await expect(section(page, 'completed').locator('.task-item')).toHaveCount(0);
    await toggle(page).click();
    await expect(toggle(page)).toHaveAttribute('aria-expanded', 'true');
    expect((await ids(page, 'completed')).slice(0, 3)).toEqual(['sections-done-1', 'sections-done-2', 'sections-done-3']);
    await expect(section(page, 'completed').locator('.task-item')).toHaveCount(10);
    await section(page, 'completed').getByRole('button', { name: 'Show 2 more', exact: true }).click();
    await expect(section(page, 'completed').locator('.task-item')).toHaveCount(12);
    await page.reload();
    await expect(toggle(page)).toHaveAttribute('aria-expanded', 'true');
    await expect(section(page, 'completed').locator('.task-item')).toHaveCount(10);
  });

  test('row titles keep their width on hover: the actions cover the age instead', async ({ page }) => {
    await open(page);
    await toggle(page).click();
    const line = row(page, 'sections-done-1').locator('.task-line').first();
    const title = row(page, 'sections-done-1').locator('.task-title');
    await expect(line).toHaveCSS('padding-right', '0px');
    await expect(row(page, 'sections-done-1').locator('.task-age')).toBeVisible();
    const width = (await title.boundingBox())!.width;
    await row(page, 'sections-done-1').hover();
    await expect(action(page, 'Reopen: Add dark mode tokens')).toBeVisible();
    await expect(line).toHaveCSS('padding-right', '0px');
    await expect(row(page, 'sections-done-1').locator('.task-age')).toHaveCSS('visibility', 'hidden');
    expect((await title.boundingBox())!.width).toBeCloseTo(width, 0);
  });

  test('a task keeps its age when it is clicked or its action menu closes', async ({ page }) => {
    await open(page);
    // Clicking a row leaves focus on its button; the clock must still show once the pointer leaves.
    await row(page, 'sections-running').click();
    await page.mouse.move(1200, 700);
    await expect(row(page, 'sections-running').locator('.task-runtime')).toHaveCSS('visibility', 'visible');
    await expect(page.locator('#task-row-sections-running .task-actions')).toHaveCSS('opacity', '0');
    // Closing the row menu returns focus to the row; its age comes back as well.
    await row(page, 'sections-review-1').hover();
    await page.locator('#task-row-sections-review-1 .task-more').click();
    await expect(menu(page)).toBeVisible();
    await page.keyboard.press('Escape');
    await page.mouse.move(1200, 700);
    await expect(row(page, 'sections-review-1').locator('.task-age')).toHaveCSS('visibility', 'visible');
  });

  test('the row tick settles a finished thread, Undo brings it back, and the checked tick reopens it', async ({ page }) => {
    await open(page);
    await toggle(page).click();
    await row(page, 'sections-review-1').hover();
    await action(page, 'Settle: Fix the flaky filter test').click();
    await expect(section(page, 'completed').locator('.task-item').first()).toHaveAttribute('data-id', 'sections-review-1');
    await expect(section(page, 'review').locator('.section-count')).toHaveText('17');
    await expect(toggle(page)).toContainText('13');
    await page.locator('#toast').getByRole('button', { name: 'Undo', exact: true }).click();
    await expect(section(page, 'completed').locator('[data-id="sections-review-1"]')).toHaveCount(0);
    await expect(toggle(page)).toContainText('12');
    // Undo restores the stage and the unread mark, so it is back in Finished, still unread.
    await expect(section(page, 'review').locator('[data-id="sections-review-1"]')).toHaveCount(1);
    await expect(row(page, 'sections-review-1')).toHaveClass(/\bunread\b/);
    await row(page, 'sections-review-2').hover();
    await action(page, 'Settle: Write the release notes').click();
    await expect(section(page, 'completed').locator('.task-item').first()).toHaveAttribute('data-id', 'sections-review-2');
    await row(page, 'sections-review-2').hover();
    await action(page, 'Reopen: Write the release notes').click();
    await expect(section(page, 'completed').locator('[data-id="sections-review-2"]')).toHaveCount(0);
    // Reopened, it is finished work again.
    await expect(section(page, 'review').locator('[data-id="sections-review-2"]')).toHaveCount(1);
  });

  test('the open thread stays under the pointer when its own tick moves it to another section', async ({ page }) => {
    await open(page);
    await toggle(page).click();
    await row(page, 'sections-done-2').click();
    await expect(row(page, 'sections-done-2')).toHaveAttribute('aria-current', 'page');
    const before = await row(page, 'sections-done-2').boundingBox();
    await action(page, 'Reopen: Remove the old onboarding').click();
    await expect(action(page, 'Settle: Remove the old onboarding')).toBeVisible();
    expect(await ids(page, 'completed')).toContain('sections-done-2');
    expect((await row(page, 'sections-done-2').boundingBox())!.y).toBeCloseTo(before!.y, 0);
    // Opening another thread lets it move to Finished.
    await row(page, 'session-2').click();
    await expect(section(page, 'review').locator('.section-count')).toHaveText('19');
    expect(await ids(page, 'completed')).not.toContain('sections-done-2');
  });

  test('a finished thread stays in Finished when opened and left, is unread until opened, and leaves only when settled', async ({ page }) => {
    await open(page);
    await expect(page.getByRole('button', { name: 'Archived tasks', exact: true })).toHaveCount(0);
    await expect(row(page, 'sections-review-2')).toHaveClass(/\bunread\b/);
    await row(page, 'sections-review-2').click();
    await expect(row(page, 'sections-review-2')).toHaveAttribute('aria-current', 'page');
    await expect(row(page, 'sections-review-2')).not.toHaveClass(/\bunread\b/);
    expect(await ids(page, 'review')).toContain('sections-review-2');
    await row(page, 'session-2').click();
    await expect(row(page, 'session-2')).toHaveAttribute('aria-current', 'page');
    await expect(section(page, 'review').locator('[data-id="sections-review-2"]')).toHaveCount(1);
    await expect(row(page, 'sections-review-2')).not.toHaveClass(/\bunread\b/);
    // The other finished thread was never opened: still unread.
    await expect(row(page, 'sections-review-1')).toHaveClass(/\bunread\b/);
    await row(page, 'sections-review-2').hover();
    await action(page, 'Settle: Write the release notes').click();
    await expect(section(page, 'review').locator('[data-id="sections-review-2"]')).toHaveCount(0);
    await expect(toggle(page)).toContainText('13');
    await toggle(page).click();
    await expect(section(page, 'completed').locator('.task-item').first()).toHaveAttribute('data-id', 'sections-review-2');
  });

  test('deletes a thread from the row menu after confirming', async ({ page }) => {
    await open(page);
    await row(page, 'sections-review-1').hover();
    const more = action(page, 'Task actions: Fix the flaky filter test');
    await expect(more).toHaveAttribute('aria-haspopup', 'menu');
    await more.click();
    await menu(page).getByRole('menuitem', { name: 'Delete task…', exact: true }).click();
    const confirm = page.getByRole('dialog', { name: 'Delete task?', exact: true });
    await expect(confirm).toContainText('Fix the flaky filter test');
    await confirm.getByRole('button', { name: 'Delete task', exact: true }).click();
    await expect(confirm).toBeHidden();
    await expect(row(page, 'sections-review-1')).toHaveCount(0);
    await expect(section(page, 'review').locator('.section-count')).toHaveText('17');
  });

  test('the filter field narrows every section by title, branch, PR or project, and Esc clears it', async ({ page }) => {
    await open(page);
    const filter = page.getByRole('searchbox', { name: 'Filter tasks', exact: true });
    await filter.fill('toolchain');
    await expect(page.locator('#navigation .task-item')).toHaveCount(1);
    await expect(row(page, 'sections-failed')).toBeVisible();
    await filter.fill('compact-rows');
    await expect(page.locator('#navigation .task-item')).toHaveCount(1);
    await expect(row(page, 'sections-long')).toBeVisible();
    await filter.fill('#482');
    await expect(row(page, 'sections-long')).toBeVisible();
    await filter.fill('no such task');
    await expect(page.locator('#navigation .task-item')).toHaveCount(0);
    await expect(page.locator('#navigation .sidebar-no-match')).toHaveText('No tasks match');
    await filter.press('Escape');
    await expect(filter).toHaveValue('');
    await expect(row(page, 'sections-failed')).toBeVisible();
  });

  test('the filter reaches into closed Settled, a folded Finished section and past the per-section limit, without saving it', async ({ page }) => {
    await open(page);
    const filter = page.getByRole('searchbox', { name: 'Filter tasks', exact: true });
    const chats = section(page, 'review').locator('.section-fold');
    await expect(toggle(page)).toHaveAttribute('aria-expanded', 'false');
    await expect(row(page, 'sections-many-6')).toHaveCount(0);
    await chats.click();
    await expect(chats).toHaveAttribute('aria-expanded', 'false');
    await filter.fill('fixtures');
    await expect(row(page, 'sections-old-8')).toBeVisible();
    await filter.fill('the bundle');
    await expect(row(page, 'sections-many-6')).toBeVisible();
    await filter.fill('logger');
    await expect(row(page, 'sections-many-0')).toBeVisible();
    await filter.fill('chat');
    await expect(row(page, 'sections-chat')).toBeVisible();
    await filter.press('Escape');
    await expect(toggle(page)).toHaveAttribute('aria-expanded', 'false');
    await expect(chats).toHaveAttribute('aria-expanded', 'false');
    expect(await page.evaluate(() => localStorage.getItem('pandacode.sidebar.completedOpen'))).not.toBe('true');
  });

  test('a thread opened by shortcut holds its section; once it runs it leaves Settled for good', async ({ page }) => {
    await open(page);
    await page.locator('body').click({ position: { x: 900, y: 300 } }).catch(() => undefined);
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    // The seventh row (after Pinned, the four Active ones and the open session-1) is the next Finished thread.
    await page.keyboard.press('ControlOrMeta+7');
    await expect(row(page, 'sections-review-1')).toHaveAttribute('aria-current', 'page');
    expect(await ids(page, 'review')).toContain('sections-review-1');
    await toggle(page).click();
    await row(page, 'sections-done-3').click();
    await action(page, 'Reopen: Document the keyboard map').click();
    expect(await ids(page, 'completed')).toContain('sections-done-3');
    const prompt = page.getByRole('textbox', { name: 'Message your coding agent', exact: true });
    await prompt.fill('Pick this back up');
    await prompt.press('Enter');
    await expect(section(page, 'active').locator('[data-id="sections-done-3"]')).toHaveCount(1);
    await expect(page.getByRole('button', { name: 'Stop task', exact: true })).toBeHidden({ timeout: 15_000 });
    expect(await ids(page, 'completed')).not.toContain('sections-done-3');
  });

  test('the row menu is grouped, offers moves only where rows can move, and renames without opening', async ({ page }) => {
    await open(page);
    await row(page, 'sections-review-2').click({ button: 'right' });
    const items = menu(page).getByRole('menuitem');
    // Finished follows the sidebar sort, so its rows can move.
    await expect(menu(page).getByRole('menuitem', { name: 'Move up', exact: true })).toBeVisible();
    await expect(menu(page).getByRole('menuitem', { name: 'Copy task ID', exact: true })).toBeVisible();
    expect((await items.allTextContents()).map(text => text.trim())).toEqual(['Pin task', 'Move up', 'Move down', 'Open beside', 'Rename…', 'Project icon…', 'Schedule a wake-up…', 'Mark as read', 'Copy project path', 'Copy task ID', 'Export debug session…', 'Settle', 'Delete task…']);
    await page.keyboard.press('Escape');
    // A worktree task offers its branch.
    await showAllFinished(page);
    await row(page, 'sections-long').click({ button: 'right' });
    await expect(menu(page).getByRole('menuitem', { name: 'New task from pandacode/sidebar-redesign-compact-rows…', exact: true })).toBeVisible();
    await expect(menu(page).getByRole('menuitem', { name: 'Copy branch name', exact: true })).toBeVisible();
    await expect(menu(page).getByRole('menuitem', { name: 'Move up', exact: true })).toBeVisible();
    await menu(page).getByRole('menuitem', { name: 'Rename…', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Rename task', exact: true });
    await dialog.getByRole('textbox', { name: 'Task name', exact: true }).fill('Compact rows');
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(row(page, 'sections-long').locator('.task-title')).toHaveText('Compact rows');
    await expect(row(page, 'sections-long')).not.toHaveAttribute('aria-current', 'page');
  });

  test('the open Settled thread stays listed past the first page', async ({ page }) => {
    await open(page);
    await toggle(page).click();
    await section(page, 'completed').getByRole('button', { name: 'Show 2 more', exact: true }).click();
    await row(page, 'sections-old-8').click();
    await expect(row(page, 'sections-old-8')).toHaveAttribute('aria-current', 'page');
    // Closing and reopening resets the page to 10 rows; the open thread is still there.
    await toggle(page).click();
    await toggle(page).click();
    await expect(row(page, 'sections-old-8')).toBeVisible();
    await expect(section(page, 'completed').locator('.task-item')).toHaveCount(11);
  });

  test('while filtering, headings fold for this search only and never save open or closed state', async ({ page }) => {
    await open(page);
    await page.evaluate(() => {
      const write = Storage.prototype.setItem;
      (window as any).__foldWrites = [];
      Storage.prototype.setItem = function (key: string, value: string) {
        if (/collapsedSections|completedOpen|collapsedFolders/.test(key)) (window as any).__foldWrites.push(key);
        return write.call(this, key, value);
      };
    });
    const filter = page.getByRole('searchbox', { name: 'Filter tasks', exact: true });
    const active = section(page, 'active').locator('.section-fold');
    const orbit = section(page, 'review').locator('.section-fold');
    const rows = (name: string) => section(page, name).locator('.task-item');
    await filter.fill('the');
    for (const heading of [active, orbit, toggle(page)]) await expect(heading).toHaveAttribute('aria-expanded', 'true');
    for (const name of ['active', 'review', 'completed']) await expect(rows(name)).not.toHaveCount(0);

    await active.click();
    await orbit.click();
    await toggle(page).click();
    for (const heading of [active, orbit, toggle(page)]) await expect(heading).toHaveAttribute('aria-expanded', 'false');
    for (const name of ['active', 'review', 'completed']) await expect(rows(name)).toHaveCount(0);
    await filter.press('End');
    await filter.pressSequentially(' ');
    await expect(orbit).toHaveAttribute('aria-expanded', 'false');

    await orbit.click();
    await toggle(page).click();
    await expect(orbit).toHaveAttribute('aria-expanded', 'true');
    await expect(toggle(page)).toHaveAttribute('aria-expanded', 'true');
    await expect(rows('review').filter({ hasText: 'Fix the flaky filter test' })).toHaveCount(1);
    await expect(rows('completed').filter({ hasText: 'Remove the old onboarding' })).toHaveCount(1);
    await orbit.click();

    await filter.fill('');
    await expect(active).toHaveAttribute('aria-expanded', 'true');
    await expect(orbit).toHaveAttribute('aria-expanded', 'true');
    await expect(toggle(page)).toHaveAttribute('aria-expanded', 'false');
    await filter.fill('the');
    for (const heading of [active, orbit, toggle(page)]) await expect(heading).toHaveAttribute('aria-expanded', 'true');
    await toggle(page).click();
    await expect(toggle(page)).toHaveAttribute('aria-expanded', 'false');
    await filter.press('Escape');
    await expect(filter).toHaveValue('');
    await expect(toggle(page)).toHaveAttribute('aria-expanded', 'false');
    await filter.fill('the');
    await expect(toggle(page)).toHaveAttribute('aria-expanded', 'true');
    await orbit.click();
    await page.getByRole('button', { name: 'Clear filter', exact: true }).click();
    await expect(orbit).toHaveAttribute('aria-expanded', 'true');
    await filter.fill('the');
    await expect(orbit).toHaveAttribute('aria-expanded', 'true');

    expect(await page.evaluate(() => (window as any).__foldWrites)).toEqual([]);
    expect(await page.evaluate(() => localStorage.getItem('pandacode.sidebar.collapsedSections') ?? '')).not.toMatch(/review|active/);
    expect(await page.evaluate(() => localStorage.getItem('pandacode.sidebar.completedOpen'))).not.toBe('true');
  });

  test('a focused row’s actions fade into the row’s own background', async ({ page }) => {
    await open(page);
    await row(page, 'session-2').focus();
    // The row's background eases in; read it once it has settled.
    await expect.poll(() => row(page, 'session-2').evaluate(item => item.getAnimations().length)).toBe(0);
    const [rowBg, fade] = await row(page, 'session-2').evaluate(item => [getComputedStyle(item).backgroundColor, getComputedStyle(item.parentElement!).getPropertyValue('--row-bg')]);
    expect(rowBg).not.toBe('rgba(0, 0, 0, 0)');
    const probe = await page.evaluate(value => { const el = document.createElement('div'); el.style.background = value; document.body.append(el); const color = getComputedStyle(el).backgroundColor; el.remove(); return color; }, fade.trim());
    expect(probe).toBe(rowBg);
  });

  test('the sort menu fits a 720px window, with tasks per section as one segmented row', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await open(page);
    await page.getByRole('button', { name: 'Sort and view', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Sort and view', exact: true });
    const perProject = dialog.getByRole('group', { name: 'Show per section', exact: true });
    await expect(perProject).toBeInViewport();
    expect(await dialog.locator('.choice-menu-list').evaluate(list => list.scrollHeight <= list.clientHeight)).toBe(true);
    await expect(perProject.getByRole('menuitemradio')).toHaveText(['3', '6', '10', '15']);
    await expect(perProject.getByRole('menuitemradio', { name: '6 tasks', exact: true })).toHaveAttribute('aria-checked', 'true');
    // ← and → move along the row; Enter picks.
    await perProject.getByRole('menuitemradio', { name: '6 tasks', exact: true }).focus();
    await page.keyboard.press('ArrowRight');
    await expect(perProject.getByRole('menuitemradio', { name: '10 tasks', exact: true })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(dialog).toBeHidden();
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('pandacode.sidebar.sort')!).perProject)).toBe(10);
  });

  test('Settled docks at the bottom of the list while 30 running threads scroll above it', async ({ page }) => {
    await page.route('**/src/preview.ts*', async route => {
      const response = await route.fetch();
      const body = (await response.text()).replace(/switch\s*\(command\)\s*\{/, `if (!window.__manyRunning) { window.__manyRunning = true; for (let i = 0; i < 30; i++) sessions.push({ ...sessions[0], id: 'many-running-' + i, title: 'Running task ' + i, status: 'running', taskStage: 'in_progress', lastPromptAt: Date.now() - i * 60000, pinned: false, sidebarOrder: null }); }
$&`);
      await route.fulfill({ response, body });
    });
    await page.setViewportSize({ width: 1280, height: 800 });
    await open(page);
    await expect(section(page, 'active').locator('.task-item')).toHaveCount(34);
    const nav = page.locator('#navigation');
    const heading = toggle(page);
    const inView = async () => {
      const [h, n] = await Promise.all([heading.boundingBox(), nav.boundingBox()]);
      return h!.y >= n!.y && h!.y + h!.height <= n!.y + n!.height;
    };
    expect(await inView()).toBe(true);
    await nav.evaluate(node => { node.scrollTop = 0; });
    expect(await inView()).toBe(true);
    // Open, its rows scroll in their own capped panel; the list above still scrolls.
    await heading.click();
    await expect(section(page, 'completed').locator('.task-item')).toHaveCount(10);
    const list = section(page, 'completed').locator('.task-list');
    const capped = await list.evaluate(node => node.getBoundingClientRect().height <= innerHeight * 0.4 + 1);
    expect(capped).toBe(true);
    expect(await nav.evaluate(node => node.scrollHeight > node.clientHeight)).toBe(true);
    expect(await inView()).toBe(true);
    // ↑/↓ cross between the list above and the docked section.
    await heading.focus();
    await page.keyboard.press('ArrowUp');
    expect(await page.evaluate(() => Boolean(document.activeElement?.closest('[data-thread-group="completed"]')))).toBe(false);
    await page.keyboard.press('ArrowDown');
    await expect(heading).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(section(page, 'completed').locator('.task-item').first()).toBeFocused();
  });

  for (const [theme, wallpaper] of [['light', false], ['dark', false], ['light', true], ['dark', true]] as const) {
    test(`Settled shows the sidebar's own surface and rows never pass under it (${theme}${wallpaper ? ', wallpaper' : ''})`, async ({ page }) => {
      await page.addInitScript(([theme, wallpaper]) => { localStorage.setItem('pandacode.theme', theme); localStorage.setItem('pandacode.wallpaperPreferences', JSON.stringify({ version: 3, enabled: wallpaper, visibility: 20, blur: 0, set: 'automatic', pinned: null })); }, [theme, wallpaper] as const);
      await page.setViewportSize({ width: 1280, height: 640 });
      await open(page);
      // The compact list can now fit its default cap. Exercise a genuinely scrolling list.
      await showAllFinished(page);
      expect(await page.locator('.workspace').evaluate(node => node.hasAttribute('data-wallpaper'))).toBe(wallpaper);
      const dock = section(page, 'completed');
      // No fill of its own: solid, frosted and native sidebar materials all show through unchanged.
      await expect(dock).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await expect(dock).toHaveCSS('backdrop-filter', 'none');
      const nav = page.locator('#navigation');
      expect(await nav.evaluate(node => node.scrollHeight > node.clientHeight)).toBe(true);
      // The list's scrollport ends where the dock begins.
      const clip = await nav.evaluate(node => { const box = node.getBoundingClientRect(); return box.top + node.clientTop + node.clientHeight; });
      expect(Math.abs(clip - (await dock.boundingBox())!.y)).toBeLessThan(1);
    });
  }
});

test('every row keeps one indicator node: a state change fades and moves nothing', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('pandacode.sidebar.completedOpen', 'true'));
  await page.goto('/?sections');
  const unread = page.locator('#navigation .task-item[data-id="sections-review-1"]');
  await expect(unread.locator('.task-indicator.unread')).toHaveAttribute('aria-label', 'Unread');
  for (const rowLocator of await page.locator('#navigation .task-item').all()) await expect(rowLocator.locator('.task-indicator')).toHaveCount(1);

  // Mark as read: the same node loses its class and its colour fades; the age never moves.
  const age = () => unread.locator('.task-age').evaluate(el => { const box = el.getBoundingClientRect(), row = el.closest('.task-item')!.getBoundingClientRect(); return [box.left - row.left, box.top - row.top, box.width, row.height]; });
  const before = await age();
  await unread.locator('.task-indicator').evaluate(node => {
    (window as any).__indicator = node; (window as any).__faded = [];
    node.addEventListener('transitionrun', event => (window as any).__faded.push((event as TransitionEvent).propertyName));
  });
  await unread.hover();
  await page.locator('#task-row-sections-review-1 .task-more').click();
  await page.getByRole('menuitem', { name: 'Mark as read' }).click();
  await expect(unread).not.toHaveClass(/\bunread\b/);
  await page.mouse.move(0, 0);
  const after = await unread.locator('.task-indicator').evaluate(node => ({ same: node === (window as any).__indicator, faded: (window as any).__faded, cls: node.className, hidden: node.getAttribute('aria-hidden'), role: node.getAttribute('role') }));
  expect(after).toMatchObject({ same: true, cls: 'task-indicator', hidden: 'true', role: null });
  expect(after.faded).toContain('background-color');
  expect(await age()).toEqual(before);

  // Every state in the main list and the Settled dock: the slot's neighbours stay put, the paint changes.
  const states = ['running', 'attention', 'failed', 'limited', 'unread', ''];
  for (const selector of ['#navigation .pinned-group .task-item.task-oneline', '#navigation .completed-group .task-item.task-oneline']) {
    const results = await page.locator(selector).first().evaluate((item, states) => {
      const node = item.querySelector<HTMLElement>('.task-indicator')!, next = node.nextElementSibling!;
      return states.map(state => {
        node.className = `task-indicator ${state}`.trim();
        document.documentElement.style.setProperty('--ds-ease-in', '0s'); document.documentElement.style.setProperty('--ds-ease-out', '0s');
        const self = getComputedStyle(node), mark = getComputedStyle(node, '::before'), box = next.getBoundingClientRect(), row = item.getBoundingClientRect();
        return { state, place: [box.left, box.top, row.height], slot: self.width, dot: self.backgroundColor, mark: mark.backgroundColor, glyph: mark.maskImage };
      });
    }, states);
    const clear = 'rgba(0, 0, 0, 0)';
    for (const result of results) {
      expect(result.place).toEqual(results[0].place);
      expect(result.slot).toBe('6px');
      expect(result.dot === clear).toBe(result.state !== 'unread');
      expect(result.mark === clear).toBe(result.state === 'unread' || result.state === '');
      if (result.state === 'limited') expect(result.glyph).toContain('circle');
    }
    await page.evaluate(() => { document.documentElement.style.removeProperty('--ds-ease-in'); document.documentElement.style.removeProperty('--ds-ease-out'); });
  }
});

test('inline decisions keep sections flat and the open thread an inset card with a shadow', async ({ page }) => {
  await page.goto('/?sections');
  const row = page.locator('#navigation .task-item.selected').first();
  await expect(row).toBeVisible();
  const sections = page.locator('#navigation .task-group:not(.completed-group)');
  for (const panels of [sections, sections.locator(':scope > .task-list')]) {
    await expect(panels).toHaveCount(3);
    expect(await panels.evaluateAll(nodes => nodes.map(el => {
      const style = getComputedStyle(el);
      return [style.borderTopWidth, style.backgroundColor, style.boxShadow];
    }))).toEqual(Array(3).fill(['0px', 'rgba(0, 0, 0, 0)', 'none']));
  }
  const shadow = await row.evaluate(el => getComputedStyle(el).boxShadow);
  expect(shadow).toContain('inset');
  expect(shadow.split(/,\s*(?![^(]*\))/).length).toBeGreaterThan(1);
});

test.describe('group by project', () => {
  const groups = (page: Page) => page.locator('#navigation > .task-group').evaluateAll(list => list.map(g => (g as HTMLElement).dataset.threadGroup));
  const heading = (page: Page, project: string) => section(page, `project:${project}`).locator('.section-heading');
  const grouped = (page: Page) => page.addInitScript(() => localStorage.setItem('pandacode.sidebar.sort', JSON.stringify({ byProject: true })));
  const openGrouped = async (page: Page) => {
    await grouped(page);
    await page.goto('/?sections');
    await expect(section(page, 'project:project-1')).toBeVisible();
  };

  test('every project becomes a section with its counts, Chats stay apart and Settled stays docked', async ({ page }) => {
    await openGrouped(page);
    expect(await groups(page)).toEqual(['pinned', 'project:project-1', 'project:project-2', 'chats', 'completed']);
    await expect(heading(page, 'project-1').locator('.project-name')).toHaveText('orbit');
    await expect(heading(page, 'project-1').locator('.project-stats')).toHaveText('1 running · 14 active · 7 finished');
    await expect(heading(page, 'project-2').locator('.project-stats')).toHaveText('1 running · 5 active · 5 finished');
    await expect(page.getByRole('region', { name: 'orbit', exact: true })).toBeVisible();
    await expect(section(page, 'active')).toHaveCount(0);
    await expect(section(page, 'review')).toHaveCount(0);
    expect(await ids(page, 'project:project-1')).toEqual(['sections-running', 'sections-limited', 'session-1', 'sections-review-1', 'session-2', 'session-3']);
    expect(await ids(page, 'project:project-2')).toEqual(['sections-approval', 'sections-failed', 'sections-review-2', 'sections-long', 'session-4']);
    expect(await ids(page, 'chats')).toEqual(['sections-chat', 'sections-chat-2', 'sections-chat-3', 'sections-chat-4']);
    expect(await ids(page, 'pinned')).toEqual(['sections-pinned']);
    await expect(toggle(page)).toContainText('12');
    for (const id of ['sections-running', 'sections-review-2', 'sections-chat']) await expect(row(page, id)).toHaveCount(1);
  });

  test('project headings stay alphabetical while settling several chats', async ({ page }) => {
    await page.addInitScript(() => { (window as any).__previewInterrupted = ['sections-running']; });
    await openGrouped(page);
    const order = ['pinned', 'project:project-1', 'project:project-2', 'chats', 'completed'];
    expect(await groups(page)).toEqual(order);
    for (const [id, title, project] of [
      ['sections-review-1', 'Fix the flaky filter test', 'project-1'],
      ['sections-review-2', 'Write the release notes', 'project-2'],
    ]) {
      await row(page, id).hover();
      await action(page, `Settle: ${title}`).click();
      await expect(section(page, `project:${project}`).locator(`[data-id="${id}"]`)).toHaveCount(0);
      expect(await groups(page)).toEqual(order);
    }
  });

  test('Sort and view turns it on and off and saves it with the sort', async ({ page }) => {
    await page.addInitScript(() => { if (!localStorage.getItem('pandacode.sidebar.sort')) localStorage.setItem('pandacode.sidebar.sort', JSON.stringify({ tasks: 'recent' })); });
    await open(page);
    await expect(section(page, 'active')).toHaveCount(1);
    await page.getByRole('button', { name: 'Sort and view', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Sort and view', exact: true });
    await expect(dialog.getByRole('menuitemradio', { name: /Group by project/ })).toHaveAttribute('aria-checked', 'false');
    await dialog.getByRole('menuitemradio', { name: /Group by project/ }).click();
    await expect(dialog).toBeHidden();
    await expect(section(page, 'project:project-1')).toHaveCount(1);
    await expect(section(page, 'active')).toHaveCount(0);
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('pandacode.sidebar.sort')!))).toMatchObject({ tasks: 'recent', byProject: true });
    await page.reload();
    await expect(section(page, 'project:project-1')).toHaveCount(1);
    await page.getByRole('button', { name: 'Sort and view', exact: true }).click();
    await expect(dialog.getByRole('menuitemradio', { name: /Group by project/ })).toHaveAttribute('aria-checked', 'true');
    await dialog.getByRole('menuitemradio', { name: /Group by project/ }).click();
    await expect(section(page, 'project:project-1')).toHaveCount(0);
    await expect(section(page, 'active')).toHaveCount(1);
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('pandacode.sidebar.sort')!))).toMatchObject({ tasks: 'recent', byProject: false });
  });

  test('a project section folds from its heading and stays folded after reload; Show more reaches its other tasks', async ({ page }) => {
    await openGrouped(page);
    const fold = heading(page, 'project-1');
    await expect(fold).toHaveAttribute('aria-expanded', 'true');
    await section(page, 'project:project-1').getByRole('button', { name: 'Show 7 more', exact: true }).click();
    await expect(section(page, 'project:project-1').locator('.task-item')).toHaveCount(13);
    await section(page, 'project:project-1').getByRole('button', { name: 'Show less', exact: true }).click();
    await expect(section(page, 'project:project-1').locator('.task-item')).toHaveCount(6);
    await fold.click();
    await expect(fold).toHaveAttribute('aria-expanded', 'false');
    await expect(section(page, 'project:project-1').locator('.task-item')).toHaveCount(0);
    await expect(fold.locator('.project-stats')).toBeVisible();
    await page.reload();
    await expect(heading(page, 'project-1')).toHaveAttribute('aria-expanded', 'false');
    await expect(heading(page, 'project-2')).toHaveAttribute('aria-expanded', 'true');
  });

  test('the text filter still narrows the sections and their counts', async ({ page }) => {
    await openGrouped(page);
    await page.getByRole('searchbox', { name: 'Filter tasks', exact: true }).fill('release notes');
    expect(await groups(page)).toEqual(['project:project-2']);
    expect(await ids(page, 'project:project-2')).toEqual(['sections-review-2']);
    await expect(heading(page, 'project-2').locator('.project-stats')).toHaveText('0 running · 1 active · 0 finished');
  });

  test('a chosen project keeps today’s single list without sections', async ({ page }) => {
    await grouped(page);
    await page.addInitScript(() => localStorage.setItem('pandacode.projectFilter', 'project-1'));
    await open(page);
    await expect(page.locator('#navigation .project-stats')).toHaveCount(0);
    await expect(section(page, 'active')).toHaveCount(1);
    await expect(section(page, 'review')).toHaveCount(1);
    expect(await ids(page, 'active')).toEqual(['sections-running', 'sections-limited']);
  });
});

test('New task reads in full at the default sidebar width', async ({ page }) => {
  for (const width of [1280, 1440, 1920]) {
    await page.setViewportSize({ width, height: 900 });
    await open(page);
    const label = page.locator('.sidebar-actions .new-task-button > span');
    await expect(label).toBeVisible();
    expect(await label.evaluate(el => el.scrollWidth - el.clientWidth), `${width}px window`).toBeLessThanOrEqual(0);
  }
});

test('the Progress view tells what the agent said, did and is doing, newest first', async ({ page }) => {
  await open(page);
  await page.evaluate(() => {
    const at = Date.now() - 600_000, tool = (id: number, command: string) => ({ id, sessionId: 'sections-running', role: 'tool', createdAt: at + id,
      content: JSON.stringify({ type: 'tool_activity', version: 1, id: 'step-' + id, name: 'Bash', status: 'completed', input: JSON.stringify({ command }), output: '' }) });
    (window as any).__previewSaveMessages('sections-running', [
      { id: 900001, sessionId: 'sections-running', role: 'user', content: 'Check the totals', createdAt: at },
      { id: 900002, sessionId: 'sections-running', role: 'assistant', content: 'The total is off by R$ 59,80.', createdAt: at + 60_000 },
      ...Array.from({ length: 130 }, (_, index) => tool(900003 + index, 'ls')),
      { id: 900200, sessionId: 'sections-running', role: 'assistant', content: 'Fixed the `total`. Publishing.', createdAt: at + 300_000 },
    ]);
  });
  await row(page, 'sections-running').click();
  const add = page.locator('#inspector [data-action="inspector-add-tab"]');
  if (!await add.isVisible()) await page.locator('#inspector-toggle').click();
  await add.click();
  await page.getByRole('menu', { name: 'Open view' }).getByRole('menuitem', { name: 'Progress', exact: true }).press('Enter');
  const work = page.locator('#inspector .turn-work');
  await expect(work.locator('.turn-work-request')).toContainText('Check the totals');
  await expect(work.locator('.turn-work-latest')).toHaveText('Fixed the total. Publishing.');
  const steps = page.locator('#inspector .turn-steps').getByRole('listitem');
  await expect(steps).toHaveCount(1);
  await expect(steps.nth(0)).toContainText('The total is off by R$ 59,80.');
  await expect(steps.nth(0)).toContainText('Ran 130 commands');
  await expect(steps.nth(0)).toContainText('4m 0s');
  await page.evaluate(() => (window as any).__previewEmit('agent-event', { sessionId: 'sections-running', kind: 'text', text: 'Live on the site now.' }));
  await expect(work.locator('.turn-work-latest')).toHaveText('Live on the site now.', { timeout: 10_000 });
  await expect(steps).toHaveCount(2);
});

test('the Progress view shows what each agent does, what it found and where to look', async ({ page }) => {
  await page.addInitScript(() => { if (!localStorage.getItem('pandacode.inspector.tabs')) localStorage.setItem('pandacode.inspector.tabs', JSON.stringify({ open: ['changes'], selected: 'changes' })); });
  await open(page);
  await page.evaluate(() => {
    const at = Date.now() - 30 * 60_000, agent = (id: string, name: string, status: string, response: string, quiet = 0, tools: unknown[] = []) => ({
      id: 'run:' + id, name, model: '', status, prompt: 'Do the ' + name, response, error: '', tools, startedAt: at + 1000, updatedAt: Date.now() - quiet });
    (window as any).__previewSaveMessages('sections-running', [{ id: 900301, sessionId: 'sections-running', role: 'user', content: 'Fix the checkout', createdAt: at }]);
    (window as any).__previewSaveSubagents('sections-running', [
      agent('a', 'Totals builder', 'running', 'Moving the total to the server.', 0, [{ id: 't', name: 'Bash', status: 'running', input: JSON.stringify({ command: 'npm test', description: 'Run the checkout tests' }), output: '' }]),
      agent('b', 'Slow builder', 'running', 'Waiting for the build.', 12 * 60_000),
      agent('c', 'Totals reviewer', 'completed', '**REPROVADO**\n\nThe discount is applied twice.'),
      agent('d', 'Copy editor', 'completed', 'Rewrote the empty cart message.'),
    ]);
  });
  await row(page, 'sections-running').click();
  const tab = page.locator('#inspector .inspector-tab[data-view="time"]');
  if (!await tab.isVisible()) await page.locator('#inspector-toggle').click();
  await expect(tab).toContainText('Progress');
  const agentRow = (name: string) => page.locator('#inspector .turn-work li').filter({ hasText: name });
  await expect(agentRow('Totals builder')).toHaveAttribute('data-tone', 'live');
  await expect(agentRow('Totals builder')).toContainText('Now: Run the checkout tests');
  await expect(agentRow('Slow builder')).toContainText('No news for 12m');
  await expect(agentRow('Totals reviewer')).toHaveAttribute('data-tone', 'fixes');
  await expect(agentRow('Totals reviewer')).toContainText('The discount is applied twice.');
  await expect(agentRow('Copy editor')).toContainText('Rewrote the empty cart message.');
  const starts = await page.locator('#inspector .turn-work-name').evaluateAll(names => names.map(name => Math.round(name.getBoundingClientRect().left)));
  expect(new Set(starts).size).toBe(1);
  await expect(page.locator('#inspector .turn-work')).toContainText('1 agent working · 1 quiet · 1 asked for fixes · 1 done');
  expect(await page.locator('#inspector-content').evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(0);
  await page.getByRole('button', { name: /^New task/ }).first().click();
  await expect(page.locator('#inspector .turn-work')).toHaveText('Progress shows here once the agent starts.');
});

test('shows the live phase and breaks down the same turn in the inspector', async ({ page }) => {
  await open(page);
  const task = row(page, 'sections-running');
  await task.click();
  const clock = task.locator('.task-runtime');
  const startedAt = Date.now() - 180_000;
  const sample = (phase: 'model' | 'tool' | 'decision' | 'finished', totalMs: number) => page.evaluate(data => {
    (window as any).__previewEmit('agent-event', { sessionId: 'sections-running', kind: 'run_timing', text: '', data });
  }, { phase, startedAt, totalMs, toolMs: 45_000, modelMs: 60_000, decisionMs: 15_000, toolName: 'cargo test' });

  await sample('model', 145_000);
  await expect(clock).toHaveAttribute('data-timing-phase', 'model');
  await expect(task).toHaveAccessibleName(/Agent/);
  await sample('tool', 150_000);
  await expect(clock).toHaveAttribute('data-timing-phase', 'tool');
  await expect(task).toHaveAccessibleName(/Tool.*cargo test/);
  await sample('decision', 160_000);
  await expect(clock).toHaveAttribute('data-timing-phase', 'decision');
  await expect(task).toHaveAccessibleName(/Your decision/);

  const add = page.locator('#inspector [data-action="inspector-add-tab"]');
  if (!await add.isVisible()) await page.locator('#inspector-toggle').click();
  await add.click();
  const timeView = page.getByRole('menu', { name: 'Open view' }).getByRole('menuitem', { name: 'Progress', exact: true });
  await timeView.press('Enter');
  const timing = page.locator('#inspector .run-timing-panel');
  await expect(timing.getByText('Agent (est.)', { exact: true })).toBeVisible();
  await page.evaluate(() => (window as any).__previewSetStatus('sections-running', 'idle'));
  await expect(clock).toHaveCount(0);
  await page.clock.setFixedTime(new Date(Date.now() + 5_000));
  await page.locator('#inspector-toggle').click();
  await page.locator('#inspector-toggle').click();
  await expect(timing.locator('[data-time-value="totalMs"]')).toHaveText('2m 40s');
  await sample('finished', 180_000);
  await expect(timing.locator('[data-time-value="toolMs"]')).toHaveText('45s');
  await expect(timing.locator('[data-time-value="modelMs"]')).toHaveText('1m 0s');
  await expect(timing.locator('[data-time-value="decisionMs"]')).toHaveText('15s');
  await expect(timing.locator('[data-time-value="otherMs"]')).toHaveText('1m 0s');
  await expect(timing.locator('[data-time-value="totalMs"]')).toHaveText('3m 0s');
});
