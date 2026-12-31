import { expect, test, type Page } from '@playwright/test';
import { pathToFileURL } from 'node:url';

const conferirPath = 'C:/Users/Thank/.claude/skills/ui-review-gate/scripts/conferir-saida.mjs';

async function loadConferir() {
  const mod = await import(pathToFileURL(conferirPath).href);
  return mod.conferirSaidas as (
    page: Page,
    options: {
      nome: string;
      abrir: () => Promise<void>;
      campo: () => ReturnType<Page['locator']>;
      saidas?: Record<string, () => Promise<unknown>>;
      ficou?: (marca: string) => Promise<boolean>;
      perguntou?: () => Promise<boolean>;
    },
  ) => Promise<string[]>;
}

const showView = async (page: Page, name: string) => {
  await page.getByRole('button', { name: /^Workspace view: / }).click();
  await page.getByRole('menuitemradio', { name, exact: true }).click();
};

const prompt = (page: Page) => page.getByRole('textbox', { name: 'Message your coding agent', exact: true });

test.describe('texto digitado nunca se perde', () => {
  test('P0-1: editar mensagem na fila sobrevive a Escape, troca de thread e recarregar', async ({ page }) => {
    const conferirSaidas = await loadConferir();
    await page.route('**/src/preview.ts*', async route => {
      const response = await route.fetch();
      const source = await response.text();
      const body = source.replace(/switch\s*\(command\)\s*\{/, `
        if (command === 'send_message' && window.__holdAgent) { session(args.sessionId).status = 'running'; return; }
        switch (command) {`);
      await route.fulfill({ response, body });
    });
    await page.addInitScript(() => { (window as any).__holdAgent = true; });
    await page.goto('/');
    await expect(prompt(page)).toBeEnabled();
    await prompt(page).fill('Build task');
    await prompt(page).press('Enter');
    await expect(page.getByRole('button', { name: 'Stop task', exact: true })).toBeVisible();
    await prompt(page).fill('Original queued');
    await prompt(page).press('Enter');
    await expect(page.locator('.queue-row')).toHaveCount(1);

    const perdidas = await conferirSaidas(page, {
      nome: 'pandacode-queue-edit',
      abrir: async () => {
        if (!page.url().includes('127.0.0.1')) await page.goto('/');
        await expect(prompt(page)).toBeEnabled({ timeout: 10000 });
        const queueRow = page.locator('.queue-row').first();
        await expect(queueRow).toBeVisible();
        const editor = page.locator('.queue-edit');
        if (!(await editor.isVisible())) {
          await page.getByRole('button', { name: 'Edit queued message 1' }).click();
        }
        await expect(editor).toBeVisible();
      },
      campo: () => page.locator('.queue-edit'),
      saidas: {
        trocarThread: async () => {
          await page.locator('.task-item[data-id="session-2"]').click();
          await expect(prompt(page)).toHaveAttribute('data-session-id', 'session-2');
          await page.locator('.task-item[data-id="session-1"]').click();
        },
        clicarMesmoLapis: async () => {
          await page.locator('.queue-row').first().dispatchEvent('click');
        },
      },
    });
    expect(perdidas).toEqual([]);
  });

  test('P0-2: Add task e Task details preservam texto em X, Escape, clique fora, Settings e recarregar', async ({ page }) => {
    test.setTimeout(90_000);
    const conferirSaidas = await loadConferir();
    await page.goto('/');
    await expect(prompt(page)).toBeEnabled();
    await showView(page, 'Board');
    const board = page.getByRole('region', { name: 'Project board', exact: true });
    await expect(board).toBeVisible();

    const perdidasAdd = await conferirSaidas(page, {
      nome: 'pandacode-board-add-task',
      abrir: async () => {
        if (!page.url().includes('127.0.0.1')) await page.goto('/');
        if (!(await board.isVisible())) await showView(page, 'Board');
        await expect(board).toBeVisible();
        const dialog = page.locator('#dialog');
        if (!(await dialog.locator('#board-task-form').isVisible())) {
          await board.getByRole('button', { name: 'Add task', exact: true }).click();
        }
        await expect(dialog.locator('#board-task-description')).toBeVisible();
      },
      campo: () => page.locator('#board-task-description'),
      saidas: {
        fecharX: () => page.locator('#dialog [data-action="close-dialog"]').first().click(),
        cancelar: () => page.locator('#dialog').getByRole('button', { name: 'Cancel', exact: true }).click(),
        cliqueFora: () => page.mouse.click(2, 2),
        settings: () => page.keyboard.press('ControlOrMeta+,'),
      },
    });
    expect(perdidasAdd).toEqual([]);

    await page.evaluate(() => {
      for (const key of Object.keys(localStorage)) {
        if (key.startsWith('pandacode.draft:ui:board-new:')) localStorage.removeItem(key);
      }
    });
    await page.goto('/');
    if (!(await board.isVisible())) await showView(page, 'Board');
    await expect(board).toBeVisible();

    const perdidasDetails = await conferirSaidas(page, {
      nome: 'pandacode-board-task-details',
      abrir: async () => {
        if (!page.url().includes('127.0.0.1')) await page.goto('/');
        if (!(await board.isVisible())) await showView(page, 'Board');
        await expect(board).toBeVisible();
        const dialog = page.locator('#dialog');
        if (!(await dialog.locator('#board-task-form').isVisible())) {
          const panel = page.getByRole('region', { name: 'Task details', exact: true });
          if (!(await panel.isVisible())) {
            await board.getByRole('button', { name: 'Open task: Refine the navigation', exact: true }).click();
          }
          await expect(panel).toContainText('Refine the navigation');
          await panel.getByRole('button', { name: 'Edit task details', exact: true }).click();
        }
        await expect(dialog.locator('#board-task-description')).toBeVisible();
      },
      campo: () => page.locator('#board-task-description'),
      saidas: {
        fecharX: () => page.locator('#dialog [data-action="close-dialog"]').first().click(),
        cancelar: () => page.locator('#dialog').getByRole('button', { name: 'Cancel', exact: true }).click(),
        cliqueFora: () => page.mouse.click(2, 2),
        settings: () => page.keyboard.press('ControlOrMeta+,'),
      },
    });
    expect(perdidasDetails).toEqual([]);
  });

  test('P0-3: Schedules editor e workflow confirmam descarte em Escape, Cancel, trocar e sair de Settings', async ({ page }) => {
    test.setTimeout(90_000);
    const conferirSaidas = await loadConferir();
    await page.goto('/');
    await expect(prompt(page)).toBeEnabled();

    const region = page.getByRole('region', { name: 'Settings', exact: true });
    const panel = region.getByRole('tabpanel', { name: 'Schedules', exact: true });
    const editor = panel.getByRole('form', { name: 'Schedule', exact: true });
    const flow = panel.getByRole('form', { name: 'Workflow', exact: true });

    const openSchedules = async () => {
      await page.goto('/', { waitUntil: 'domcontentloaded' });
      await expect(prompt(page)).toBeEnabled();
      await page.getByRole('button', { name: 'Settings', exact: true }).click();
      await region.getByRole('tab', { name: 'Schedules', exact: true }).click();
      await expect(panel.getByRole('heading', { name: 'Upcoming', exact: true })).toBeVisible();
    };

    const perdidasEditor = await conferirSaidas(page, {
      nome: 'pandacode-schedules-editor',
      abrir: async () => {
        await openSchedules();
        await panel.getByRole('button', { name: 'New schedule', exact: true }).click();
        await expect(editor).toBeVisible();
      },
      campo: () => editor.getByRole('textbox', { name: 'Message', exact: true }),
      perguntou: () => editor.getByRole('alertdialog', { name: 'Discard unsaved changes?' }).isVisible(),
      saidas: {
        cancelar: () => editor.getByRole('button', { name: 'Cancel', exact: true }).click(),
        abrirWorkflow: () => panel.getByRole('button', { name: 'New workflow', exact: true }).click(),
        trocarAbaSettings: () => region.getByRole('tab', { name: 'General', exact: true }).click(),
        fecharSettings: () => region.getByRole('button', { name: 'Back to the workspace', exact: true }).click(),
      },
    });
    expect(perdidasEditor).toEqual([]);

    const perdidasFlow = await conferirSaidas(page, {
      nome: 'pandacode-schedules-workflow',
      abrir: async () => {
        await openSchedules();
        await panel.getByRole('button', { name: 'New workflow', exact: true }).click();
        await expect(flow).toBeVisible();
      },
      campo: () => flow.getByRole('textbox', { name: 'Step 1 message' }),
      perguntou: () => flow.getByRole('alertdialog', { name: 'Discard unsaved changes?' }).isVisible(),
      saidas: {
        cancelar: () => flow.getByRole('button', { name: 'Cancel', exact: true }).click(),
        abrirSchedule: () => panel.getByRole('button', { name: 'New schedule', exact: true }).click(),
        trocarAbaSettings: () => region.getByRole('tab', { name: 'General', exact: true }).click(),
      },
    });
    expect(perdidasFlow).toEqual([]);
  });

  test('P1-1: Push & open pull request preserva descricao ao fechar ou recarregar', async ({ page }) => {
    test.setTimeout(90_000);
    const conferirSaidas = await loadConferir();
    await page.goto('/');
    await expect(prompt(page)).toBeEnabled();

    const perdidas = await conferirSaidas(page, {
      nome: 'pandacode-github-pr',
      abrir: async () => {
        await page.goto('/');
        await expect(prompt(page)).toBeEnabled();
        await page.locator('#branch-chip').click();
        const menu = page.getByRole('dialog', { name: 'Branch and worktree', exact: true });
        await menu.getByRole('menuitem', { name: /Push & open pull request/i }).click();
        await expect(page.locator('#pr-body')).toBeVisible();
      },
      campo: () => page.locator('#pr-body'),
      saidas: {
        fecharX: () => page.locator('#dialog [data-action="close-dialog"]').first().click(),
        cancelar: () => page.locator('#dialog').getByRole('button', { name: 'Cancel', exact: true }).click(),
        cliqueFora: () => page.mouse.click(2, 2),
      },
    });
    expect(perdidas).toEqual([]);
  });

  test('P1-2a: Bots New bot preserva purpose ao fechar ou recarregar', async ({ page }) => {
    test.setTimeout(90_000);
    const conferirSaidas = await loadConferir();
    const openNewBot = async () => {
      await page.goto('/');
      await expect(prompt(page)).toBeEnabled();
      const bar = page.locator('.sidebar-bots-bar');
      if (await bar.getAttribute('aria-pressed') !== 'true') await bar.click();
      const sidebar = page.getByRole('region', { name: 'Bots', exact: true });
      await sidebar.getByRole('button', { name: 'Add bot or channel' }).click();
      await sidebar.getByRole('menu', { name: 'Create' }).getByRole('menuitem', { name: 'New bot' }).click();
      await expect(page.getByRole('form', { name: 'New bot' })).toBeVisible({ timeout: 15_000 });
    };

    const perdidas = await conferirSaidas(page, {
      nome: 'pandacode-bot-create',
      abrir: openNewBot,
      campo: () => page.getByRole('form', { name: 'New bot' }).getByRole('textbox', { name: 'What should this bot help with?' }),
      saidas: {
        fecharX: () => page.locator('#dialog [data-action="close-dialog"]').first().click(),
        cliqueFora: () => page.mouse.click(2, 2),
      },
    });
    expect(perdidas).toEqual([]);
  });

  test('P1-2b: Bots falha no autosave do perfil apos fechar preserva texto ao reabrir', async ({ page }) => {
    test.setTimeout(60_000);
    await page.route('**/src/preview-bots.ts*', async route => {
      const response = await route.fetch();
      const source = await response.text();
      const body = source.replace(/switch\s*\(command\)\s*\{/, `
        if (command === 'bot_update' && window.__failBotUpdate) {
          await new Promise(resolve => setTimeout(resolve, 200));
          throw new Error('Disk full');
        }
        switch (command) {`);
      await route.fulfill({ response, body });
    });
    await page.goto('/');
    await expect(prompt(page)).toBeEnabled();
    const bar = page.locator('.sidebar-bots-bar');
    if (await bar.getAttribute('aria-pressed') !== 'true') await bar.click();
    const sidebar = page.getByRole('region', { name: 'Bots', exact: true });
    await sidebar.getByRole('button', { name: 'Add bot or channel' }).click();
    await sidebar.getByRole('menu', { name: 'Create' }).getByRole('menuitem', { name: 'New bot' }).click();
    await expect(page.getByRole('form', { name: 'New bot' })).toBeVisible({ timeout: 15_000 });
    await page.getByRole('form', { name: 'New bot' }).getByRole('textbox', { name: 'Name' }).fill('GuardBot');
    await page.getByRole('form', { name: 'New bot' }).getByRole('button', { name: 'Create bot' }).click();
    await expect(page.locator('#breadcrumb .bot-crumb')).toContainText('GuardBot');
    await page.evaluate(() => { (window as any).__failBotUpdate = true; });
    await page.locator('#breadcrumb').getByRole('button', { name: 'GuardBot settings', exact: true }).click();
    const settings = page.getByRole('dialog', { name: 'GuardBot settings' });
    const instructions = settings.getByRole('textbox', { name: 'Instructions' });
    await expect(instructions).toBeVisible();
    await instructions.fill('Keep this even if save fails after close');
    await page.keyboard.press('Escape');
    await expect(settings).toBeHidden();
    await expect(page.locator('#toast')).toContainText('Changes were kept as a draft');
    await page.locator('#breadcrumb').getByRole('button', { name: 'GuardBot settings', exact: true }).click();
    await expect(settings.getByRole('textbox', { name: 'Instructions' })).toHaveValue('Keep this even if save fails after close');
    await expect(settings.locator('.bs-saved')).toHaveText('Not saved');
  });

  test('P1-3: editor de receita JSON preserva texto ao redesenhar e ao recarregar', async ({ page }) => {
    const conferirSaidas = await loadConferir();
    const openRecipes = async () => {
      await page.goto('/');
      await expect(prompt(page)).toBeEnabled();
      await page.evaluate(async () => {
        document.querySelector('#recipes-root')?.remove();
        const [{ mountRecipes }, { recipesCommand }, { PersistedDrafts }] = await Promise.all([
          import('/src/recipes.ts'),
          import('/src/preview-recipes.ts'),
          import('/src/launch-restore.ts'),
        ]);
        const drafts = new PersistedDrafts(localStorage);
        const root = document.createElement('div');
        root.id = 'recipes-root';
        root.style.cssText = 'position:fixed;inset:40px;z-index:99;background:#222;color:#eee;padding:16px';
        document.body.append(root);
        mountRecipes(root, {
          projectId: 'p', provider: 'claude', drafts,
          call: async (command: string, args: any) => { const r = recipesCommand(command, args ?? {}); if (!r.handled) throw new Error(command); return r.result as any; },
          slashCommands: async () => [],
          enqueue: async () => {},
        });
      });
      const json = page.locator('#recipes-root .recipe-json');
      if (!(await json.isVisible())) {
        await page.locator('#recipes-root').getByRole('button', { name: 'New recipe' }).click();
      }
      await expect(json).toBeVisible();
    };

    const perdidas = await conferirSaidas(page, {
      nome: 'pandacode-recipe-json',
      abrir: openRecipes,
      campo: () => page.locator('#recipes-root .recipe-json'),
      saidas: {
        erroDeSaveRedesenha: () => page.locator('#recipes-root').getByRole('button', { name: 'Save' }).click(),
        trocarReceita: () => page.locator('#recipes-root').getByRole('button', { name: /review-diff/ }).click(),
      },
    });
    expect(perdidas).toEqual([]);
  });
});
