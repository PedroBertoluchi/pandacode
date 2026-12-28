import { expect, test, type Page } from '@playwright/test';

async function openGroupedWithLimits(page: Page, theme: 'light' | 'dark' = 'dark', sidebarWidth = 280): Promise<void> {
  await page.addInitScript(({ theme, sidebarWidth }) => {
    localStorage.setItem('pandacode.theme', theme);
    localStorage.setItem('pandacode.sidebarWidth', String(sidebarWidth));
    localStorage.setItem('pandacode.sidebar.sort', JSON.stringify({ tasks: 'manual', projects: 'recent', perProject: 6, group: 'project', byProject: true }));
  }, { theme, sidebarWidth });
  await page.route('**/src/preview.ts*', async route => {
    const response = await route.fetch();
    const source = await response.text();
    const extra = `
const limReset = Date.now() + 2 * 24 * 3600_000;
sessions.push(
  { id: 'lim-p1-1', projectId: 'project-1', title: 'WhatsApp reply 1', provider: 'claude', model: 'sonnet', mode: 'ask', status: 'error', taskStage: 'in_progress', createdAt: now - 3600_000, updatedAt: now - 3600_000, lastPromptAt: now - 3600_000, lastResponseAt: null, archived: false, worktreePath: null, resumeId: null, limitedAt: now - 1000, limitedUntil: limReset, resumeAtReset: false },
  { id: 'lim-p1-2', projectId: 'project-1', title: 'WhatsApp reply 2', provider: 'claude', model: 'sonnet', mode: 'ask', status: 'error', taskStage: 'in_progress', createdAt: now - 3500_000, updatedAt: now - 3500_000, lastPromptAt: now - 3500_000, lastResponseAt: null, archived: false, worktreePath: null, resumeId: null, limitedAt: now - 1000, limitedUntil: limReset, resumeAtReset: false },
  { id: 'lim-p1-3', projectId: 'project-1', title: 'SEO weekly check', provider: 'claude', model: 'sonnet', mode: 'ask', status: 'error', taskStage: 'in_progress', createdAt: now - 3400_000, updatedAt: now - 3400_000, lastPromptAt: now - 3400_000, lastResponseAt: null, archived: false, worktreePath: null, resumeId: null, limitedAt: now - 1000, limitedUntil: limReset, resumeAtReset: false },
  { id: 'lim-p1-pinned', projectId: 'project-1', title: 'Pinned limited task', provider: 'claude', model: 'sonnet', mode: 'ask', status: 'error', taskStage: 'in_progress', pinned: true, createdAt: now - 3300_000, updatedAt: now - 3300_000, lastPromptAt: now - 3300_000, lastResponseAt: null, archived: false, worktreePath: null, resumeId: null, limitedAt: now - 1000, limitedUntil: limReset, resumeAtReset: false },
  { id: 'lim-p2-1', projectId: 'project-2', title: 'Codex follow-up 1', provider: 'codex', model: 'gpt-5', mode: 'ask', status: 'error', taskStage: 'in_progress', createdAt: now - 3200_000, updatedAt: now - 3200_000, lastPromptAt: now - 3200_000, lastResponseAt: null, archived: false, worktreePath: null, resumeId: null, limitedAt: now - 1000, limitedUntil: limReset, resumeAtReset: false },
  { id: 'lim-p2-2', projectId: 'project-2', title: 'Codex follow-up 2', provider: 'codex', model: 'gpt-5', mode: 'ask', status: 'error', taskStage: 'in_progress', createdAt: now - 3100_000, updatedAt: now - 3100_000, lastPromptAt: now - 3100_000, lastResponseAt: null, archived: false, worktreePath: null, resumeId: null, limitedAt: now - 1000, limitedUntil: limReset, resumeAtReset: false },
  { id: 'lim-p2-wait', projectId: 'project-2', title: 'Waiting for reset', provider: 'claude', model: 'sonnet', mode: 'ask', status: 'error', taskStage: 'in_progress', createdAt: now - 3000_000, updatedAt: now - 3000_000, lastPromptAt: now - 3000_000, lastResponseAt: null, archived: false, worktreePath: null, resumeId: null, limitedAt: now - 1000, limitedUntil: limReset, resumeAtReset: true },
);
`;
    const body = source.replace('sessions[2].issue =', `${extra}\nsessions[2].issue =`);
    if (body === source) throw new Error('Could not seed limited tasks into preview.ts');
    await route.fulfill({ response, body });
  });
  await page.goto('/');
  await page.locator('#navigation .task-item').first().waitFor();
  await expect(page.locator('#navigation [data-limited-all]')).toBeVisible();
}

test('folds limited tasks per folder, clears one folder with Undo, and clears all from the global bar and menu', async ({ page }) => {
  await openGroupedWithLimits(page);
  const allBar = page.locator('#navigation [data-limited-all]');
  await expect(allBar).toContainText('5 limited · 2 folders');

  const p1 = page.locator('#navigation [data-thread-group="project:project-1"]');
  const p2 = page.locator('#navigation [data-thread-group="project:project-2"]');
  await expect(p1.locator('.limited-toggle')).toHaveAttribute('aria-expanded', 'false');
  await expect(p1.locator('.limited-toggle')).toContainText('3 limited');
  await expect(p2.locator('.limited-toggle')).toContainText('2 limited');
  // Normal tasks remain visible while limited ones are collapsed.
  await expect(p1.locator('.task-item[data-id="session-1"]')).toBeVisible();
  await expect(p1.locator('.task-item[data-id="lim-p1-1"]')).toHaveCount(0);

  // Expanding reveals the folded limited rows.
  await p1.locator('.limited-toggle').click();
  await expect(p1.locator('.limited-toggle')).toHaveAttribute('aria-expanded', 'true');
  await expect(p1.locator('.task-item[data-id="lim-p1-1"]')).toBeVisible();

  // Clear only project-1: project-2 stays, global bar disappears, pinned and resumeAtReset stay untouched.
  await p1.getByRole('button', { name: 'Clear 3 limited tasks in orbit', exact: true }).click();
  await expect(page.locator('.toast')).toContainText('Settled 3 limited tasks');
  await expect(p1.locator('.limited-bar')).toHaveCount(0);
  await expect(p2.locator('.limited-toggle')).toContainText('2 limited');
  await expect(allBar).toHaveCount(0);
  await expect(page.locator('#navigation .task-item[data-id="lim-p1-pinned"]')).toHaveCount(1);
  await expect(page.locator('#navigation .task-item[data-id="lim-p2-wait"]')).toHaveCount(1);

  // Undo restores project-1's 3 limited tasks and the global bar.
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(allBar).toContainText('5 limited · 2 folders');
  await expect(p1.locator('.limited-toggle')).toContainText('3 limited');

  // Clear all from the Sort and view menu clears both folders at once.
  await page.getByRole('button', { name: 'Sort and view', exact: true }).click();
  await page.getByRole('menuitemradio', { name: 'Clear all limited', exact: true }).click();
  await expect(page.locator('.toast')).toContainText('Settled 5 limited tasks');
  await expect(page.locator('#navigation .limited-bar')).toHaveCount(0);
  await expect(page.locator('#navigation .task-item[data-id="lim-p1-pinned"]')).toHaveCount(1);
  await expect(page.locator('#navigation .task-item[data-id="lim-p2-wait"]')).toHaveCount(1);
});

for (const theme of ['light', 'dark'] as const) {
  for (const width of [235, 190]) {
    test(`limited bars fit without horizontal overflow at ${width}px in ${theme} mode`, async ({ page }) => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await openGroupedWithLimits(page, theme, width);
      const sidebar = page.locator('.workspace > .sidebar');
      const overflow = await sidebar.evaluate(el => [el, ...el.querySelectorAll('#navigation, .limited-bar, .limited-toggle, .limited-clear')]
        .filter(node => node.scrollWidth > node.clientWidth + 1)
        .map(node => node.className));
      expect(overflow).toEqual([]);
      const boxes = await page.locator('#navigation .limited-clear').evaluateAll(els => els.map(el => ({ h: el.getBoundingClientRect().height, w: el.getBoundingClientRect().width })));
      for (const box of boxes) {
        expect(box.h).toBeGreaterThanOrEqual(24);
        expect(box.w).toBeGreaterThanOrEqual(24);
      }
    });
  }
}
