/// <reference lib="webworker" />
/**
 * Поэтапный ИИ в отдельном потоке: страница не замирает, пока ИИ думает.
 * Получает канонический GameState, возвращает действия и объяснение.
 */
import type { GameState, Player } from '@kc/game-rules';
import { configFor } from './config.js';
import { chooseTurn, explainTurn } from './engine.js';

interface Req {
  id: number;
  state: GameState;
  me: Player;
  difficulty: string;
  /** Игрок 1 снизу экрана — строки в объяснении переворачиваем. */
  player1Bottom: boolean;
}

self.onmessage = (e: MessageEvent<Req>) => {
  const { id, state, me, difficulty, player1Bottom } = e.data;
  const d = chooseTurn(state, me, configFor(difficulty), state.turnNumber);
  (self as unknown as Worker).postMessage({ id, actions: d.actions, text: explainTurn(state, d, player1Bottom) });
};
