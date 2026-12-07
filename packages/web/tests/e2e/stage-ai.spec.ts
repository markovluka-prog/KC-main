import { expect, test } from '@playwright/test';

/**
 * Поэтапный ИИ (src/stage-ai) в живой игре: на каждом уровне он должен
 * сам сходить несколькими ходами подряд — юниты реально двигаются, ход
 * возвращается человеку, нет ошибок страницы и срабатываний сторожа.
 */

interface ProbeUnit {
  id: number;
  player: number;
  row: number;
  col: number;
  hp: number;
}
interface ProbeGame {
  currentPlayer?: number;
  winner?: number | null;
  board?: { units: ProbeUnit[] };
  startMatch: (mode: string, difficulty: string) => void;
  forceEndTurn: () => void;
}
declare global {
  interface Window {
    __kcGame?: ProbeGame;
  }
}

for (const level of ['easy', 'medium', 'hard', 'impossible']) {
  test(`поэтапный ИИ (${level}) делает 3 хода подряд`, async ({ page }) => {
    test.setTimeout(120_000);
    const explains: string[] = [];
    const watchdog: string[] = [];
    const pageErrors: string[] = [];
    page.on('console', (msg) => {
      const t = msg.text();
      if (t.startsWith('[ИИ, ход')) explains.push(t);
      if (t.includes('AI watchdog')) watchdog.push(t);
    });
    page.on('pageerror', (err) => pageErrors.push(String(err)));

    await page.goto('/');
    await page.waitForFunction(() => document.getElementById('menuOverlay')?.classList.contains('active'), {
      timeout: 15_000,
    });
    await page.evaluate((lv) => window.__kcGame?.startMatch('ai', lv), level);
    await page.waitForFunction(() => window.__kcGame?.board !== undefined, { timeout: 15_000 });

    const aiPositions = (): Promise<string> =>
      page.evaluate(() =>
        (window.__kcGame?.board?.units ?? [])
          .filter((u) => u.player === 2 && u.hp > 0)
          .map((u) => `${u.id}:${u.row},${u.col}`)
          .join(' '),
      );
    const before = await aiPositions();

    for (let k = 0; k < 3; k++) {
      // Человек пропускает ход — ИИ должен сходить и вернуть ход.
      await page.evaluate(() => window.__kcGame?.forceEndTurn());
      await page.waitForFunction(() => window.__kcGame?.currentPlayer === 2, { timeout: 10_000 });
      await page.waitForFunction(() => window.__kcGame?.currentPlayer === 1 || window.__kcGame?.winner, {
        timeout: 60_000,
      });
    }

    expect(explains.length, 'ИИ должен объяснять каждый ход в консоли').toBeGreaterThanOrEqual(3);
    expect(await aiPositions(), 'юниты ИИ должны сдвинуться').not.toBe(before);
    expect(watchdog, `сторож: ${watchdog.join(' | ')}`).toEqual([]);
    expect(pageErrors, `ошибки страницы: ${pageErrors.join(' | ')}`).toEqual([]);
  });
}
