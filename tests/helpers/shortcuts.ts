import type { Page } from '@playwright/test';

export async function shortcuts(page: Page) {
  const mac = await page.evaluate(() => /Mac|iPhone|iPad|iPod/i.test(navigator.platform));
  return {
    newTaskLabel: mac ? 'New task ⌘ N' : 'New task Ctrl N',
    followUpHint: mac ? 'Queue a follow-up · ⌘↩ steers now' : 'Queue a follow-up · Ctrl+Enter steers now',
    steerDescription: mac ? /Command Enter to steer the running turn/ : /Control Enter to steer the running turn/,
  };
}
