import { describe, expect, it } from 'vitest';
import {
  UNIT_TYPES,
  applyAction,
  createInitialState,
  createMatchSetup,
  endTurn,
  mulberry32,
  type GameState,
  type SerializedUnit,
  type TerrainCell,
} from '@kc/game-rules';
import { idx, pathInfo, raceOf, threatMap, unitTurns } from '../analyze.js';
import { DEFAULT_CONFIG } from '../config.js';
import { chooseTurn, explainTurn } from '../engine.js';

const cfg = DEFAULT_CONFIG;

function mk(over: Partial<SerializedUnit> & Pick<SerializedUnit, 'id' | 'player' | 'type'>): SerializedUnit {
  const t = UNIT_TYPES[over.type];
  return {
    row: 0,
    col: 0,
    maxHp: t.hp,
    hp: t.hp,
    startArmor: t.armor,
    armor: t.armor,
    maxArmor: t.armor,
    damage: t.damage,
    maxMoves: t.moves,
    movesLeft: t.moves,
    done: false,
    activated: false,
    visualRow: null,
    visualCol: null,
    dying: false,
    deathProgress: 0,
    weapon: null,
    armorGear: null,
    backpack: { Металл: 0, Амулет: 0, Рубин: 0, Дерево: 0, Стрелы: 0 },
    ...over,
  };
}

const river = (row: number, except: number[] = []): TerrainCell[] =>
  Array.from({ length: 20 }, (_, col) => col)
    .filter((c) => !except.includes(c))
    .map((col) => ({ row, col, type: 'river' as const }));

function state(units: SerializedUnit[], terrain: TerrainCell[] = []): GameState {
  return createInitialState({ mode: 'ai', seed: 1, units, terrain, castleP1Col: 8, castleP2Col: 8 });
}

describe('этап 1: гонка и пути', () => {
  it('на пустом поле рыцарь идёт до зоны врага по прямой', () => {
    // Зона P2: строки 16..19, колонки 8..11. Рыцарь P1 в (6,9): 10 клеток = 5 ходов.
    const s = state([mk({ id: 1, player: 1, type: 'knight', row: 6, col: 9 })]);
    expect(unitTurns(s, s.units[0]!, cfg)).toBeCloseTo(5);
  });

  it('река без моста: конник прыгает, пеший ждёт стройку, без рыцаря — не дойти', () => {
    const terrain = river(10);
    const cav = mk({ id: 1, player: 1, type: 'cavalry', row: 6, col: 9 });
    const arc = mk({ id: 2, player: 1, type: 'archer', row: 6, col: 9 });
    const s = state([cav, arc], terrain);
    // Конь: 10 клеток, прыжок через реку = 2 очка вместо 2 шагов → 10 очков / 3.
    expect(unitTurns(s, cav, cfg)).toBeCloseTo(10 / 3);
    // Лучник без рыцаря-строителя реку не перейдёт.
    expect(unitTurns(s, arc, cfg)).toBe(Infinity);
    const withKnight = state([cav, arc, mk({ id: 3, player: 1, type: 'knight', row: 0, col: 0 })], terrain);
    expect(unitTurns(withKnight, arc, cfg)).toBeCloseTo((10 + cfg.bridgeTurns * 3) / 3);
  });

  it('единственный мост — узкое место врага', () => {
    // Река на строке 10 с мостом в колонке 15. Лучник P2 без рыцаря-строителя
    // может перейти только по мосту — значит, через мост идут все его пути.
    const terrain: TerrainCell[] = [...river(10, [15]), { row: 10, col: 15, type: 'bridge' }];
    const s = state([mk({ id: 1, player: 2, type: 'archer', row: 14, col: 15 })], terrain);
    const info = pathInfo(s, 2, cfg);
    expect(info.bottlenecks).toContain(idx(10, 15));
    expect(info.share[idx(10, 15)]).toBeCloseTo(1);
  });

  it('защитники в замке удлиняют гонку врага, но не больше потолка', () => {
    const attacker = mk({ id: 1, player: 1, type: 'knight', row: 6, col: 9 });
    const one = state([attacker, mk({ id: 2, player: 2, type: 'knight', row: 18, col: 9 })]);
    const many = state([
      attacker,
      ...Array.from({ length: 6 }, (_, k) => mk({ id: 10 + k, player: 2, type: 'knight', row: 17 + (k % 3), col: 8 + Math.floor(k / 3) })),
    ]);
    const r1 = raceOf(one, 1, cfg);
    const r6 = raceOf(many, 1, cfg);
    expect(r1.siege).toBeCloseTo(7 / cfg.killRate);
    expect(r6.siege).toBeCloseTo(cfg.defenderCap / cfg.killRate);
  });

  it('карта угроз: клетка рядом с рыцарем под ударом, дальняя — нет', () => {
    const s = state([mk({ id: 1, player: 2, type: 'knight', row: 10, col: 10 })]);
    const tm = threatMap(s, 2);
    expect(tm.dmg[idx(10, 12)]).toBe(5); // шаг (1 очко) + удар (1 очко)
    expect(tm.dmg[idx(10, 13)]).toBe(0);
  });
});

describe('этап 3: план хода', () => {
  it('берёт победный ход, если он есть', () => {
    // Конник P1 в шаге от пустого замка P2.
    const s = state([
      mk({ id: 1, player: 1, type: 'cavalry', row: 15, col: 9 }),
      mk({ id: 2, player: 2, type: 'knight', row: 5, col: 2 }),
    ]);
    const d = chooseTurn(s, 1, cfg);
    expect(d.reason).toBe('win');
    const r = applyAction(s, d.actions[0]!, mulberry32(1));
    expect(r.ok && r.value.winner).toBe(1);
  });

  it('добивает раненого врага, а не гуляет', () => {
    const s = state([
      mk({ id: 1, player: 1, type: 'knight', row: 10, col: 10 }),
      mk({ id: 2, player: 1, type: 'knight', row: 1, col: 9 }),
      mk({ id: 3, player: 2, type: 'cavalry', row: 10, col: 11, hp: 1, armor: 0 }),
      mk({ id: 4, player: 2, type: 'knight', row: 18, col: 9 }),
    ]);
    const d = chooseTurn(s, 1, cfg);
    expect(d.actions.some((a) => a.kind === 'attack' && a.targetRow === 10 && a.targetCol === 11)).toBe(true);
  });

  it('маг под ударом вражеского мага издалека ставит щит на себя', () => {
    // Вражеский маг бьёт через всё поле и сам не подставляется — это не размен.
    const s = createInitialState({ mode: 'ai', seed: 5, ...createMatchSetup(5) });
    s.turnNumber = 4;
    s.currentPlayer = 2;
    for (const u of s.units) if (u.type === 'mage') u.energy = 15;
    const mage = s.units.find((u) => u.player === 2 && u.type === 'mage')!;
    const d = chooseTurn(s, 2, cfg);
    expect(
      d.actions.some((a) => a.kind === 'mage-ward' && a.toggleUnitIds.includes(mage.id)),
      d.actions.map((a) => a.kind).join(','),
    ).toBe(true);
  });

  it('маг идёт на дистанцию удара по магу врага под щитом, у которого мало энергии', () => {
    // Расстояние 16: убить в этот ход нельзя (удар на 6 стоит 6 + 15 > 20 даже
    // после шага). Два шага вперёд (14) — и следующим ходом удар на 6 > 5
    // энергии пробьёт щит. Туда маг должен идти ради «давления».
    const enemyMage = mk({ id: 2, player: 2, type: 'mage', row: 18, col: 10, energy: 5, maxEnergy: 20 });
    enemyMage.wardedBy = 2;
    enemyMage.warding = [2];
    const s = state([
      mk({ id: 1, player: 1, type: 'mage', row: 2, col: 10, energy: 20, maxEnergy: 20 }),
      enemyMage,
      mk({ id: 3, player: 2, type: 'knight', row: 19, col: 9 }),
      mk({ id: 4, player: 1, type: 'knight', row: 1, col: 9 }),
    ]);
    s.turnNumber = 7;
    const d = chooseTurn(s, 1, cfg);
    const mm = d.plan.end.units.find((u) => u.id === 1)!;
    expect(Math.max(Math.abs(18 - mm.row), Math.abs(10 - mm.col)), explainTurn(s, d)).toBeLessThanOrEqual(14);
    expect(d.plan.steps.some((st) => st.scored.parts.pressure > 3), explainTurn(s, d)).toBe(true);
  });

  it('объяснение показывает строки как на экране', () => {
    const s = state([
      mk({ id: 1, player: 1, type: 'cavalry', row: 15, col: 9 }),
      mk({ id: 2, player: 2, type: 'knight', row: 5, col: 2 }),
    ]);
    const d = chooseTurn(s, 1, cfg);
    expect(explainTurn(s, d)).toContain('конник J16'); // строка 15 → «16»
    expect(explainTurn(s, d, true)).toContain('конник J5'); // перевёрнуто: 19−15 → «5»
  });

  it('в настоящей партии все действия плана законны и есть объяснение', () => {
    let s = createInitialState({ mode: 'ai', seed: 3, ...createMatchSetup(3) });
    const rng = mulberry32(3);
    for (let turn = 0; turn < 8 && s.winner === null; turn++) {
      const d = chooseTurn(s, s.currentPlayer, cfg, turn + 1);
      expect(explainTurn(s, d).length).toBeGreaterThan(10);
      for (const a of d.actions) {
        const r = applyAction(s, a, rng);
        expect(r.ok, JSON.stringify(a)).toBe(true);
        if (r.ok) s = r.value;
      }
      s = endTurn(s);
    }
  });
});
