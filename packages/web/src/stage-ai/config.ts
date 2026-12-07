/**
 * Все ручки поэтапного ИИ в одном месте — как `config` в Path Connect.
 * Единицы: «ход» = один ход игрока (все очки движения юнита), баллы — условные.
 */
export interface StageConfig {
  /** Пешим через реку: сколько ходов уходит на мост (2 хода стройки + подход). */
  bridgeTurns: number;
  /** Сколько очков «прочности» (hp+броня) защитников замка реально мешают врагу.
   *  Сверх этого защитники гонку не меняют — их можно выводить в атаку. */
  defenderCap: number;
  /** Сколько прочности враг снимает за ход, когда штурмует замок. */
  killRate: number;
  /** Баллов за один ход гонки. */
  wRace: number;
  /** Доля «личного» продвижения юнита к замку врага (в ходах) в развитии. */
  wProgress: number;
  /** Баллов за клетку, через которую идут ВСЕ кратчайшие пути врага. */
  wBottleneck: number;
  /** Множитель материала (ценность юнитов). */
  wMaterial: number;
  /** Множитель риска потерять юнит в ответный ход врага. */
  wRisk: number;
  /** Множитель давления — моей угрозы убить врага в следующий ход. */
  wPressure: number;
  /** Крафт оружия / брони. */
  wCraft: number;
  wCraftArmor: number;
  /** Сколько лучших первых ходов проверять прогнозом ответа (0 — без прогноза). */
  look: number;
  /** Действие ниже этого балла не делаем — лучше закончить ход. */
  minScore: number;
  /** Шум к баллам (0 — детерминированно). Для лёгкого уровня. */
  noise: number;
  /** Предохранитель: максимум действий за ход. */
  maxActions: number;
}

export const DEFAULT_CONFIG: StageConfig = {
  bridgeTurns: 3,
  defenderCap: 18,
  killRate: 12,
  wRace: 2,
  wProgress: 0.5,
  wBottleneck: 0.5,
  wMaterial: 1,
  wRisk: 1,
  wPressure: 0.4,
  wCraft: 1.2,
  wCraftArmor: 1,
  look: 4,
  minScore: 0.05,
  noise: 0,
  maxActions: 16,
};

/** Ценность юнитов (материал). Рыцарь дороже из-за стройки мостов. */
export const UNIT_VALUE: Record<string, number> = {
  knight: 3.5,
  cavalry: 4,
  archer: 3,
  catapult: 3,
  crossbow: 3,
  samurai: 3,
  mage: 4,
};

export type Difficulty = 'easy' | 'medium' | 'hard' | 'impossible';

/** Уровни — не «поддавки», а глубина прогноза и шум. */
export function configFor(difficulty: Difficulty | string | null | undefined): StageConfig {
  switch (difficulty) {
    case 'easy':
      return { ...DEFAULT_CONFIG, look: 0, noise: 0.6 };
    case 'medium':
      return { ...DEFAULT_CONFIG, look: 2, noise: 0.15 };
    case 'impossible':
      return { ...DEFAULT_CONFIG, look: 8 };
    default:
      return { ...DEFAULT_CONFIG };
  }
}
