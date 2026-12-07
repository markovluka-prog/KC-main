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
import { idx, mageDuelRisk, pathInfo, raceOf, threatMap, threatOn, totalDanger, unitTurns } from '../analyze.js';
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

  it('угроза учитывает взгляд цели: сбоку ×1.25, в спину ×2', () => {
    // Лучник (урон 3) зажат горами — стреляет только с места, по клетке на 2 выше.
    const archer = mk({ id: 1, player: 1, type: 'archer', row: 10, col: 10 });
    const walls: TerrainCell[] = [
      [9, 10],
      [11, 10],
      [10, 9],
      [10, 11],
    ].map(([row, col]) => ({ row: row!, col: col!, type: 'mountain' as const }));
    const s = state([archer], walls);
    const tm = threatMap(s, 1);
    const cell = idx(8, 10); // цель выше лучника: удар приходит снизу
    const [up, down, left, right] = tm.dmgF.map((a) => a[cell]);
    expect(down).toBe(3); // смотрит на лучника — удар в лицо
    expect(up).toBe(6); // спиной к лучнику — ×2
    expect(left).toBe(4); // боком — 3 × 1.25 = 3.75 → 4
    expect(right).toBe(4);
  });

  it('энергия мага-стража одна на всех прикрытых: два удара по 8 пробивают 10 энергии', () => {
    // Каждый удар по отдельности (8 ≤ 10) щит выдержал бы, а вместе (16 > 10) —
    // нет, и по правилам гибнет сам страж. Так ИИ терял мага в реальной партии.
    const warder = mk({ id: 1, player: 2, type: 'mage', row: 18, col: 2, energy: 10, maxEnergy: 20 });
    const a = mk({ id: 2, player: 2, type: 'knight', row: 12, col: 5, wardedBy: 1 });
    const b = mk({ id: 3, player: 2, type: 'knight', row: 12, col: 15, wardedBy: 1 });
    const s = state([
      warder,
      a,
      b,
      mk({ id: 4, player: 1, type: 'catapult', row: 7, col: 5, damage: 8 }), // бьёт только по a
      mk({ id: 5, player: 1, type: 'catapult', row: 7, col: 15, damage: 8 }), // только по b
    ]);
    const tm = threatMap(s, 1);
    expect(tm.dmg[idx(12, 5)]).toBe(8);
    expect(tm.dmg[idx(12, 15)]).toBe(8);
    // Под угрозой страж целиком (ценность мага ≥ 2), а не «по 8 энергии».
    expect(totalDanger(s, 2, tm)).toBeGreaterThan(2);
  });

  it('маг издалека убивает за ход одного: в зоне удара «гибнет» один, а не все', () => {
    // Партия 101: удар по магу врага, снижавший его энергию, «спасал» сразу
    // всех в зоне — ИИ менял 17 своей энергии на 5 чужой и проигрывал дуэль.
    const mage = mk({ id: 1, player: 1, type: 'mage', row: 4, col: 9, energy: 20, maxEnergy: 20 });
    const knights = Array.from({ length: 5 }, (_, k) => mk({ id: 10 + k, player: 2, type: 'knight', row: 10, col: 5 + 2 * k }));
    const s = state([mage, ...knights]);
    s.turnNumber = 9;
    const tm = threatMap(s, 1);
    for (const k of knights) expect(threatOn(tm, k)).toBeGreaterThanOrEqual(7);
    const d = totalDanger(s, 2, tm);
    expect(d).toBeGreaterThan(3.5);
    expect(d).toBeLessThan(2 * 3.5);
  });

  it('дуэль магов: потратить всю энергию под носом у мага врага — опасно', () => {
    const foe = mk({ id: 1, player: 1, type: 'mage', row: 4, col: 9, energy: 10, maxEnergy: 20, wardedBy: 1, warding: [1] });
    const full = mk({ id: 2, player: 2, type: 'mage', row: 14, col: 9, energy: 20, maxEnergy: 20, wardedBy: 2, warding: [2] });
    const empty = { ...full, energy: 0 };
    expect(mageDuelRisk(state([foe, full]), 2)).toBe(0);
    expect(mageDuelRisk(state([foe, empty]), 2)).toBeGreaterThan(4);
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
    // после шага). Маг сближается ради «давления», но без щита не рвётся
    // вперёд на 2 клетки: маг врага за ход подзарядится и ударит первым
    // (дуэль магов, mageDuelRisk).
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
    expect(Math.max(Math.abs(18 - mm.row), Math.abs(10 - mm.col)), explainTurn(s, d)).toBeLessThan(16);
    expect(d.plan.steps.some((st) => st.scored.parts.pressure > 0), explainTurn(s, d)).toBe(true);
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
