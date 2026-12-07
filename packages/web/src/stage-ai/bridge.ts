/**
 * Подключение поэтапного ИИ к живой игре.
 *
 * Живая доска переводится в канонический GameState (snapshotGameState из
 * beam-bridge — он же переворачивает строки, если игрок 1 снизу), ИИ
 * выбирает план в Web Worker (worker.ts), и план превращается обратно в
 * записи `{unitId, action}`, которые AIPlayer умеет исполнять.
 *
 * Включён по умолчанию. Вернуть старый ИИ (для сравнения):
 *   localStorage.setItem('kc.aiEngine', 'legacy')   // и перезагрузить
 */
import type { GameState, Player, ServerAction } from '@kc/game-rules';
import type { AIAction, AIGameAPI } from '../game/ai.js';
import { recordAiTurn } from '../game/ai-log.js';
import { snapshotGameState, toPlanEntry } from '../game/beam-bridge.js';
import { configFor } from './config.js';
import { chooseTurn, explainTurn } from './engine.js';

export type PlanEntry = { unitId: number; action: AIAction };

/** В браузере — да, если не выбран старый движок. Вне браузера (тесты
 *  старого ИИ в Node) — нет: там проверяется именно старый движок. */
export function stageAIEnabled(): boolean {
  try {
    const ls = globalThis.localStorage;
    return ls !== undefined && ls.getItem('kc.aiEngine') !== 'legacy';
  } catch {
    return false;
  }
}

/** Объяснения последних ходов — в консоли и в window.__kcStageExplain. */
export interface StageExplain {
  turn: number;
  player: Player;
  text: string;
}
export const lastExplains: StageExplain[] = [];

function publish(state: GameState, me: Player, difficulty: string, actions: ServerAction[], text: string, player1Bottom: boolean): PlanEntry[] {
  recordAiTurn(state, me, `stage-${difficulty}`, actions);
  lastExplains.push({ turn: state.turnNumber, player: me, text });
  if (lastExplains.length > 40) lastExplains.shift();
  (globalThis as { __kcStageExplain?: StageExplain[] }).__kcStageExplain = lastExplains;
  console.info(`[ИИ, ход ${state.turnNumber}]\n${text}`);
  return actions.map((a) => toPlanEntry(a, player1Bottom)).filter((e): e is PlanEntry => !!e);
}

/** Синхронно, в текущем потоке (запасной путь, когда Worker недоступен). */
export function stagePlanFor(game: AIGameAPI, me: Player, difficulty: string): PlanEntry[] {
  const state = snapshotGameState(game);
  const d = chooseTurn(state, me, configFor(difficulty), state.turnNumber);
  return publish(state, me, difficulty, d.actions, explainTurn(state, d, game.player1Bottom), game.player1Bottom);
}

let worker: Worker | null = null;
let nextId = 1;

/** В отдельном потоке; при сбое воркера — синхронно. */
export function requestStagePlan(game: AIGameAPI, me: Player, difficulty: string): Promise<PlanEntry[]> {
  if (typeof Worker === 'undefined') return Promise.resolve(stagePlanFor(game, me, difficulty));
  const state = snapshotGameState(game);
  const player1Bottom = game.player1Bottom;
  worker ??= new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
  const w = worker;
  const id = nextId++;
  return new Promise<PlanEntry[]>((resolve) => {
    const done = (): void => {
      w.removeEventListener('message', onMessage);
      w.removeEventListener('error', onError);
    };
    const onMessage = (e: MessageEvent<{ id: number; actions: ServerAction[]; text: string }>): void => {
      if (e.data.id !== id) return;
      done();
      resolve(publish(state, me, difficulty, e.data.actions, e.data.text, player1Bottom));
    };
    const onError = (): void => {
      done();
      worker = null;
      // Пустой план = «закончить ход»: лучше пропуск, чем зависший ход ИИ.
      try {
        const d = chooseTurn(state, me, configFor(difficulty), state.turnNumber);
        resolve(publish(state, me, difficulty, d.actions, explainTurn(state, d, player1Bottom), player1Bottom));
      } catch (err) {
        console.error('Поэтапный ИИ упал, ход пропущен', err);
        resolve([]);
      }
    };
    w.addEventListener('message', onMessage);
    w.addEventListener('error', onError);
    w.postMessage({ id, state, me, difficulty, player1Bottom });
  });
}
