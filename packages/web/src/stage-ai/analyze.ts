/**
 * ЭТАП 1. Что видно на поле — без перебора ходов.
 *
 *  - Поля расстояний: сколько очков движения от каждой клетки до зоны
 *    вражеского замка. Пешие переходят реку по мосту, а если моста нет —
 *    платят «время стройки» (пока жив хоть один рыцарь). Конница прыгает
 *    через однородную реку за 2 очка. Это аналог звезды/стены в Path
 *    Connect: ресурс, который учитывается прямо в поиске пути.
 *  - Гонка: через сколько ходов игрок возьмёт вражеский замок =
 *    самый быстрый юнит до зоны + время выбить защитников (с потолком:
 *    лишние защитники гонку не меняют).
 *  - Узкие места: клетки, через которые идут ВСЕ кратчайшие пути
 *    самых быстрых юнитов врага (считаем число путей, как в Path Connect).
 *  - Угрозы: сколько урона враг может нанести в каждую клетку в свой
 *    следующий ход (3 активации — берём 3 сильнейших удара).
 *
 * Поля зависят только от рельефа, поэтому кешируются и почти бесплатны
 * при оценке сотен кандидатов.
 */
import {
  ARCHER_SQUARE_RADIUS,
  ARCHER_SQUARE_RADIUS_TOWER,
  BUILD_WORK_TOTAL,
  CATAPULT_MAX_RANGE,
  CATAPULT_MIN_RANGE,
  COLS,
  MAGE_DRAIN_ENERGY_PER_HP,
  MAGE_ENERGY_REGEN_PER_TURN,
  MAGE_MAX_ENERGY,
  MAGE_PASSIVE_TURNS,
  ROWS,
  TOWER_RANGE_MULTIPLIER,
  castleColFor,
  castleRowFor,
  inCastleZone,
  BACK_DAMAGE_MULTIPLIER,
  FACINGS,
  SIDE_DAMAGE_MULTIPLIER,
  facingOf,
  type GameState,
  type Player,
  type SerializedUnit,
} from '@kc/game-rules';
import { UNIT_VALUE, type StageConfig } from './config.js';

export const N = ROWS * COLS;
export const other = (p: Player): Player => (p === 1 ? 2 : 1);
export const idx = (r: number, c: number): number => r * COLS + c;
const DIRS: ReadonlyArray<readonly [number, number]> = [
  [-1, 0],
  [1, 0],
  [0, -1],
  [0, 1],
];
const EPS = 1e-6;

// ---------------------------------------------------------------- рельеф
interface Terrain {
  key: string;
  block: Uint8Array; // гора, камень, стройка башни — не пройти
  river: Uint8Array; // вода (мост — уже не вода)
  /** Для клетки реки: доля работы, которая ещё нужна мосту (1 — моста нет). */
  riverWork: Float32Array;
  tower: Uint8Array;
}

const terrainCache = new Map<string, Terrain>();

function terrainKey(s: GameState): string {
  let k = '';
  for (const t of s.terrain) k += t.type[0]! + (t.row * COLS + t.col) + ',';
  k += '|';
  for (const c of s.constructions ?? [])
    k += c.kind[0]! + (c.row * COLS + c.col) + ':' + c.progress + ',';
  k += '|';
  for (const t of s.towers) k += t.row * COLS + t.col + ',';
  return k;
}

// Состояние не меняется на месте, поэтому рельеф можно запомнить за объектом.
const terrainByState = new WeakMap<GameState, Terrain>();

export function terrainOf(s: GameState): Terrain {
  const known = terrainByState.get(s);
  if (known) return known;
  const t = terrainOfKey(s);
  terrainByState.set(s, t);
  return t;
}

function terrainOfKey(s: GameState): Terrain {
  const key = terrainKey(s);
  const hit = terrainCache.get(key);
  if (hit) return hit;
  const t: Terrain = {
    key,
    block: new Uint8Array(N),
    river: new Uint8Array(N),
    riverWork: new Float32Array(N).fill(1),
    tower: new Uint8Array(N),
  };
  for (const c of s.terrain) {
    const i = idx(c.row, c.col);
    if (c.type === 'river') t.river[i] = 1;
    else if (c.type === 'mountain' || c.type === 'rock') t.block[i] = 1;
  }
  for (const c of s.constructions ?? []) {
    const i = idx(c.row, c.col);
    if (c.kind === 'bridge' && t.river[i]) t.riverWork[i] = 1 - c.progress / BUILD_WORK_TOTAL;
    else t.block[i] = 1;
  }
  for (const tw of s.towers) t.tower[idx(tw.row, tw.col)] = 1;
  if (terrainCache.size > 64) terrainCache.clear();
  terrainCache.set(key, t);
  return t;
}

// ---------------------------------------------------------------- граф пути
export type MoverKind = 'walk' | 'cav';

export interface Field {
  player: Player;
  kind: MoverKind;
  moves: number;
  /** Очки движения до зоны вражеского замка (Infinity — не дойти). */
  dist: Float64Array;
  /** Рёбра вперёд: out[c] = [v0, cost0, v1, cost1, ...]. */
  out: number[][];
  goal: Uint8Array;
}

function zoneMask(s: GameState, owner: Player): Uint8Array {
  const m = new Uint8Array(N);
  const r0 = castleRowFor(owner);
  const c0 = castleColFor(s, owner);
  for (let r = r0; r < r0 + 4; r++) for (let c = c0; c < c0 + 4; c++) m[idx(r, c)] = 1;
  return m;
}

function buildEdges(
  t: Terrain,
  kind: MoverKind,
  moves: number,
  canBridge: boolean,
  cfg: StageConfig,
): number[][] {
  const out: number[][] = Array.from({ length: N }, () => []);
  const enter = (v: number): number => {
    if (t.block[v]) return Infinity;
    if (t.river[v]) {
      if (kind === 'cav' || !canBridge) return Infinity;
      return 1 + t.riverWork[v]! * cfg.bridgeTurns * moves;
    }
    return 1;
  };
  for (let r = 0; r < ROWS; r++) {
    for (let c = 0; c < COLS; c++) {
      const u = idx(r, c);
      if (t.block[u] || (kind === 'cav' && t.river[u])) continue;
      for (const [dr, dc] of DIRS) {
        const nr = r + dr;
        const nc = c + dc;
        if (nr < 0 || nr >= ROWS || nc < 0 || nc >= COLS) continue;
        const v = idx(nr, nc);
        const cost = enter(v);
        if (cost < Infinity) out[u]!.push(v, cost);
        // Конь перепрыгивает реку шириной в одну клетку.
        if (kind === 'cav' && t.river[v]) {
          const lr = nr + dr;
          const lc = nc + dc;
          if (lr < 0 || lr >= ROWS || lc < 0 || lc >= COLS) continue;
          const l = idx(lr, lc);
          if (!t.river[l] && !t.block[l]) out[u]!.push(l, 2);
        }
      }
    }
  }
  return out;
}

class Heap {
  private d: number[] = [];
  private i: number[] = [];
  get size(): number {
    return this.d.length;
  }
  push(d: number, i: number): void {
    const hd = this.d;
    const hi = this.i;
    let k = hd.length;
    hd.push(d);
    hi.push(i);
    while (k > 0) {
      const p = (k - 1) >> 1;
      if (hd[p]! <= hd[k]!) break;
      [hd[p], hd[k]] = [hd[k]!, hd[p]!];
      [hi[p], hi[k]] = [hi[k]!, hi[p]!];
      k = p;
    }
  }
  pop(): [number, number] {
    const hd = this.d;
    const hi = this.i;
    const top: [number, number] = [hd[0]!, hi[0]!];
    const ld = hd.pop()!;
    const li = hi.pop()!;
    if (hd.length) {
      hd[0] = ld;
      hi[0] = li;
      let k = 0;
      for (;;) {
        const l = 2 * k + 1;
        const r = l + 1;
        let m = k;
        if (l < hd.length && hd[l]! < hd[m]!) m = l;
        if (r < hd.length && hd[r]! < hd[m]!) m = r;
        if (m === k) break;
        [hd[m], hd[k]] = [hd[k]!, hd[m]!];
        [hi[m], hi[k]] = [hi[k]!, hi[m]!];
        k = m;
      }
    }
    return top;
  }
}

/** Дейкстра. `forward=false` — от целей назад (по входящим рёбрам). */
function dijkstra(out: number[][], sources: number[], inEdges?: number[][]): Float64Array {
  const dist = new Float64Array(N).fill(Infinity);
  const h = new Heap();
  for (const s of sources) {
    dist[s] = 0;
    h.push(0, s);
  }
  const adj = inEdges ?? out;
  while (h.size) {
    const [d, u] = h.pop();
    if (d > dist[u]!) continue;
    const e = adj[u]!;
    for (let k = 0; k < e.length; k += 2) {
      const v = e[k]!;
      const nd = d + e[k + 1]!;
      if (nd < dist[v]! - EPS) {
        dist[v] = nd;
        h.push(nd, v);
      }
    }
  }
  return dist;
}

function reverse(out: number[][]): number[][] {
  const inn: number[][] = Array.from({ length: N }, () => []);
  for (let u = 0; u < N; u++) {
    const e = out[u]!;
    for (let k = 0; k < e.length; k += 2) inn[e[k]!]!.push(u, e[k + 1]!);
  }
  return inn;
}

const fieldCache = new Map<string, Field>();

export function fieldFor(
  s: GameState,
  player: Player,
  kind: MoverKind,
  moves: number,
  canBridge: boolean,
  cfg: StageConfig,
): Field {
  const t = terrainOf(s);
  const enemy = other(player);
  const key = `${t.key}#${player}${kind}${moves}${canBridge ? 'b' : ''}${castleColFor(s, enemy)}#${cfg.bridgeTurns}`;
  const hit = fieldCache.get(key);
  if (hit) return hit;
  const out = buildEdges(t, kind, moves, canBridge, cfg);
  const goal = zoneMask(s, enemy);
  const goals: number[] = [];
  for (let i = 0; i < N; i++) if (goal[i] && !t.block[i] && !t.river[i]) goals.push(i);
  const dist = dijkstra(out, goals, reverse(out));
  const f: Field = { player, kind, moves, dist, out, goal };
  if (fieldCache.size > 256) fieldCache.clear();
  fieldCache.set(key, f);
  return f;
}

export const alive = (s: GameState, p: Player): SerializedUnit[] =>
  s.units.filter((u) => u.player === p && u.hp > 0);

export function unitField(s: GameState, u: SerializedUnit, cfg: StageConfig): Field {
  const canBridge = s.units.some((k) => k.player === u.player && k.hp > 0 && k.type === 'knight');
  return fieldFor(
    s,
    u.player,
    u.type === 'cavalry' ? 'cav' : 'walk',
    Math.max(1, u.maxMoves),
    canBridge,
    cfg,
  );
}

/** Сколько ходов юниту до зоны вражеского замка (дробно). */
export function unitTurns(s: GameState, u: SerializedUnit, cfg: StageConfig): number {
  const f = unitField(s, u, cfg);
  return f.dist[idx(u.row, u.col)]! / f.moves;
}

// ---------------------------------------------------------------- гонка
export interface Race {
  player: Player;
  /** Ходов до зоны у самого быстрого юнита. */
  eta: number;
  /** Ходов, чтобы выбить защитников (с потолком defenderCap). */
  siege: number;
  /** Итого ходов до победы (дробно). */
  total: number;
  /** id самого быстрого юнита. */
  runner: number | null;
  defenders: number;
}

export function raceOf(s: GameState, p: Player, cfg: StageConfig): Race {
  let eta = Infinity;
  let runner: number | null = null;
  for (const u of alive(s, p)) {
    const t = unitTurns(s, u, cfg);
    if (t < eta) {
      eta = t;
      runner = u.id;
    }
  }
  const enemy = other(p);
  const r0 = castleRowFor(enemy);
  const c0 = castleColFor(s, enemy);
  let def = 0;
  let defenders = 0;
  for (const u of alive(s, enemy)) {
    if (!inCastleZone(u, r0, c0)) continue;
    defenders++;
    def += u.hp + u.armor;
  }
  const siege = Math.min(def, cfg.defenderCap) / cfg.killRate;
  return { player: p, eta, siege, total: eta + siege, runner, defenders };
}

/** Ходящий при равенстве успевает первым (как в Path Connect). */
export function moverFirst(me: Race, op: Race): boolean {
  return Math.ceil(me.total - EPS) <= Math.ceil(op.total - EPS);
}

/**
 * Осада: сколько ходов юниту до удара по ближайшему защитнику вражеского
 * замка (по прямой, без учёта рельефа). Без этого юнит, дошедший до зоны,
 * стоял бы в ней, не трогая последнего защитника. Считается для всех юнитов
 * сразу — иначе на границе включения был бы скачок и юниты не шли бы дальше.
 */
export function siegeTurns(s: GameState, u: SerializedUnit, _cfg: StageConfig): number {
  const enemy = other(u.player);
  const r0 = castleRowFor(enemy);
  const c0 = castleColFor(s, enemy);
  let best = Infinity;
  for (const d of alive(s, enemy)) {
    if (!inCastleZone(d, r0, c0)) continue;
    const reach = u.type === 'archer' || u.type === 'crossbow' ? 2 : u.type === 'catapult' ? 3 : 1;
    const dist = Math.max(0, Math.abs(d.row - u.row) + Math.abs(d.col - u.col) - reach);
    if (dist < best) best = dist;
  }
  return best === Infinity ? 0 : best / Math.max(1, u.maxMoves);
}

/** Потолок «ходов до замка» для одного юнита — чтобы недостижимые не давали Infinity. */
export const UNIT_TURNS_CAP = 15;

/**
 * Армия: ходы до замка (и до защитников, если уже у замка) по каждому юниту.
 * Развитие = насколько уменьшилась сумма. Ход юнита меняет только его
 * слагаемое, а мост или башня меняют поле — и сразу видно, скольким
 * юнитам это сократило (или перекрыло) дорогу.
 */
export function armyTurns(s: GameState, p: Player, cfg: StageConfig): Map<number, number> {
  const m = new Map<number, number>();
  for (const u of alive(s, p))
    m.set(u.id, Math.min(UNIT_TURNS_CAP, unitTurns(s, u, cfg)) + 0.5 * siegeTurns(s, u, cfg));
  return m;
}

// ---------------------------------------------------------------- материал
export function unitWorth(u: SerializedUnit): number {
  if (u.hp <= 0) return 0;
  const base = UNIT_VALUE[u.type] ?? 3;
  const full = Math.max(1, u.maxHp + u.maxArmor);
  return base * (0.5 + 0.5 * Math.min(1, (u.hp + u.armor) / full));
}

/** Ценность одной единицы энергии мага (20 энергии ≈ 3 балла ≈ один юнит). */
export const ENERGY_WORTH = 0.15;

/** Материал: ценность живых юнитов (с поправкой на раны) + энергия магов. */
export function material(s: GameState, p: Player): number {
  let m = 0;
  for (const u of s.units) {
    if (u.player !== p) continue;
    m += unitWorth(u);
    if (u.hp > 0 && u.type === 'mage') m += ENERGY_WORTH * (u.energy ?? 0);
  }
  return m;
}

// ---------------------------------------------------------------- угрозы
/** Сколько урона враг `attacker` может нанести в клетку в свой следующий ход. */
export interface ThreatMap {
  attacker: Player;
  /** Сумма 3 сильнейших ударов в клетку (без учёта, куда смотрит цель). */
  dmg: Float32Array;
  /** Сильнейший удар издалека (маг, катапульта): стрелок при этом не
   *  подходит к цели и сам под ответный удар не встаёт. */
  far: Float32Array;
  /** То же для цели, смотрящей в FACINGS[k]: удар сбоку ×1.25, в спину ×2. */
  dmgF: Float32Array[];
  farF: Float32Array[];
}

const threatCache = new Map<string, ThreatMap>();
const unitThreatCache = new Map<string, Float32Array[]>();

function attackerKey(s: GameState, p: Player): string {
  let k = `${p}|${s.turnNumber}|`;
  // Только юниты атакующего: ходы защитника карту угроз не меняют (свои
  // юниты для неё проходимы), поэтому она переиспользуется для всех кандидатов.
  for (const u of s.units)
    if (u.hp > 0 && u.player === p) k += `${u.id}:${u.row},${u.col},${u.damage},${u.energy ?? ''};`;
  return k + terrainOf(s).key;
}

/**
 * `full=false` — облегчённая карта для «поддержки» и «давления»: слои по
 * взглядам считаются только для дальних ударов (маг, катапульта), остальное —
 * только базовый слой. Её пересчитывают для каждого кандидата хода, поэтому
 * экономия здесь втрое ускоряет ход ИИ.
 */
export function threatMap(s: GameState, attacker: Player, full = true): ThreatMap {
  const key = attackerKey(s, attacker) + (full ? '' : '#lite');
  const hit = threatCache.get(key);
  if (hit) return hit;
  const t = terrainOf(s);
  const occ = new Uint8Array(N);
  for (const u of s.units) if (u.hp > 0 && u.player === attacker) occ[idx(u.row, u.col)] = 1;
  // Слой 0 — без учёта взгляда цели, слои 1..4 — цель смотрит в FACINGS[k-1].
  const L = 1 + FACINGS.length;
  const layers = (): Float32Array[] => Array.from({ length: L }, () => new Float32Array(N));
  const top: Float32Array[][] = [layers(), layers(), layers()];
  const per = layers();
  const far = layers();
  // Откуда бьёт текущий юнит — от этого зависит, в бок или в спину удар.
  let fromR = 0;
  let fromC = 0;
  let withFacing = full;
  const mark = (r: number, c: number, d: number): void => {
    if (r < 0 || r >= ROWS || c < 0 || c >= COLS || d <= 0) return;
    const i = idx(r, c);
    if (d > per[0]![i]!) per[0]![i] = d;
    if (!withFacing) return;
    // Половина клетки цели, откуда пришёл удар (как halfOf в facing.ts):
    // знак проекции вектора «цель → стрелок» на направление взгляда.
    const dr = fromR - r;
    const dc = fromC - c;
    if (dr === 0 && dc === 0) return;
    const side = Math.max(1, Math.round(d * SIDE_DAMAGE_MULTIPLIER));
    const back = Math.max(1, Math.round(d * BACK_DAMAGE_MULTIPLIER));
    for (let k = 0; k < FACING_VEC.length; k++) {
      const v = FACING_VEC[k]!;
      const dot = dr * v[0] + dc * v[1];
      const dd = dot > 0 ? d : dot < 0 ? back : side;
      if (dd > per[k + 1]![i]!) per[k + 1]![i] = dd;
    }
  };
  const nextTurn = s.turnNumber + 1;
  for (const e of alive(s, attacker)) {
    withFacing = full || e.type === 'mage' || e.type === 'catapult';
    const canDrain =
      e.type === 'mage' &&
      s.units.some(
        (o) =>
          o.hp > 1 &&
          o.id !== e.id &&
          Math.max(Math.abs(o.row - e.row), Math.abs(o.col - e.col)) === 1,
      );
    // Вклад юнита зависит только от него самого, рельефа и своих юнитов в
    // радиусе его хода (они перекрывают путь) — его можно переиспользовать.
    let uk = `${e.type},${e.row},${e.col},${e.damage},${e.maxMoves},${e.energy ?? ''},${e.maxEnergy ?? ''},${withFacing ? 1 : 0},${nextTurn <= MAGE_PASSIVE_TURNS ? 1 : 0},${canDrain ? 1 : 0}|`;
    for (const o of s.units)
      if (
        o.hp > 0 &&
        o.player === attacker &&
        o !== e &&
        Math.abs(o.row - e.row) + Math.abs(o.col - e.col) <= e.maxMoves
      )
        uk += `${o.row},${o.col};`;
    uk += t.key;
    let mine = unitThreatCache.get(uk);
    if (!mine) {
      for (const a of per) a.fill(0);
      // Куда юнит дойдёт за полный запас очков (без учёта разворота).
      const rem = new Int8Array(N).fill(-1);
      const start = idx(e.row, e.col);
      const moves = e.maxMoves;
      rem[start] = moves;
      const q = [start];
      while (q.length) {
        const u = q.shift()!;
        const ur = Math.floor(u / COLS);
        const uc = u % COLS;
        if (rem[u]! <= 0) continue;
        for (const [dr, dc] of DIRS) {
          const nr = ur + dr;
          const nc = uc + dc;
          if (nr < 0 || nr >= ROWS || nc < 0 || nc >= COLS) continue;
          const v = idx(nr, nc);
          if (t.block[v] || t.river[v] || occ[v] || rem[v]! >= rem[u]! - 1) continue;
          rem[v] = rem[u]! - 1;
          q.push(v);
        }
      }
      for (let p = 0; p < N; p++) {
        const r = rem[p]!;
        if (r < 1) continue;
        const pr = Math.floor(p / COLS);
        const pc = p % COLS;
        fromR = pr;
        fromC = pc;
        const onTower = t.tower[p] === 1;
        switch (e.type) {
          case 'knight':
            for (const [dr, dc] of DIRS) mark(pr + dr, pc + dc, e.damage);
            break;
          case 'samurai':
            for (let dr = -1; dr <= 1; dr++)
              for (let dc = -1; dc <= 1; dc++) if (dr || dc) mark(pr + dr, pc + dc, e.damage);
            break;
          case 'cavalry':
            if (r >= 2) for (const [dr, dc] of DIRS) mark(pr + dr, pc + dc, e.damage);
            break;
          case 'archer': {
            const rad = onTower ? ARCHER_SQUARE_RADIUS_TOWER : ARCHER_SQUARE_RADIUS;
            for (let dr = -rad; dr <= rad; dr++)
              for (let dc = -rad; dc <= rad; dc++)
                if ((dr || dc) && Math.max(Math.abs(dr), Math.abs(dc)) <= r)
                  mark(pr + dr, pc + dc, e.damage);
            break;
          }
          case 'crossbow':
            if (r >= 2)
              for (let dr = -1; dr <= 1; dr++)
                for (let dc = -1; dc <= 1; dc++)
                  if (dr || dc)
                    for (let k = 1; k <= 2; k++) mark(pr + dr * k, pc + dc * k, e.damage);
            break;
          case 'catapult': {
            const max = onTower
              ? Math.round(CATAPULT_MAX_RANGE * TOWER_RANGE_MULTIPLIER)
              : CATAPULT_MAX_RANGE;
            for (let dr = -max; dr <= max; dr++)
              for (let dc = -max; dc <= max; dc++) {
                const d = Math.abs(dr) + Math.abs(dc);
                if (d >= CATAPULT_MIN_RANGE && d <= max) mark(pr + dr, pc + dc, e.damage);
              }
            break;
          }
          case 'mage': {
            // Маг бьёт на любое расстояние: урон = энергия − расстояние (Чебышёв).
            // Энергия к его ходу: текущая + восстановление + одна подзарядка
            // (mage-drain) от соседа, у которого больше 1 HP.
            if (nextTurn <= MAGE_PASSIVE_TURNS || p !== start) break;
            const energy = Math.min(
              e.maxEnergy ?? MAGE_MAX_ENERGY,
              (e.energy ?? 0) +
                MAGE_ENERGY_REGEN_PER_TURN +
                (canDrain ? MAGE_DRAIN_ENERGY_PER_HP : 0),
            );
            for (let rr = 0; rr < ROWS; rr++)
              for (let cc = 0; cc < COLS; cc++) {
                const d = Math.max(Math.abs(rr - pr), Math.abs(cc - pc));
                mark(rr, cc, energy - d);
              }
            break;
          }
        }
      }
      if (unitThreatCache.size > 4096) unitThreatCache.clear();
      mine = per.map((a) => a.slice());
      unitThreatCache.set(uk, mine);
    }
    // Вливаем удар этого юнита в «тройку сильнейших» по каждой клетке.
    const isFar = e.type === 'mage' || e.type === 'catapult';
    for (let l = 0; l < L; l++)
      for (let i = 0; i < N; i++) {
        let d = mine[l]![i]!;
        if (d <= 0) continue;
        if (isFar && d > far[l]![i]!) far[l]![i] = d;
        for (let k = 0; k < 3; k++) {
          if (d > top[k]![l]![i]!) {
            const tmp = top[k]![l]![i]!;
            top[k]![l]![i] = d;
            d = tmp;
          }
        }
      }
  }
  const sum = (l: number): Float32Array => {
    const out = new Float32Array(N);
    for (let i = 0; i < N; i++) out[i] = top[0]![l]![i]! + top[1]![l]![i]! + top[2]![l]![i]!;
    return out;
  };
  const dmgF = FACINGS.map((_, k) => sum(k + 1));
  const m: ThreatMap = { attacker, dmg: sum(0), far: far[0]!, dmgF, farF: far.slice(1) };
  if (threatCache.size > 128) threatCache.clear();
  threatCache.set(key, m);
  return m;
}
/** Сколько прочности у «типичного» врага, которого надо убить в ответ. */
const TYPICAL_EFF = 7;
/** Средняя ценность вражеского юнита при размене. */
const TYPICAL_WORTH = 3.5;

/**
 * Ожидаемая потеря ценности юнита от ответного хода врага.
 * `support` — моя карта ударов: если клетку прикрывают мои юниты, тот, кто
 * убьёт этот юнит, сам встанет под ответный удар — это размен, а не потеря.
 */
/** Векторы взгляда в порядке FACINGS (up, down, left, right). */
const FACING_VEC: ReadonlyArray<readonly [number, number]> = FACINGS.map((f) =>
  f === 'up' ? [-1, 0] : f === 'down' ? [1, 0] : f === 'left' ? [0, -1] : [0, 1],
);

/** Индекс слоя угрозы для взгляда юнита (удар сбоку/в спину сильнее). */
const facingIdx = (u: SerializedUnit): number => FACINGS.indexOf(facingOf(u));

/** Угроза юниту в его клетке с учётом того, куда он смотрит. */
export function threatOn(tm: ThreatMap, u: SerializedUnit): number {
  return tm.dmgF[facingIdx(u)]![idx(u.row, u.col)]!;
}

/**
 * Опасность для мага-стража, по которому придётся `load` урона (сумма ударов
 * по всем, кого он прикрывает). Больше энергии — маг гибнет. Плавно, с
 * запасом в 2 энергии: при скачке «0 или вся ценность» шаг мага назад
 * (−1 к удару) ничего не стоил, и на карте 100 маг потратил оба хода на
 * снятие щитов с других, а не отошёл на клетку, где выжил бы.
 */
function warderDanger(mage: SerializedUnit, load: number): number {
  const energy = mage.energy ?? 0;
  const lost = unitWorth(mage) + ENERGY_WORTH * energy;
  const share = Math.min(1, Math.max(0, (load - energy + 2) / 4));
  return share * lost + (1 - share) * ENERGY_WORTH * Math.min(load, energy) * 0.5;
}

export function unitDanger(
  s: GameState,
  u: SerializedUnit,
  tm: ThreatMap,
  support?: ThreatMap,
): number {
  if (u.hp <= 0) return 0;
  const dmg = threatOn(tm, u);
  if (dmg <= 0) return 0;
  // Щит мага: удар уходит в энергию мага-стража (1 к 1). Если энергии не
  // хватает — по правилам гибнет сам маг, а не прикрытый юнит. Враг этим
  // пользуется: бьёт ровно сильнее, чем у мага осталось энергии.
  if (u.wardedBy != null) {
    const mage = s.units.find((m) => m.id === u.wardedBy && m.hp > 0);
    if (mage) return warderDanger(mage, dmg);
  }
  const eff = u.hp + u.armor;
  const worth = unitWorth(u);
  if (dmg < eff) return worth * 0.35 * (dmg / eff);
  // Убьют издалека — это не размен: ответить стрелку нечем.
  if (!support || tm.farF[facingIdx(u)]![idx(u.row, u.col)]! >= eff) return worth;
  const back = 0.7 * TYPICAL_WORTH * Math.min(1, support.dmg[idx(u.row, u.col)]! / TYPICAL_EFF);
  return Math.max(0.25 * worth, worth - back);
}

/**
 * Опасность для всех юнитов игрока. Щит считается по стражу целиком: энергия
 * мага-стража одна на всех, кого он прикрывает, и враг может бить по
 * нескольким прикрытым юнитам подряд. Если сумма возможных ударов больше
 * энергии стража — под угрозой сам страж (так ИИ однажды потерял мага:
 * удары 12 и 20 по отдельности «влезали» в 20 энергии, а вместе — нет).
 */
export function totalDanger(s: GameState, p: Player, tm: ThreatMap, support?: ThreatMap): number {
  let d = 0;
  const load = new Map<number, number>();
  const farKills: number[] = [];
  for (const u of alive(s, p)) {
    const warder =
      u.wardedBy != null ? s.units.find((m) => m.id === u.wardedBy && m.hp > 0) : undefined;
    if (!warder) {
      const x = unitDanger(s, u, tm, support);
      if (tm.farF[facingIdx(u)]![idx(u.row, u.col)]! >= u.hp + u.armor) farKills.push(x);
      else d += x;
      continue;
    }
    const dmg = threatOn(tm, u);
    if (dmg > 0) load.set(warder.id, (load.get(warder.id) ?? 0) + dmg);
  }
  for (const [id, sum] of load) {
    const warder = s.units.find((m) => m.id === id)!;
    d += warderDanger(warder, sum);
  }
  // Издалека (маг, катапульта) за ход убивают по одному: маг тратит на удар
  // всю энергию. Раньше в зоне мага «гибли» все сразу, и удар по магу врага,
  // снижавший его энергию, «спасал» их всех — ИИ менял 17 энергии на 5
  // (партия 101) и проигрывал дуэль магов.
  if (farKills.length) {
    let slots = alive(s, other(p)).filter((e) => e.type === 'mage' || e.type === 'catapult').length;
    farKills.sort((a, b) => b - a);
    for (const v of farKills) d += slots-- > 0 ? v : SPARE_FAR_KILL * v;
  }
  return d;
}

/** Доля ценности тех, кого издалека убить не успеют (враг выбирает цель). */
const SPARE_FAR_KILL = 0.15;

/**
 * Дуэль магов на два хода вперёд. Маг под своим щитом гибнет, когда удар
 * больше его энергии. Карта угроз смотрит на один ответ врага, а маг врага,
 * подзаряжаясь от своих (+5 за ход сверх восстановления), обгоняет нашего
 * через ход: партия 101 — наш маг потратил 17 энергии на удар на 5 издалека
 * и через ход погиб. Здесь: сколько маг врага сможет ударить через ход
 * (два восстановления + подзарядка) против нашей энергии к тому моменту.
 * Штраф растёт с нехваткой.
 */
const MAGE_DUEL_EXTRA = 3;

export function mageDuelRisk(s: GameState, p: Player): number {
  const foes = alive(s, other(p)).filter((u) => u.type === 'mage');
  if (!foes.length) return 0;
  let r = 0;
  for (const m of alive(s, p)) {
    if (m.type !== 'mage') continue;
    const shield = Math.min(
      m.maxEnergy ?? MAGE_MAX_ENERGY,
      (m.energy ?? 0) + MAGE_ENERGY_REGEN_PER_TURN,
    );
    let worst = 0;
    for (const e of foes) {
      const charge = Math.min(
        e.maxEnergy ?? MAGE_MAX_ENERGY,
        (e.energy ?? 0) + 2 * MAGE_ENERGY_REGEN_PER_TURN + MAGE_DRAIN_ENERGY_PER_HP,
      );
      // Маг врага подойдёт на 2 клетки.
      const dist = Math.max(
        0,
        Math.max(Math.abs(m.row - e.row), Math.abs(m.col - e.col)) - e.maxMoves,
      );
      worst = Math.max(worst, charge - dist);
    }
    const guard = m.wardedBy === m.id ? shield : 0;
    const deficit = worst - guard - (m.hp - 1);
    // Живой маг решает партию (арена: с ним выигрываем, без него теряем всех),
    // поэтому штраф больше его ценности и начинается с запасом в 2 энергии.
    if (deficit > -2) r += (unitWorth(m) + MAGE_DUEL_EXTRA) * Math.min(1, (deficit + 2) / 4);
  }
  return r;
}

// ---------------------------------------------------------------- узкие места
export interface PathInfo {
  /** Доля кратчайших путей быстрых юнитов, проходящих через клетку (0..1). */
  share: Float32Array;
  /** Клетки, через которые идут все пути хотя бы одного быстрого юнита. */
  bottlenecks: number[];
  /** Чьи пути (id юнитов). */
  runners: number[];
}

/** Все кратчайшие пути до замка для самых быстрых юнитов игрока `p`. */
export function pathInfo(s: GameState, p: Player, cfg: StageConfig, maxRunners = 3): PathInfo {
  const units = alive(s, p)
    .map((u) => ({ u, t: unitTurns(s, u, cfg) }))
    .filter((x) => x.t < Infinity)
    .sort((a, b) => a.t - b.t);
  const best = units[0]?.t ?? Infinity;
  const runners = units.filter((x) => x.t <= best + 0.75).slice(0, maxRunners);
  const share = new Float32Array(N);
  const bottlenecks = new Set<number>();
  for (const { u } of runners) {
    const f = unitField(s, u, cfg);
    const start = idx(u.row, u.col);
    const D = f.dist[start]!;
    const fwd = dijkstra(f.out, [start]);
    // Клетки на кратчайших путях.
    const on: number[] = [];
    for (let i = 0; i < N; i++) if (fwd[i]! + f.dist[i]! <= D + EPS) on.push(i);
    const cntF = new Float64Array(N);
    const cntB = new Float64Array(N);
    cntF[start] = 1;
    on.sort((a, b) => fwd[a]! - fwd[b]!);
    for (const a of on) {
      if (!cntF[a]) continue;
      if (f.goal[a] && f.dist[a] === 0) continue; // путь кончается на входе в зону
      const e = f.out[a]!;
      for (let k = 0; k < e.length; k += 2) {
        const b = e[k]!;
        if (Math.abs(fwd[a]! + e[k + 1]! - fwd[b]!) < EPS && fwd[b]! + f.dist[b]! <= D + EPS)
          cntF[b]! += cntF[a]!;
      }
    }
    on.sort((a, b) => f.dist[a]! - f.dist[b]!);
    for (const a of on) {
      if (f.goal[a] && f.dist[a] === 0) {
        cntB[a] = 1;
        continue;
      }
      const e = f.out[a]!;
      let c = 0;
      for (let k = 0; k < e.length; k += 2) {
        const b = e[k]!;
        if (Math.abs(f.dist[a]! - e[k + 1]! - f.dist[b]!) < EPS) c += cntB[b]!;
      }
      cntB[a] = c;
    }
    const total = cntB[start]!;
    if (!total) continue;
    for (const a of on) {
      if (a === start) continue;
      const sh = (cntF[a]! * cntB[a]!) / total;
      if (sh > share[a]!) share[a] = sh;
      if (sh >= 1 - EPS && !f.goal[a]) bottlenecks.add(a);
    }
  }
  return { share, bottlenecks: [...bottlenecks], runners: runners.map((x) => x.u.id) };
}
