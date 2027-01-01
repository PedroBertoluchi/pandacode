import type { Locator, Page } from '@playwright/test';

export async function conferirSaidas(page: Page, { nome, abrir, campo, saidas = {}, perguntou }: {
  nome: string;
  abrir: () => Promise<void>;
  campo: () => Locator;
  saidas?: Record<string, () => Promise<unknown>>;
  perguntou?: () => Promise<boolean>;
}): Promise<string[]> {
  const todas = {
    escape: () => page.keyboard.press('Escape'),
    recarregar: () => page.reload({ timeout: 5000 }),
    voltar: () => page.goBack({ timeout: 5000 }),
    ...saidas,
  };
  const perdidas: string[] = [];
  let n = 0;
  for (const [saida, sair] of Object.entries(todas)) {
    await abrir();
    const marca = `saida ${Date.now()} ${++n}`;
    await campo().fill(marca);
    let avisou = false;
    const aviso = (dialog: { dismiss(): Promise<void> }) => { avisou = true; dialog.dismiss().catch(() => {}); };
    page.on('dialog', aviso);
    await sair().catch(() => {});
    await page.waitForTimeout(800);
    page.off('dialog', aviso);
    if (avisou || (perguntou && await perguntou())) continue;
    await abrir();
    const noCampo = await campo().evaluate((el: HTMLInputElement) => el.value ?? el.textContent ?? '', undefined, { timeout: 5000 }).catch(() => '');
    const guardado = noCampo.includes(marca) || await page.getByText(marca).first().isVisible();
    console.log(`${guardado ? 'ok    ' : 'PERDEU'} ${nome} saindo por ${saida}`);
    if (!guardado) perdidas.push(saida);
  }
  return perdidas;
}
