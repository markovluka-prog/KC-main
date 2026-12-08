/**
 * Поэтапный ИИ Knights and Castles (по методу ИИ из Path Connect).
 *
 *  1. analyze.ts — гонка до вражеского замка у обеих сторон, кратчайшие
 *     пути врага и узкие места на них, карта угроз.
 *  2. scoreAll — у каждого законного действия баллы по понятным статьям:
 *       развитие — моя гонка короче (+ личное продвижение юнита);
 *       блок     — гонка врага длиннее (+ занять его узкое место);
 *       материал — убить/ранить врага, не потерять своих;
 *       риск     — сколько ценности враг снимет ответным ходом;
 *       экономика — крафт.
 *     Развитие и блок взвешиваются по темпу, как в Path Connect:
 *     если я успеваю первым — развитие 4/3, блок 2/3; если враг — наоборот.
 *  3. chooseTurn — план хода собирается жадно (лучшее действие, пересчёт,
 *     снова лучшее…). Для `look` лучших первых действий доигрываем план,
 *     прогнозируем ответный ход врага тем же ИИ и берём план, после
 *     которого позиция (гонка + материал) лучше всего.
 */
import {
  applyAction,
  endTurn,
  generateActionsForPlayer,
  mulberry32,
  type GameState,
  type Player,
  type Rng,
  type SerializedUnit,
  type ServerAction,
} from '@kc/game-rules';
import {
  alive,
  idx,
  material,
  moverFirst,
  other,
  pathInfo,
  armyTurns,
  raceOf,
  threatMap,
  totalDanger,
  threatOn,
  mageDuelRisk,
  type PathInfo,
  type Race,
  type ThreatMap,
} from './analyze.js';
import { DEFAULT_CONFIG, type StageConfig } from './config.js';

const RACE_CAP = 40;
const cap = (x: number): number => Math.min(x, RACE_CAP);

export interface Parts {
  dev: number;
  progress: number;
  block: number;
  bottleneck: number;
  material: number;
  risk: number;
  /** Давление: насколько выросла моя угроза убить врага в следующий ход. */
  pressure: number;
  econ: number;
}

export interface Scored {
  action: ServerAction;
  after: GameState;
  parts: Parts;
  score: number;
  win: boolean;
  /** Удар того же юнита следом (комбинация «подойти и ударить»). */
  follow?: Scored;
}

export interface StepContext {
  me: Player;
  op: Player;
  raceMe: Race;
  raceOp: Race;
  meFirst: boolean;
  /** Веса темпа в третях: 4 = 4/3, 2 = 2/3. */
  kDev: number;
  kBlock: number;
  opPaths: PathInfo;
}

/** Карта только дальних ударов — для «давления». */
const farCache = new WeakMap<ThreatMap, ThreatMap>();
function farOnly(tm: ThreatMap): ThreatMap {
  let f = farCache.get(tm);
  if (!f) {
    f = { attacker: tm.attacker, dmg: tm.far, far: tm.far, dmgF: tm.farF, farF: tm.farF };
    farCache.set(tm, f);
  }
  return f;
}

function unitIdOf(a: ServerAction): number | null {
  return 'unitId' in a && typeof a.unitId === 'number' ? a.unitId : null;
}

export function stepContext(s: GameState, me: Player, cfg: StageConfig): StepContext {
  const op = other(me);
  const raceMe = raceOf(s, me, cfg);
  const raceOp = raceOf(s, op, cfg);
  const meFirst = moverFirst(raceMe, raceOp);
  return {
    me,
    op,
    raceMe,
    raceOp,
    meFirst,
    kDev: meFirst ? 4 : 2,
    kBlock: meFirst ? 2 : 4,
    opPaths: pathInfo(s, op, cfg),
  };
}

// ============================================================
//  ЭТАП 2. Баллы каждого законного действия.
// ============================================================
export interface ScoreOpts {
  /** Оценивать только действия этого юнита (для «подойти и ударить»). */
  onlyUnit?: number;
  /** Добавлять к шагу лучший следующий удар того же юнита. */
  combos?: boolean;
}

/** Враг в радиусе `r` (Чебышёв) от клетки — подход к нему может кончиться ударом. */
function enemyNear(s: GameState, me: Player, row: number, col: number, r: number): boolean {
  return s.units.some((u) => u.player !== me && u.hp > 0 && Math.max(Math.abs(u.row - row), Math.abs(u.col - col)) <= r);
}

/** Доля продвижения, которая засчитывается шагу под смертельный удар. */
const DOOMED_STEP_SHARE = 0.25;

/** Юнит убьют следующим ходом: удар не меньше прочности и щит не спасёт. */
function doomed(s: GameState, u: SerializedUnit, opTm: ThreatMap): boolean {
  const dmg = threatOn(opTm, u);
  if (dmg < u.hp + u.armor) return false;
  const warder = u.wardedBy != null ? s.units.find((m) => m.id === u.wardedBy && m.hp > 0) : undefined;
  return !warder || (warder.energy ?? 0) < dmg;
}

export function scoreAll(
  s: GameState,
  me: Player,
  cfg: StageConfig,
  rng: Rng,
  ctx = stepContext(s, me, cfg),
  opts: ScoreOpts = { combos: true },
): Scored[] {
  const { op } = ctx;
  const tm0 = threatMap(s, op);
  const myTm0 = threatMap(s, me, false);
  const danger0 = totalDanger(s, me, tm0, myTm0) + mageDuelRisk(s, me);
  const pressure0 = totalDanger(s, op, farOnly(myTm0), tm0);
  const matMe0 = material(s, me);
  const matOp0 = material(s, op);
  const army0 = armyTurns(s, me, cfg);
  const out: Scored[] = [];
  for (const a of generateActionsForPlayer(s, me)) {
    if (opts.onlyUnit != null && unitIdOf(a) !== opts.onlyUnit) continue;
    const res = applyAction(s, a, rng);
    if (!res.ok) continue;
    const s2 = res.value;
    const win = s2.winner === me;
    const id = unitIdOf(a);
    const u0 = id != null ? s.units.find((u) => u.id === id) : undefined;
    const u1 = id != null ? s2.units.find((u) => u.id === id && u.hp > 0) : undefined;

    const raceMe = raceOf(s2, me, cfg);
    const raceOp = raceOf(s2, op, cfg);
    const dev = cap(ctx.raceMe.total) - cap(raceMe.total);
    const block = cap(raceOp.total) - cap(ctx.raceOp.total);

    // Продвижение армии: погибший юнит слагаемое не меняет (потерю считает материал).
    let progress = 0;
    const army1 = armyTurns(s2, me, cfg);
    for (const [uid, t0] of army0) {
      const t1 = army1.get(uid);
      if (t1 !== undefined) progress += t0 - t1;
    }
    let bottleneck = 0;
    if (u0 && u1 && (u0.row !== u1.row || u0.col !== u1.col)) {
      bottleneck = ctx.opPaths.share[idx(u1.row, u1.col)]! - ctx.opPaths.share[idx(u0.row, u0.col)]!;
    }

    const mat = material(s2, me) - matMe0 - (material(s2, op) - matOp0);
    const opTm = threatMap(s2, op);
    const myTm = threatMap(s2, me, false);
    const risk = -(totalDanger(s2, me, opTm, myTm) + mageDuelRisk(s2, me) - danger0);
    // Зеркало риска: сколько ценности врага я смогу снять следующим ходом
    // УДАРОМ ИЗДАЛЕКА (маг, катапульта). Это ведёт мага на дистанцию удара по
    // магу врага под щитом. Ближний бой сюда не входит: с ним давление тянуло
    // под удар всю армию и в арене играло хуже.
    // Только прибавка: угрозу «убить всех в зоне» маг всё равно не исполнит
    // (за ход — один удар), а штраф за её потерю запрещал тратить энергию на
    // настоящий удар. Партия 101: маг не убил мага врага (удар 11 при щите 5),
    // потому что «давление» падало на 28. Цену энергии и так считает материал.
    const pressure = Math.max(0, totalDanger(s2, op, farOnly(myTm), opTm) - pressure0);
    let econ = 0;
    if (a.kind === 'craft') econ = cfg.wCraft;
    else if (a.kind === 'craft-armor') econ = cfg.wCraftArmor;

    const parts: Parts = { dev, progress, block, bottleneck, material: mat, risk, pressure, econ };
    let positional =
      (cfg.wRace / 3) * (ctx.kDev * (dev + cfg.wProgress * progress) + ctx.kBlock * (block + cfg.wBottleneck * bottleneck));
    // Шаг под смертельный удар почти ничего не даёт гонке: юнит не дойдёт.
    // Риск такой шаг не штрафует, если юнит и до шага был обречён, — так
    // конник шёл вперёд под мага врага (карта 100) вместо того, чтобы отойти.
    if (positional > 0 && u0 && u1 && (u0.row !== u1.row || u0.col !== u1.col) && doomed(s2, u1, opTm)) {
      positional *= DOOMED_STEP_SHARE;
    }
    let score =
      positional +
      cfg.wMaterial * mat +
      cfg.wRisk * risk +
      cfg.wPressure * pressure +
      econ;
    if (win) score += 1000;
    const sc: Scored = { action: a, after: s2, parts, score, win };
    // «Подойти и ударить»: шаг к врагу сам по себе опасен, но если тем же
    // юнитом в этот же ход можно ударить — считаем шаг вместе с ударом.
    if (opts.combos && a.kind === 'move' && u1 && u1.movesLeft > 0 && !win && enemyNear(s2, me, u1.row, u1.col, 3)) {
      const ctx2: StepContext = { ...ctx, raceMe, raceOp };
      const follow = scoreAll(s2, me, cfg, rng, ctx2, { onlyUnit: u1.id }).find((x) => x.action.kind !== 'move');
      if (follow && follow.score > 0) {
        sc.follow = follow;
        sc.score += follow.score;
      }
    }
    if (cfg.noise) sc.score += cfg.noise * (Math.random() * 2 - 1);
    out.push(sc);
  }
  out.sort((x, y) => y.score - x.score);
  return out;
}

// ============================================================
//  ЭТАП 3. План хода и прогноз ответа.
// ============================================================
export interface PlanStep {
  scored: Scored;
  ctx: StepContext;
}

export interface Plan {
  steps: PlanStep[];
  end: GameState;
}

/** Оружие, которое надо надеть: отдаём юниту с самым сильным ударом. */
function equipStep(s: GameState, me: Player, rng: Rng): { action: ServerAction; after: GameState } | null {
  const cands = generateActionsForPlayer(s, me).filter((a) => a.kind === 'equip-weapon');
  cands.sort((a, b) => {
    const ua = s.units.find((u) => u.id === unitIdOf(a));
    const ub = s.units.find((u) => u.id === unitIdOf(b));
    return (ub?.damage ?? 0) - (ua?.damage ?? 0);
  });
  for (const a of cands) {
    const r = applyAction(s, a, rng);
    if (r.ok) return { action: a, after: r.value };
  }
  return null;
}

const ZERO: Parts = { dev: 0, progress: 0, block: 0, bottleneck: 0, material: 0, risk: 0, pressure: 0, econ: 0 };

/** Жадный план: лучшее действие → пересчёт → снова лучшее, пока есть смысл. */
export function greedyPlan(s: GameState, me: Player, cfg: StageConfig, rng: Rng, first?: Scored, firstCtx?: StepContext): Plan {
  const steps: PlanStep[] = [];
  if (first && firstCtx) {
    steps.push({ scored: first, ctx: firstCtx });
    s = first.after;
  }
  while (steps.length < cfg.maxActions && s.winner === null) {
    const ctx = stepContext(s, me, cfg);
    if (s.pendingWeaponEquip) {
      const e = equipStep(s, me, rng);
      if (!e) break;
      steps.push({ scored: { action: e.action, after: e.after, parts: ZERO, score: 0, win: false }, ctx });
      s = e.after;
      continue;
    }
    const best = scoreAll(s, me, cfg, rng, ctx)[0];
    if (!best || best.score < cfg.minScore) break;
    steps.push({ scored: best, ctx });
    s = best.after;
  }
  return { steps, end: s };
}

/** Оценка позиции для сравнения планов (после ответа врага). */
export function positionValue(s: GameState, me: Player, cfg: StageConfig): number {
  if (s.winner === me) return 1e6;
  if (s.winner === other(me)) return -1e6;
  const rMe = raceOf(s, me, cfg);
  const rOp = raceOf(s, other(me), cfg);
  return cfg.wRace * (cap(rOp.total) - cap(rMe.total)) + cfg.wMaterial * (material(s, me) - material(s, other(me)));
}

export interface LookEntry {
  first: Scored;
  plan: Plan;
  reply: Plan;
  value: number;
  raceMe: number;
  raceOp: number;
}

export interface TurnDecision {
  me: Player;
  actions: ServerAction[];
  plan: Plan;
  reason: 'win' | 'look' | 'greedy' | 'idle';
  root: Scored[];
  rootCtx: StepContext;
  look: LookEntry[];
  best: LookEntry | null;
  /** Миллисекунды на раздумья. */
  ms: number;
}

export function chooseTurn(state: GameState, me: Player, cfg: StageConfig = DEFAULT_CONFIG, seed = 1): TurnDecision {
  const t0 = Date.now();
  const rng = mulberry32(seed);
  const rootCtx = stepContext(state, me, cfg);
  const finish = (plan: Plan, reason: TurnDecision['reason'], root: Scored[], look: LookEntry[] = [], best: LookEntry | null = null): TurnDecision => ({
    me,
    actions: plan.steps.map((p) => p.scored.action),
    plan,
    reason,
    root,
    rootCtx,
    look,
    best,
    ms: Date.now() - t0,
  });

  if (state.pendingWeaponEquip) {
    const plan = greedyPlan(state, me, cfg, rng);
    return finish(plan, plan.steps.length ? 'greedy' : 'idle', []);
  }
  const root = scoreAll(state, me, cfg, rng, rootCtx);
  const win = root.find((x) => x.win);
  if (win) return finish({ steps: [{ scored: win, ctx: rootCtx }], end: win.after }, 'win', root);

  const firsts = root.filter((x) => x.score >= cfg.minScore);
  if (!firsts.length) return finish({ steps: [], end: state }, 'idle', root);
  if (!cfg.look) return finish(greedyPlan(state, me, cfg, rng, firsts[0], rootCtx), 'greedy', root);

  const replyCfg: StageConfig = { ...cfg, look: 0, noise: 0 };
  const op = other(me);
  const look: LookEntry[] = [];
  for (const first of firsts.slice(0, cfg.look)) {
    const plan = greedyPlan(state, me, cfg, rng, first, rootCtx);
    const reply = plan.end.winner === null ? greedyPlan(endTurn(plan.end), op, replyCfg, rng) : { steps: [], end: plan.end };
    const fin = reply.end;
    look.push({
      first,
      plan,
      reply,
      value: positionValue(fin, me, cfg),
      raceMe: raceOf(fin, me, cfg).total,
      raceOp: raceOf(fin, op, cfg).total,
    });
  }
  const best = [...look].sort((a, b) => b.value - a.value || b.first.score - a.first.score)[0]!;
  return finish(best.plan, 'look', root, look, best);
}

// ============================================================
//  Объяснение — почему ИИ так сходил.
// ============================================================
const UNIT_RU: Record<string, string> = {
  knight: 'рыцарь',
  cavalry: 'конник',
  archer: 'лучник',
  catapult: 'катапульта',
  crossbow: 'арбалетчик',
  samurai: 'самурай',
  mage: 'маг',
};

/** Строки в объяснении — как на экране (в живой игре строки ИИ перевёрнуты,
 *  если игрок 1 снизу). Ставится на время explainTurn. */
let flipView = false;

/** Клетка как на экране: буква — столбец слева направо, число — строка сверху вниз. */
export const cellName = (r: number, c: number): string =>
  `${'ABCDEFGHIJKLMNOPQRST'[c]}${(flipView ? 19 - r : r) + 1}`;

export function actionName(s: GameState, a: ServerAction): string {
  const id = unitIdOf(a);
  const u = id != null ? s.units.find((x) => x.id === id) : undefined;
  const who = u ? `${UNIT_RU[u.type] ?? u.type} ${cellName(u.row, u.col)}` : '';
  switch (a.kind) {
    case 'move':
      return `${who} → ${cellName(a.row, a.col)}`;
    case 'attack':
      return `${who} бьёт ${cellName(a.targetRow, a.targetCol)}`;
    case 'mage-attack':
      return `${who} магией по ${cellName(a.targetRow, a.targetCol)} (${a.damage})`;
    case 'build-bridge':
      return `${who} строит мост ${cellName(a.row, a.col)}`;
    case 'build-tower':
      return `${who} строит башню ${cellName(a.row, a.col)}`;
    case 'craft':
      return `${who} куёт оружие`;
    case 'craft-armor':
      return `${who} куёт броню`;
    case 'castle-heal':
      return `${who} лечится в замке`;
    case 'equip-weapon':
      return `${who} надевает оружие`;
    default:
      return `${who} ${a.kind}`;
  }
}

const f1 = (x: number): string => (Math.abs(x) < 0.05 ? '0' : x.toFixed(1));
const third = (k: number): string => (k === 4 ? '4/3' : '2/3');

export function explainStep(before: GameState, st: PlanStep): string {
  const p = st.scored.parts;
  const bits: string[] = [];
  if (st.scored.win) bits.push('ПОБЕДА');
  if (Math.abs(p.dev) >= 0.05 || Math.abs(p.progress) >= 0.05) bits.push(`развитие ${f1(p.dev)}/${f1(p.progress)}`);
  if (Math.abs(p.block) >= 0.05 || Math.abs(p.bottleneck) >= 0.05) bits.push(`блок ${f1(p.block)}/${f1(p.bottleneck)}`);
  if (Math.abs(p.material) >= 0.05) bits.push(`материал ${f1(p.material)}`);
  if (Math.abs(p.risk) >= 0.05) bits.push(`риск ${f1(p.risk)}`);
  if (Math.abs(p.pressure) >= 0.05) bits.push(`давление ${f1(p.pressure)}`);
  if (p.econ) bits.push(`экономика ${f1(p.econ)}`);
  if (st.scored.follow) bits.push(`ради удара следом (+${f1(st.scored.follow.score)})`);
  return `${actionName(before, st.scored.action)} — ${bits.join(', ') || 'без баллов'}; итог ${f1(st.scored.score)}`;
}

export function explainTurn(state: GameState, d: TurnDecision, flipRows = false): string {
  flipView = flipRows;
  try {
    return explainTurnText(state, d);
  } finally {
    flipView = false;
  }
}

function explainTurnText(state: GameState, d: TurnDecision): string {
  const c = d.rootCtx;
  const lines = [
    `Гонка: ИИ ${f1(c.raceMe.total)} хода (дойти ${f1(c.raceMe.eta)} + осада ${f1(c.raceMe.siege)}), ` +
      `враг ${f1(c.raceOp.total)} (${f1(c.raceOp.eta)} + ${f1(c.raceOp.siege)}). ` +
      `${c.meFirst ? 'ИИ успевает первым' : 'Враг успевает первым'} → развитие ${third(c.kDev)}, блок ${third(c.kBlock)}.`,
  ];
  if (c.opPaths.bottlenecks.length)
    lines.push(`Узкие места врага: ${c.opPaths.bottlenecks.map((i) => cellName(Math.floor(i / 20), i % 20)).join(', ')}.`);
  let s = state;
  for (const st of d.plan.steps) {
    lines.push('• ' + explainStep(s, st));
    s = st.scored.after;
  }
  if (!d.plan.steps.length) lines.push('• ход пропущен: нет действия с пользой');
  if (d.best) {
    const replyNames: string[] = [];
    let rs = endTurn(d.best.plan.end);
    for (const st of d.best.reply.steps) {
      replyNames.push(actionName(rs, st.scored.action));
      rs = st.scored.after;
    }
    lines.push(
      `Прогноз ответа: ${replyNames.join('; ') || 'пропуск'} → гонка ИИ ${f1(d.best.raceMe)}, враг ${f1(d.best.raceOp)} ` +
        `(проверено вариантов: ${d.look.length}).`,
    );
  }
  lines.push(`Думал ${d.ms} мс.`);
  return lines.join('\n');
}

export { alive };
