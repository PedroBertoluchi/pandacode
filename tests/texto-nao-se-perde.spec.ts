import { expect, test, type Page } from '@playwright/test';
import { conferirSaidas } from './helpers/conferir-saida';

const showView = async (page: Page, name: string) => {
  await page.getByRole('button', { name: /^Workspace view: / }).click();
  await page.getByRole('menuitemradio', { name, exact: true }).click();
};

const prompt = (page: Page) => page.getByRole('textbox', { name: 'Message your coding agent', exact: true });

const openSchedules = async (page: Page) => {
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(prompt(page)).toBeEnabled();
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const region = page.getByRole('region', { name: 'Settings', exact: true });
  await region.getByRole('tab', { name: 'Schedules', exact: true }).click();
  await expect(region.getByRole('tabpanel', { name: 'Schedules', exact: true }).getByRole('heading', { name: 'Upcoming', exact: true })).toBeVisible();
};

const schedules = (page: Page) => {
  const region = page.getByRole('region', { name: 'Settings', exact: true });
  const panel = region.getByRole('tabpanel', { name: 'Schedules', exact: true });
  const editor = panel.getByRole('form', { name: 'Schedule', exact: true });
  const flow = panel.getByRole('form', { name: 'Workflow', exact: true });
  return {
    region, panel, editor, flow,
    newSchedule: () => panel.getByRole('button', { name: 'New schedule', exact: true }).click(),
    newWorkflow: () => panel.getByRole('button', { name: 'New workflow', exact: true }).click(),
  };
};

const restartWithoutBeforeUnload = async (page: Page) => {
  await page.waitForTimeout(1000);
  const next = await page.context().newPage();
  await page.close();
  return next;
};

const openRecipes = async (page: Page) => {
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

const controlBotUpdate = async (page: Page) => {
  await page.route('**/src/preview-bots.ts*', async route => {
    const response = await route.fetch();
    const source = await response.text();
    const body = source.replace(/switch\s*\(command\)\s*\{/, `
      if (command === 'bot_update' && window.__failBotUpdate) {
        await new Promise(resolve => setTimeout(resolve, 200));
        throw new Error('Disk full');
      }
      if (command === 'bot_update' && window.__holdBotUpdate) await new Promise(resolve => { window.__releaseBotUpdate = resolve; });
      switch (command) {`).replaceAll('const id = crypto.randomUUID()', 'const id = window.__botId ?? crypto.randomUUID()');
    await route.fulfill({ response, body });
  });
};

const createBot = async (page: Page, name: string) => {
  const bar = page.locator('.sidebar-bots-bar');
  if (await bar.getAttribute('aria-pressed') !== 'true') await bar.click();
  const sidebar = page.getByRole('region', { name: 'Bots', exact: true });
  await sidebar.getByRole('button', { name: 'Add bot or channel' }).click();
  await sidebar.getByRole('menu', { name: 'Create' }).getByRole('menuitem', { name: 'New bot' }).click();
  const form = page.getByRole('form', { name: 'New bot' });
  await expect(form).toBeVisible({ timeout: 15_000 });
  await form.getByRole('textbox', { name: 'Name' }).fill(name);
  await form.getByRole('button', { name: 'Create bot' }).click();
  await expect(page.locator('#breadcrumb .bot-crumb')).toContainText(name);
};

const botSettings = (page: Page, name: string) => ({
  dialog: page.getByRole('dialog', { name: `${name} settings` }),
  open: () => page.locator('#breadcrumb').getByRole('button', { name: `${name} settings`, exact: true }).click(),
});

const preview = <T>(page: Page, command: string, args: Record<string, unknown> = {}) => page.evaluate(async ([command, args]) => {
  const { call } = await import('/src/bridge.ts');
  return call(command, args);
}, [command, args] as const) as Promise<T>;

const draftKeys = (page: Page) => page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith('pandacode.draft:ui:')).sort());

test.describe('texto digitado nunca se perde', () => {
  test('P0-1: editar mensagem na fila sobrevive a Escape, troca de thread e recarregar', async ({ page }) => {
    test.setTimeout(90_000);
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
    test.setTimeout(180_000);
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
    test.setTimeout(90_000);
    const perdidas = await conferirSaidas(page, {
      nome: 'pandacode-recipe-json',
      abrir: () => openRecipes(page),
      campo: () => page.locator('#recipes-root .recipe-json'),
      saidas: {
        erroDeSaveRedesenha: () => page.locator('#recipes-root').getByRole('button', { name: 'Save' }).click(),
        trocarReceita: () => page.locator('#recipes-root').getByRole('button', { name: /review-diff/ }).click(),
      },
    });
    expect(perdidas).toEqual([]);
  });

  test('Revisao-1: descartar ao trocar de aba em Schedules e Workflow chega em General e Settings fecha', async ({ page }) => {
    test.setTimeout(60_000);
    const { region, editor, flow, newSchedule, newWorkflow } = schedules(page);
    const general = region.getByRole('tab', { name: 'General', exact: true });

    for (const [form, open, field] of [
      [editor, newSchedule, editor.getByRole('textbox', { name: 'Message', exact: true })],
      [flow, newWorkflow, flow.getByRole('textbox', { name: 'Step 1 message' })],
    ] as const) {
      await openSchedules(page);
      await open();
      await field.fill('typed then discarded');
      await general.click();
      await form.getByRole('button', { name: 'Discard changes', exact: true }).click();
      await expect(general).toHaveAttribute('aria-selected', 'true');
      await region.getByRole('button', { name: 'Back to the workspace', exact: true }).click();
      await expect(region).toBeHidden();
    }
  });

  test('Revisao-2: Schedules e Workflow voltam depois de reinicio sem beforeunload e somem ao salvar ou descartar', async ({ page }) => {
    test.setTimeout(120_000);
    const forms = [
      {
        of: (p: Page) => schedules(p).editor,
        open: (p: Page) => schedules(p).newSchedule(),
        field: (p: Page) => schedules(p).editor.getByRole('textbox', { name: 'Message', exact: true }),
        fillRest: async (_: Page) => {},
        save: 'Save schedule',
      },
      {
        of: (p: Page) => schedules(p).flow,
        open: (p: Page) => schedules(p).newWorkflow(),
        field: (p: Page) => schedules(p).flow.getByRole('textbox', { name: 'Step 1 message' }),
        fillRest: async (p: Page) => { await schedules(p).flow.getByRole('textbox', { name: 'Step 2 message' }).fill('second step'); },
        save: /workflow$/i,
      },
    ];
    let current = page;
    for (const { of, open, field, fillRest, save } of forms) {
      for (const end of ['salvar', 'descartar'] as const) {
        const text = `survives restart ${end}`;
        await openSchedules(current);
        await open(current);
        await field(current).fill(text);
        current = await restartWithoutBeforeUnload(current);

        await openSchedules(current);
        await open(current);
        await expect(field(current)).toHaveValue(text);
        await expect(of(current).getByRole('status').filter({ hasText: 'Restored unsaved draft.' })).toBeVisible();

        if (end === 'salvar') {
          await fillRest(current);
          await of(current).getByRole('button', { name: save }).click();
        } else {
          await of(current).getByRole('button', { name: 'Cancel', exact: true }).click();
          await of(current).getByRole('button', { name: 'Discard changes', exact: true }).click();
        }
        await expect(of(current)).toBeHidden();

        await openSchedules(current);
        await open(current);
        await expect(field(current)).toHaveValue('');
        await expect(of(current).getByText('Restored unsaved draft.')).toBeHidden();
      }
    }
  });

  test('Revisao-3: New recipe nao apaga o JSON em edicao', async ({ page }) => {
    await openRecipes(page);
    const json = page.locator('#recipes-root .recipe-json');
    const newRecipe = page.locator('#recipes-root').getByRole('button', { name: 'New recipe' });
    await json.fill('{ "name": "half written');
    await newRecipe.click();
    await expect(json).toHaveValue('{ "name": "half written');
    await openRecipes(page);
    await expect(json).toHaveValue('{ "name": "half written');
    await newRecipe.click();
    await expect(json).toHaveValue('{ "name": "half written');
  });

  test('Revisao-4: Bots segue digitando durante refresh sem aviso falso e salvar limpa o aviso de rascunho', async ({ page }) => {
    test.setTimeout(60_000);
    await controlBotUpdate(page);
    await page.goto('/');
    await expect(prompt(page)).toBeEnabled();
    await createBot(page, 'GuardBot');
    const { dialog, open } = botSettings(page, 'GuardBot');
    await open();
    const instructions = dialog.getByRole('textbox', { name: 'Instructions' });
    const saved = dialog.locator('.bs-saved');
    await instructions.fill('first autosave');
    await expect(saved).toHaveText('Saved');

    const bots = await preview<{ id: string; name: string }[]>(page, 'bots_list');
    const botId = bots.find(bot => bot.name === 'GuardBot')!.id;
    await page.evaluate(() => { (window as any).__holdBotUpdate = true; });
    await instructions.fill('first autosave and still typing');
    await preview(page, 'bot_set_paused', { botId, paused: true });
    await page.waitForTimeout(1200);
    await expect(instructions).toHaveValue('first autosave and still typing');
    await expect(dialog.getByText('Restored unsaved draft.')).toHaveCount(0);
    await expect(saved).not.toHaveText('Not saved');
    await page.evaluate(() => { (window as any).__holdBotUpdate = false; (window as any).__releaseBotUpdate(); });
    await expect(saved).toHaveText('Saved');

    await page.evaluate(() => { (window as any).__failBotUpdate = true; });
    await instructions.fill('kept after failed save');
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(page.locator('#toast')).toContainText('Changes were kept as a draft');
    await open();
    await expect(dialog.getByText('Restored unsaved draft.')).toBeVisible();
    await page.evaluate(() => { (window as any).__failBotUpdate = false; });
    await instructions.fill('kept after failed save, now saved');
    await expect(saved).toHaveText('Saved');
    await expect(dialog.getByText('Restored unsaved draft.')).toHaveCount(0);
  });

  test('Revisao-5: Task details restaura so a descricao e nao desfaz o titulo mudado por fora', async ({ page }) => {
    await page.goto('/');
    await expect(prompt(page)).toBeEnabled();
    await showView(page, 'Board');
    const board = page.getByRole('region', { name: 'Project board', exact: true });
    await board.getByRole('button', { name: 'Open task: Refine the navigation', exact: true }).click();
    const panel = page.getByRole('region', { name: 'Task details', exact: true });
    const edit = panel.getByRole('button', { name: 'Edit task details', exact: true });
    const dialog = page.locator('#dialog');
    const title = dialog.locator('#board-task-title');
    const description = dialog.locator('#board-task-description');

    await edit.click();
    await description.fill('Only the description was drafted');
    const sessionId = await dialog.locator('#board-task-form').getAttribute('data-session-id');
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    const before = await preview<{ taskDescription: string }>(page, 'get_task', { sessionId });
    await preview(page, 'update_task_details', { sessionId, title: 'Renamed elsewhere', description: before.taskDescription });

    await edit.click();
    await expect(title).toHaveValue('Renamed elsewhere');
    await expect(description).toHaveValue('Only the description was drafted');
    await expect(dialog.getByText('Restored unsaved draft.')).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Discard draft', exact: true })).toBeVisible();
    await dialog.getByRole('button', { name: 'Save details', exact: true }).click();
    await expect(dialog).toBeHidden();
    expect(await preview(page, 'get_task', { sessionId })).toMatchObject({ title: 'Renamed elsewhere', taskDescription: 'Only the description was drafted' });
  });

  test('Minor-1: rascunho grande demais mantem a ultima versao que cabia e avisa uma vez', async ({ page }) => {
    const openAddTask = async () => {
      await page.goto('/');
      await expect(page.getByRole('button', { name: /^Workspace view: / })).toBeVisible();
      const board = page.getByRole('region', { name: 'Project board', exact: true });
      if (!(await board.isVisible())) await showView(page, 'Board');
      await board.getByRole('button', { name: 'Add task', exact: true }).click();
    };
    const description = page.locator('#board-task-description');
    const warning = page.locator('#dialog').getByRole('alert').filter({ hasText: 'Too long to keep as a draft. The last saved version is kept.' });

    await openAddTask();
    await description.fill('the version that fits');
    await description.fill('x'.repeat(60_000));
    await expect(warning).toHaveCount(1);
    await description.fill('y'.repeat(60_001));
    await expect(warning).toHaveCount(1);
    await openAddTask();
    await expect(description).toHaveValue('the version that fits');
  });

  test('Minor-4: apagar tarefa, projeto ou bot remove os rascunhos ui: do dono', async ({ page }) => {
    test.setTimeout(120_000);
    await controlBotUpdate(page);
    await page.goto('/');
    await expect(prompt(page)).toBeEnabled();
    const sessions = await preview<{ id: string; projectId: string }[]>(page, 'list_sessions');
    const task = sessions.find(session => session.id === 'session-2')!;
    const owned = [`queue-edit:${task.id}`, `board-task:${task.id}`, `github-pr:${task.id}`, `board-new:${task.projectId}`, `recipe:${task.projectId}`]
      .map(key => `pandacode.draft:ui:${key}`);
    await page.evaluate(keys => { for (const key of keys) localStorage.setItem(key, JSON.stringify({ t: Date.now(), text: '{}' })); }, owned);
    await page.reload();
    await expect(prompt(page)).toBeEnabled();

    const draftedBot = async (name: string) => {
      await createBot(page, name);
      await page.evaluate(() => { (window as any).__failBotUpdate = true; });
      const { dialog, open } = botSettings(page, name);
      await open();
      await dialog.getByRole('textbox', { name: 'Instructions' }).fill('draft of a bot about to go');
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
      const bots = await preview<{ id: string; name: string }[]>(page, 'bots_list');
      const key = `pandacode.draft:ui:bot-profile:${bots.find(bot => bot.name === name)!.id}`;
      await expect.poll(() => draftKeys(page)).toContain(key);
      await page.evaluate(() => { (window as any).__failBotUpdate = false; });
      return { key, dialog, open };
    };
    const inSettings = await draftedBot('SettingsBot');
    await page.evaluate(() => { (window as any).__failBotUpdate = true; });
    await inSettings.open();
    await inSettings.dialog.getByRole('button', { name: 'More', exact: true }).click();
    await inSettings.dialog.getByRole('menuitem', { name: 'Delete bot' }).click();
    await inSettings.dialog.getByRole('alertdialog', { name: 'Delete SettingsBot?' }).getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(inSettings.dialog).toBeHidden();
    await expect.soft.poll(() => draftKeys(page)).not.toContain(inSettings.key);

    const botKey = (await draftedBot('GuardBot')).key;
    const sidebar = page.getByRole('region', { name: 'Bots', exact: true });
    await sidebar.getByRole('button', { name: /^GuardBot/ }).first().click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Delete bot…' }).click();
    await page.getByRole('dialog', { name: 'Delete GuardBot?' }).getByRole('button', { name: 'Delete bot' }).click();
    await expect.soft.poll(() => draftKeys(page)).not.toContain(botKey);

    await preview(page, 'delete_session', { sessionId: task.id });
    for (const key of owned.slice(0, 3)) await expect.soft.poll(() => draftKeys(page)).not.toContain(key);

    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByRole('tab', { name: 'General', exact: true }).click();
    const row = page.locator(`#projects-settings [data-project="${task.projectId}"]`);
    await row.getByRole('button', { name: /^Remove / }).click();
    await row.getByRole('button', { name: 'Remove project' }).click();
    await expect(row).toHaveCount(0);
    for (const key of owned.slice(3)) await expect.soft.poll(() => draftKeys(page)).not.toContain(key);
  });

  test('Minor-5: base do PR restaurada ja vem selecionada antes da lista de branches', async ({ page }) => {
    await page.route('**/src/preview.ts*', async route => {
      const response = await route.fetch();
      const source = await response.text();
      const body = source.replace(/switch\s*\(command\)\s*\{/, `
        if (command === 'git_branches' && window.__holdBranches) await new Promise(() => {});
        switch (command) {`);
      await route.fulfill({ response, body });
    });
    await page.goto('/');
    await expect(prompt(page)).toBeEnabled();
    const openPr = async (holdBranches = false) => {
      await page.locator('#branch-chip').click();
      const item = page.getByRole('dialog', { name: 'Branch and worktree', exact: true }).getByRole('menuitem', { name: /Push & open pull request/i });
      await expect(item).toBeVisible();
      await page.evaluate(hold => { (window as any).__holdBranches = hold; }, holdBranches);
      await item.click();
    };
    const base = page.locator('#pr-base');
    await openPr();
    await base.selectOption('release/1.4');
    await page.locator('#dialog').getByRole('button', { name: 'Cancel', exact: true }).click();
    await openPr(true);
    await expect(base).toHaveValue('release/1.4');
  });

  test('Minor-6: perfil de bot com nome vazio guarda as instructions', async ({ page }) => {
    test.setTimeout(60_000);
    await page.goto('/');
    await expect(prompt(page)).toBeEnabled();
    await createBot(page, 'GuardBot');
    const { dialog, open } = botSettings(page, 'GuardBot');
    await open();
    await dialog.getByRole('textbox', { name: 'Name', exact: true }).fill('');
    await dialog.getByRole('textbox', { name: 'Instructions' }).fill('typed while the name was empty');
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await open();
    await expect(dialog.getByRole('textbox', { name: 'Instructions' })).toHaveValue('typed while the name was empty');
  });

  const patchPreview = (page: Page, file: string, from: string, to: string) => page.context().route(`**/src/${file}.ts*`, async route => {
    const response = await route.fetch();
    const source = await response.text();
    const double = (text: string) => text.replace(/'/g, '"');
    const found = [from, double(from)].find(text => source.includes(text));
    if (!found) throw new Error(`${file}.ts no longer contains: ${from}`);
    await route.fulfill({ response, body: source.replace(found, () => found === from ? to : double(to)) });
  });

  const reorderThreads = (page: Page) => patchPreview(page, 'preview', 's.pinned = false', "s.pinned = s.id === 'session-3'");

  const scheduleFields = (page: Page) => {
    const { editor, panel } = schedules(page);
    const box = (name: string) => editor.getByRole('textbox', { name, exact: true });
    const select = (name: string) => editor.getByRole('combobox', { name, exact: true });
    return {
      editor, panel,
      message: box('Message'), title: box('Title'), thread: select('Thread'), agent: select('Leader agent'), effort: select('Reasoning effort'),
      notice: editor.locator('.schedules-restored'),
      row: async (title: string, action: string) => {
        await panel.getByRole('button', { name: `More for ${title}`, exact: true }).click();
        await page.getByRole('menuitem', { name: action }).click();
      },
      cancel: () => editor.getByRole('button', { name: 'Cancel', exact: true }).click(),
    };
  };

  const openFromThread = async (page: Page, thread: string) => {
    await page.goto('/');
    await expect(prompt(page)).toBeEnabled();
    await page.getByRole('button', { name: new RegExp(`^${thread}`) }).first().click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Schedule a wake-up…' }).click();
    await page.locator('[data-more]:visible').last().click();
    await expect(scheduleFields(page).editor).toBeVisible();
  };

  test('Revisao2-A1: agendamento novo aberto pela thread volta com a mesma thread', async ({ page }) => {
    test.setTimeout(90_000);
    await openFromThread(page, 'Refine the navigation');
    await expect(scheduleFields(page).thread).toHaveValue('session-2');
    await scheduleFields(page).message.fill('deploy do X');
    const next = await restartWithoutBeforeUnload(page);

    await openSchedules(next);
    const { message, thread, notice, editor, row, cancel } = scheduleFields(next);
    await row('Morning summary', 'Duplicate');
    await expect(editor).toBeVisible();
    await expect(message).toHaveValue('Summarize what changed overnight.');
    await expect(notice).toBeHidden();
    await cancel();
    await expect(editor).toBeHidden();

    await schedules(next).newSchedule();
    await expect(message).toHaveValue('deploy do X');
    await expect(thread).toHaveValue('session-2');
    await expect(notice).toHaveText('Restored unsaved draft.');
  });

  test('Revisao2-A2: New schedule em branco guarda a thread que mostrava', async ({ page }) => {
    test.setTimeout(90_000);
    await openSchedules(page);
    await schedules(page).newSchedule();
    const chosen = await scheduleFields(page).thread.inputValue();
    await scheduleFields(page).message.fill('deploy do X');
    const next = await restartWithoutBeforeUnload(page);
    await reorderThreads(next);

    await openSchedules(next);
    await schedules(next).newSchedule();
    await expect(scheduleFields(next).message).toHaveValue('deploy do X');
    await expect(scheduleFields(next).thread).toHaveValue(chosen);
  });

  test('Revisao2-A3: copia alterada volta inteira e nao mistura com outra origem', async ({ page }) => {
    test.setTimeout(90_000);
    await openSchedules(page);
    await scheduleFields(page).row('Morning summary', 'Duplicate');
    const chosen = await scheduleFields(page).thread.inputValue();
    await scheduleFields(page).message.fill('only the copy message changed');
    const next = await restartWithoutBeforeUnload(page);

    await openSchedules(next);
    await schedules(next).newSchedule();
    const { message, title, thread, agent, row, cancel, editor } = scheduleFields(next);
    await expect(message).toHaveValue('only the copy message changed');
    await expect(title).toHaveValue('Morning summary (copy)');
    await expect(agent).toHaveValue('codex');
    await expect(thread).toHaveValue(chosen);

    await cancel();
    await editor.getByRole('button', { name: 'Discard changes', exact: true }).click();
    await expect(editor).toBeHidden();
    await row('Morning summary', 'Duplicate');
    await expect(message).toHaveValue('Summarize what changed overnight.');
  });

  test('Revisao2-A4: thread do rascunho que sumiu fica para a pessoa escolher', async ({ page }) => {
    test.setTimeout(90_000);
    await openSchedules(page);
    await schedules(page).newSchedule();
    await scheduleFields(page).message.fill('text of a removed thread');
    await expect.poll(() => draftKeys(page)).toContain('pandacode.draft:ui:schedule:new');
    await page.evaluate(() => {
      const key = 'pandacode.draft:ui:schedule:new';
      const stored = JSON.parse(localStorage.getItem(key)!);
      stored.text = stored.text.replace(/"sessionId":"[^"]*"/, '"sessionId":"removed-thread"');
      localStorage.setItem(key, JSON.stringify(stored));
    });
    const next = await page.context().newPage();
    await page.close({ runBeforeUnload: false });

    await openSchedules(next);
    await schedules(next).newSchedule();
    const { message, thread, notice, editor } = scheduleFields(next);
    await expect(message).toHaveValue('text of a removed thread');
    await expect(thread).toHaveValue('');
    await expect(notice).toHaveText('Restored unsaved draft. A thread it used is no longer available: choose it again.');
    await editor.getByRole('button', { name: 'Save schedule' }).click();
    await expect(editor.getByRole('alert')).toHaveText('Pick a thread to send to.');
  });

  test('Revisao2-A5: Workflow novo volta com as mesmas threads nos passos', async ({ page }) => {
    test.setTimeout(90_000);
    const threads = async (on: Page) => {
      const values: string[] = [];
      for (const step of [1, 2]) values.push(await schedules(on).flow.getByRole('combobox', { name: `Step ${step} thread` }).inputValue());
      return values;
    };
    await openSchedules(page);
    await schedules(page).newWorkflow();
    const chosen = await threads(page);
    await schedules(page).flow.getByRole('textbox', { name: 'Workflow name' }).fill('Nightly');
    const next = await restartWithoutBeforeUnload(page);
    await reorderThreads(next);

    await openSchedules(next);
    await schedules(next).newWorkflow();
    await expect(schedules(next).flow.getByRole('textbox', { name: 'Workflow name' })).toHaveValue('Nightly');
    expect(await threads(next)).toEqual(chosen);
  });

  test('Revisao2-B: esforco Default escolhido no rascunho continua Default', async ({ page }) => {
    test.setTimeout(90_000);
    await patchPreview(page, 'preview-schedules', "agentModel: 'gpt-5.2-codex'", "agentModel: 'gpt-5.2-codex', agentEffort: 'high'");
    await openSchedules(page);
    await scheduleFields(page).row('Morning summary', 'Edit');
    await expect(scheduleFields(page).effort).toHaveValue('high');
    await scheduleFields(page).effort.selectOption('');
    await scheduleFields(page).message.fill('default effort please');
    const next = await restartWithoutBeforeUnload(page);

    await openSchedules(next);
    await scheduleFields(next).row('Morning summary', 'Edit');
    await expect(scheduleFields(next).message).toHaveValue('default effort please');
    await expect(scheduleFields(next).effort).toHaveValue('');
  });

  test('Revisao2-C: aviso diz que a mensagem do agendamento mudou depois do rascunho', async ({ page }) => {
    test.setTimeout(90_000);
    await openSchedules(page);
    await scheduleFields(page).row('Morning summary', 'Edit');
    await scheduleFields(page).message.fill('my unsaved message');
    const next = await restartWithoutBeforeUnload(page);
    await patchPreview(next, 'preview-schedules', 'Summarize what changed overnight.', 'Changed by another path.');

    await openSchedules(next);
    await scheduleFields(next).row('Morning summary', 'Edit');
    await expect(scheduleFields(next).message).toHaveValue('my unsaved message');
    await expect(scheduleFields(next).notice).toHaveText('Restored unsaved draft. Changed since then: message.');
  });

  test('Revisao2-D: permissao do bot nao entra no rascunho nem volta dele', async ({ page }) => {
    test.setTimeout(90_000);
    const sameBot = async (on: Page) => {
      await controlBotUpdate(on);
      await on.goto('/');
      await expect(prompt(on)).toBeEnabled();
      await on.evaluate(() => { (window as any).__botId = '00000000-0000-4000-8000-000000000001'; });
      await createBot(on, 'GuardBot');
    };
    await sameBot(page);
    const { dialog, open } = botSettings(page, 'GuardBot');
    await open();
    const rules = dialog.getByRole('radiogroup', { name: 'Rules' });
    const before = await rules.getByRole('radio', { checked: true }).getAttribute('data-permission');
    const other = before === 'ask' ? 'auto' : 'ask';
    await page.evaluate(() => { (window as any).__failBotUpdate = true; });
    await rules.locator(`[data-permission="${other}"]`).click();
    await dialog.getByRole('textbox', { name: 'Instructions' }).fill('drafted with another rule');
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    const key = 'pandacode.draft:ui:bot-profile:00000000-0000-4000-8000-000000000001';
    const stored = () => page.evaluate(key => JSON.parse(JSON.parse(localStorage.getItem(key)!).text) as Record<string, unknown>, key);
    await expect.poll(async () => Object.keys(await stored())).toEqual(['instructions']);

    const draft = JSON.stringify({ ...await stored(), mode: [other, '0:0'] });
    await page.evaluate(([key, text]) => localStorage.setItem(key, JSON.stringify({ t: Date.now(), text })), [key, draft]);
    const next = await page.context().newPage();
    await page.close({ runBeforeUnload: false });
    await sameBot(next);
    const again = botSettings(next, 'GuardBot');
    await again.open();
    await expect(again.dialog.getByRole('textbox', { name: 'Instructions' })).toHaveValue('drafted with another rule');
    await expect(again.dialog.getByRole('radiogroup', { name: 'Rules' }).locator(`[data-permission="${before}"]`)).toHaveAttribute('aria-checked', 'true');
  });
});
