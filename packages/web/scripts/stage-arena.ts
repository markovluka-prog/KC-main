/*
 * Арена: поэтапный ИИ (src/stage-ai) против старого beam-ИИ (planTurnFor),
 * который сейчас играет в игре на каждом уровне. Настоящие карты из
 * createMatchSetup, стороны меняются каждую партию.
 *
 *   ARENA_GAMES=10 ARENA_LEVEL=medium pnpm --filter @kc/web arena:stage
 *
 * Переменные: ARENA_GAMES, ARENA_LEVEL (easy|medium|hard|impossible — и для
 * нового, и для старого ИИ), ARENA_OLD (уровень старого, если другой),
 * ARENA_MAX_TURNS (по умолчанию 160 полуходов, дальше — ничья), ARENA_SEED,
 * ARENA_CFG — JSON с переопределением весов нового ИИ, например '{"wPressure":0}',
 * ARENA_MIN — доля очков нового (0..1), ниже которой прогон падает.
 *
 * Быстрая проверка перед коммитом (4 партии на «сложном», нужно ≥ 75%):
 *
 *   pnpm --filter @kc/web arena:check
 */
import { expect, it } from 'vitest';
import {
  BEAM_DIFFICULTY,
  applyAction,
  createInitialState,
  createMatchSetup,
  endTurn,
  mulberry32,
  planTurnFor,
  type BeamDifficulty,
  type GameState,
  type Player,
  type ServerAction,
} from '@kc/game-rules';
import { configFor } from '../src/stage-ai/config.js';
import { chooseTurn } from '../src/stage-ai/engine.js';

const env = (k: string, d: string): string => process.env[`ARENA_${k}`] ?? d;
const GAMES = Number(env('GAMES', '10'));
const LEVEL = env('LEVEL', 'medium');
const OLD = env('OLD', LEVEL) as BeamDifficulty;
const MAX_TURNS = Number(env('MAX_TURNS', '160'));
const SEED0 = Number(env('SEED', '100'));
const MIN = Number(env('MIN', '0'));

const aliveCount = (s: GameState, p: Player): number => s.units.filter((u) => u.player === p && u.hp > 0).length;

it(
  'stage-ai vs beam',
  () => {
    const cfg = { ...configFor(LEVEL), ...(JSON.parse(env('CFG', '{}')) as object) };
    let newWins = 0;
    let oldWins = 0;
    let draws = 0;
    const ms = { new: 0, old: 0, newTurns: 0, oldTurns: 0, newMax: 0, oldMax: 0 };
    for (let g = 0; g < GAMES; g++) {
      const seed = SEED0 + g;
      const newSide: Player = g % 2 === 0 ? 1 : 2;
      let s = createInitialState({ mode: 'ai', seed, ...createMatchSetup(seed) });
      const rng = mulberry32(seed);
      let illegal = 0;
      for (let t = 0; t < MAX_TURNS && s.winner === null; t++) {
        const me = s.currentPlayer;
        const t0 = Date.now();
        let actions: ServerAction[];
        if (me === newSide) {
          actions = chooseTurn(s, me, cfg, seed * 1000 + t).actions;
          const d = Date.now() - t0;
          ms.new += d;
          ms.newTurns++;
          ms.newMax = Math.max(ms.newMax, d);
        } else {
          actions = planTurnFor(s, me, BEAM_DIFFICULTY[OLD], seed * 1000 + t);
          const d = Date.now() - t0;
          ms.old += d;
          ms.oldTurns++;
          ms.oldMax = Math.max(ms.oldMax, d);
        }
        for (const a of actions) {
          const r = applyAction(s, a, rng);
          if (r.ok) s = r.value;
          else illegal++;
          if (s.winner !== null) break;
        }
        if (s.winner === null) s = endTurn(s);
      }
      const res = s.winner === null ? 'ничья' : s.winner === newSide ? 'НОВЫЙ' : 'старый';
      if (s.winner === null) draws++;
      else if (s.winner === newSide) newWins++;
      else oldWins++;
      console.log(
        `партия ${g + 1} (карта ${seed}, новый за P${newSide}): ${res}, ходов ${s.turnNumber}, ` +
          `живы новый ${aliveCount(s, newSide)} / старый ${aliveCount(s, newSide === 1 ? 2 : 1)}` +
          (illegal ? `, отклонено действий ${illegal}` : ''),
      );
    }
    const score = (newWins + draws / 2) / GAMES;
    console.log(
      `\nИТОГ ${LEVEL} vs beam-${OLD}: новый ${newWins}, старый ${oldWins}, ничьих ${draws} → ` +
        `${(score * 100).toFixed(0)}% очков нового.\n` +
        `Время хода: новый ${Math.round(ms.new / Math.max(1, ms.newTurns))} мс (макс ${ms.newMax}), ` +
        `старый ${Math.round(ms.old / Math.max(1, ms.oldTurns))} мс (макс ${ms.oldMax}).`,
    );
    expect(score, `новый ИИ набрал ${(score * 100).toFixed(0)}% — меньше порога ${(MIN * 100).toFixed(0)}%`).toBeGreaterThanOrEqual(MIN);
  },
  60 * 60 * 1000,
);
