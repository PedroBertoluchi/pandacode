import { expect, test, type Page } from '@playwright/test';

// ?central seeds three projects (Tibia, BAMemory, Marcalle) beside the leader of ?leadtree. PANDACODE_SHOTS=<dir> saves screenshots.
async function open(page: Page, colorScheme: 'light' | 'dark' = 'light'): Promise<void> {
  await page.addInitScript(theme => { localStorage.setItem('pandacode.theme', theme); localStorage.setItem('pandacode.central', 'true'); }, colorScheme);
  await page.goto('/?central');
  await expect(page.locator('.central-entry')).toBeVisible({ timeout: 20_000 });
}
const studioDraftText = 'Keep this draft on Studio';

async function openRemoteDraft(page: Page) {
  await page.goto('/?central&offline-mirror');
  await page.waitForFunction(() => typeof (window as any).__previewMirrorSocket === 'function');
  await page.evaluate(() => {
    const preview = window as any;
    preview.__previewMirrorSocket(true);
    preview.__remoteOnline('dev-studio', true);
  });

  await page.locator('.task-item[data-id="session-1"]').click();
  await page.locator('.new-task-button').click();
  await expect(page.locator('#welcome-project')).toHaveText('orbit');
  const composer = page.locator('#composer');
  const prompt = composer.locator('#prompt');
  await expect(prompt).toHaveAttribute('data-session-id', /^(?!pending-draft:|session-1$).+/);
  await composer.locator('#composer-computer').click();
  await page.getByRole('menuitemradio', { name: 'Studio iMac' }).click();
  await prompt.fill(studioDraftText);
  const send = composer.getByRole('button', { name: 'Send message', exact: true });
  await expect(send).toBeEnabled();
  return { composer, prompt, send };
}

const shot = async (page: Page, name: string) => { if (process.env.PANDACODE_SHOTS) await page.screenshot({ path: process.env.PANDACODE_SHOTS + '/' + name + '.png' }); };

test.describe('Central', () => {
  test.setTimeout(60_000);
  test('the entry sits above the project controls and its badge counts what needs you', async ({ page }) => {
    await open(page);
    const entry = page.locator('.sidebar-central');
    const [entryTop, actionsTop] = await Promise.all([entry.boundingBox(), page.locator('.sidebar-actions').boundingBox()]);
    expect(entryTop!.y).toBeLessThan(actionsTop!.y);
    await expect(page.locator('.central-badge')).toHaveText(/^[1-9]/);
  });

  test('the saved pending decision on an offline computer stays in Needs you', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('pandacode.central', 'true'));
    await page.goto('/?central&offline-mirror');
    await expect(page.locator('.central-entry')).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('.central-badge')).toHaveText('2');
    await page.locator('.central-entry').click();
    const pending = page.locator('#central-board [data-strip="needs"] [data-id="central-b1"]');
    await expect(pending).toContainText('Posicionamento needs you');
    await expect(pending).toContainText('Offline');
    await shot(page, 'central-pendencia-offline');
    await pending.click();
    await expect(page.locator('#composer-area .composer-computer-fixed')).toContainText('Offline');
    await page.evaluate(() => (window as any).__previewOfflineDecisions());
    const input = page.locator('.agent-input');
    await expect(input.getByText('Which option should I use?')).toBeVisible();
    await input.getByRole('radio', { name: 'First', exact: true }).check();
    const next = input.getByRole('button', { name: 'Next', exact: true });
    await expect(next).toBeEnabled({ timeout: 2500 });
    await next.click();
    await expect(input.getByText('Which part should I review?')).toBeVisible();
    const choice = input.getByRole('radio', { name: 'Output', exact: true });
    await choice.check();
    const submit = input.getByRole('button', { name: 'Submit', exact: true });
    await expect(submit).toBeDisabled();
    await expect(input.getByRole('button', { name: 'Skip', exact: true })).toBeDisabled();
    const approval = page.locator('#approval-bar');
    await expect(approval).toContainText('Review the test output');
    await expect(approval.getByRole('button', { name: 'Approve', exact: true })).toBeDisabled();
    await expect(approval.getByRole('button', { name: 'Deny', exact: true })).toBeDisabled();
    await shot(page, 'decisoes-pc-offline');

    await page.waitForFunction(() => typeof (window as any).__previewMirrorSocket === 'function');
    await page.evaluate(() => {
      const preview = window as any;
      preview.__previewMirrorSocket(true);
      preview.__remoteOnline('dev-studio', true);
    });
    await expect(submit).toBeEnabled();
    await expect(choice).toBeChecked();

    await page.evaluate(() => (window as any).__previewMirrorSocket(false));
    await expect(submit).toBeDisabled();
    await page.evaluate(() => {
      const preview = window as any;
      preview.__remoteDevicesFailures = 5;
      preview.__previewMirrorSocket(true);
    });
    await page.waitForFunction(() => (window as any).__remoteDevicesFailures < 5);
    await expect(submit).toBeDisabled();
    await expect(approval.getByRole('button', { name: 'Approve', exact: true })).toBeDisabled();
    await page.evaluate(() => (window as any).__previewEmit('remote://presence', [
      { id: 'dev-studio', name: 'Studio iMac', platform: 'macOS', host: true, current: false, online: true },
    ]));
    await expect(submit).toBeDisabled();
    await expect(approval.getByRole('button', { name: 'Approve', exact: true })).toBeDisabled();
    await page.locator('.task-item[data-id="central-idle-mirror"]').click();
    await expect(page.locator('#composer .remote-composer-retry')).toBeVisible({ timeout: 2500 });
    await expect(page.locator('#composer').getByRole('button', { name: 'Send message', exact: true })).toHaveCount(0);
    await page.locator('.task-item[data-id="central-b1"]').click();

    await page.evaluate(() => {
      const preview = window as any;
      preview.__remoteDevicesFailures = 0;
      preview.__remoteOnline('dev-studio', true);
    });
    await expect(submit).toBeEnabled();
    await expect(choice).toBeChecked();
    await input.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(input.getByRole('radio', { name: 'First', exact: true })).toBeChecked();
  });

  test('a remote draft waits for its computer and survives signing out', async ({ page }) => {
    const { composer, prompt, send } = await openRemoteDraft(page);

    await page.evaluate(() => { (window as any).__remoteRepoCheckManual = true; });
    await send.click();
    await page.waitForFunction(() => typeof (window as any).__remoteRepoCheckRelease === 'function');
    expect(await page.evaluate(() => (window as any).__remoteRepoChecks.at(-1).projectId)).toBe('project-1');
    await page.evaluate(() => {
      const preview = window as any;
      preview.__previewMirrorSocket(false);
      preview.__remoteRepoCheckRelease();
    });
    const retry = composer.getByRole('button', { name: 'Retry connection', exact: true });
    await expect(retry).toBeVisible();
    await expect(send).toHaveCount(0);
    await prompt.press('Enter');
    await expect(prompt).toHaveValue(studioDraftText);

    await page.evaluate(() => {
      const preview = window as any;
      preview.__remoteStartListenManual = true;
      preview.__previewMirrorSocket(true);
      preview.__remoteOnline('dev-studio', true);
    });
    await expect(send).toBeEnabled();
    await send.click();
    await page.waitForFunction(() => typeof (window as any).__remoteStartListenRelease === 'function');
    await page.evaluate(() => {
      const preview = window as any;
      preview.__previewMirrorSocket(false);
      preview.__remoteStartListenRelease();
    });
    await expect(retry).toBeVisible();
    await expect(prompt).toHaveValue(studioDraftText);

    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByRole('tab', { name: 'Connections', exact: true }).click();
    await page.getByRole('tab', { name: 'Remote access' }).click();
    const panel = page.getByRole('tabpanel', { name: 'Remote access' });
    await panel.getByRole('button', { name: 'Sign out', exact: true }).click();
    await expect(panel.getByRole('button', { name: 'Sign in with GitHub' })).toBeVisible();
    await page.getByRole('button', { name: /^back/i }).click();
    await expect(page.locator('.remote-missing-note').getByRole('button', { name: 'Choose another' })).toBeVisible();
    await expect(send).toHaveCount(0);
    await expect(prompt).toHaveValue(studioDraftText);
    expect(await page.evaluate(() => (window as any).__remoteStarts?.length ?? 0)).toBe(0);
  });

  test('Stop restores the remote draft before dispatch', async ({ page }) => {
    const { composer, prompt, send } = await openRemoteDraft(page);
    await page.evaluate(() => { (window as any).__remoteStartListenManual = true; });
    await send.click();
    await page.waitForFunction(() => typeof (window as any).__remoteStartListenRelease === 'function');
    try {
      await composer.getByRole('button', { name: 'Stop task', exact: true }).click();
      await expect(prompt).toHaveValue(studioDraftText);
    } finally {
      await page.evaluate(() => (window as any).__remoteStartListenRelease());
    }
    await expect(send).toBeEnabled();
    expect(await page.evaluate(() => {
      const preview = window as any;
      return { starts: preview.__remoteStarts?.length ?? 0, cancels: preview.__remoteCancelStarts?.length ?? 0 };
    })).toEqual({ starts: 0, cancels: 0 });
  });

  for (const [scheme, width] of [['light', 1280], ['dark', 1280], ['light', 900], ['dark', 900]] as const) test(`the board has a card per project with counts, a leader and its latest events (${scheme} ${width})`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await open(page, scheme);
    await page.locator('.central-entry').click();
    const board = page.locator('#central-board');
    await expect(board.locator('.central-card')).toHaveCount(4);
    const bam = board.locator('.central-card', { hasText: 'BAMemory' });
    await expect(bam.locator('.central-count[data-kind=needs] .central-num')).toHaveText('1');
    await expect(bam.locator('.central-count[data-kind=failed] .central-num')).toHaveText('1');
    await expect(bam.locator('.central-event', { hasText: 'Posicionamento needs you' })).toBeVisible();
    await expect(board.locator('.central-card', { hasText: 'Tibia' }).locator('.central-event', { hasText: 'Talentos finished 5 min ago' })).toBeVisible();
    await expect(board.locator('.central-leader .central-progress').first()).toContainText(' of ');
    await expect(board.locator('.central-attention .central-event').first()).toBeVisible();
    await shot(page, `central-${scheme}-${width}`);
    expect(await board.locator('.central-scroll').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  });

  test('Needs you and Failed are separate strips, the crown is gold and the last card clears the composer', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await open(page);
    await page.locator('.central-entry').click();
    const board = page.locator('#central-board');
    await expect(board.locator('[data-strip=needs] .central-event')).toHaveCount(1);
    await expect(board.locator('[data-strip=failed] .central-event')).toHaveCount(1);
    await expect(board.locator('[data-strip=needs] .central-card-title')).toHaveText('Needs you');
    await expect(board.locator('[data-strip=failed] .central-card-title')).toHaveText('Failed');
    await expect(page.locator('.central-badge')).toHaveText('2');
    const crown = await board.locator('.central-crown').first().evaluate(el => getComputedStyle(el).color);
    expect(crown).toBe('rgb(200, 146, 26)');
    await board.locator('.central-scroll').evaluate(el => { el.scrollTop = el.scrollHeight; });
    const [last, composer] = await Promise.all([board.locator('.central-card').last().boundingBox(), board.locator('.central-ask').boundingBox()]);
    expect(Math.max(...(await board.locator('.central-card').evaluateAll(cards => cards.map(card => card.getBoundingClientRect().bottom))))).toBeLessThanOrEqual(composer!.y);
    expect(last).not.toBeNull();
  });

  test('a click on an event opens that task and leaves the board', async ({ page }) => {
    await open(page);
    await page.locator('.central-entry').click();
    await page.locator('#central-board .central-card', { hasText: 'Tibia' }).locator('.central-event', { hasText: 'Talentos' }).click();
    await expect(page.locator('#central-board')).toBeHidden();
    await expect(page.locator('#transcript')).toBeVisible();
  });

  test('Central is off until Settings turns it on', async ({ page }) => {
    await page.addInitScript(() => localStorage.removeItem('pandacode.central'));
    await page.goto('/?central');
    await expect(page.locator('#navigation')).toBeAttached({ timeout: 20_000 });
    await expect(page.locator('.sidebar-central')).toBeHidden();
    await expect(page.locator('#central-board')).toBeHidden();
  });

  test('asking Central opens its own conversation and keeps it out of the sidebar', async ({ page }) => {
    await open(page);
    await page.locator('.central-entry').click();
    await page.locator('#central-prompt').fill('What needs me today?');
    await page.locator('.central-ask .primary-button').click();
    await expect(page.locator('#central-board')).toBeHidden();
    await expect(page.locator('#navigation .task-item', { hasText: 'Central' })).toHaveCount(0);
  });
});
