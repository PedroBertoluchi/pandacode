import { chromium, type FullConfig } from '@playwright/test';

export default async function warm(config: FullConfig): Promise<void> {
  const { baseURL, launchOptions } = config.projects[0].use;
  const browser = await chromium.launch(launchOptions);
  try {
    const page = await browser.newPage();
    await page.goto(baseURL!, { timeout: 120_000 });
    await page.locator('#prompt').waitFor({ timeout: 120_000 });
  } finally {
    await browser.close();
  }
}
