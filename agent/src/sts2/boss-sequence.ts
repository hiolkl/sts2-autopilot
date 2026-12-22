/**
 * 关底 Boss 序列位置判定：把「刚打完的是第几只、后面还有没有」算清楚，
 * 交给战报提示词用，避免模型在最终 Boss 打完后还脑补下一个敌人。
 *
 * 事实来源：`state.map.bosses` 是本幕有序 Boss 序列（三幕为女王 → 永世沙漏），
 * 名字对不上时退回本局已打完的最终幕 Boss 场次计数；两者都不可信时才按三幕双 Boss 兜底。
 */

export type Sts2BossPhase = 'non_final' | 'final_first' | 'final_last';

export interface Sts2BossSequence {
  /** non_final=非最终幕；final_first=双 Boss 第 1 只刚打完；final_last=最终 Boss 已击杀、整局通关。 */
  phase: Sts2BossPhase;
  /** 刚打完的是本幕第几只 Boss（1 起）。 */
  bossIndex: number;
  /** 本幕 Boss 总数。 */
  bossTotal: number;
  bossName?: string;
  /** 紧接着还要打的 Boss；已通关时不给。 */
  nextBossName?: string;
}

const FINAL_ACT = 3;

function normName(value: unknown): string {
  return String(value ?? '').trim().toLowerCase();
}

/** 判定刚结束的这场 Boss 战在本幕序列中的位置；非 Boss 战或幕次未知时按非最终幕处理。 */
export function resolveSts2BossSequence(input: {
  act: number;
  combatType?: string;
  /** 刚打完这场的敌人名（战报摘要里的 enemies）。 */
  enemies: readonly string[];
  /** `state.map.bosses`：本幕有序 Boss 序列。 */
  mapBosses?: ReadonlyArray<{ id?: string; name?: string }>;
  /** 本场之前已经打完的最终幕 Boss 场次（0 表示这是第 1 场）。 */
  finishedFinalBosses?: number;
  /** 战斗结束时已进入 victory / game_over 等终局状态。 */
  runEnded?: boolean;
}): Sts2BossSequence {
  const act = Number(input.act) || 0;
  const isBossFight = /^boss$/iu.test(String(input.combatType ?? ''));
  const bosses = (input.mapBosses ?? []).filter(boss => boss && (boss.id || boss.name));
  const isFinalAct = act === FINAL_ACT && isBossFight;
  const enemyKeys = input.enemies.map(normName).filter(Boolean);

  if (!isFinalAct) {
    const total = bosses.length || 1;
    const matched = bosses.findIndex(boss => {
      const keys = [normName(boss.name), normName(boss.id)].filter(Boolean);
      return keys.some(key => enemyKeys.some(enemy => enemy.includes(key) || key.includes(enemy)));
    });
    return {
      phase: 'non_final',
      bossIndex: matched >= 0 ? matched + 1 : 1,
      bossTotal: total,
      ...(bosses[matched]?.name ? { bossName: bosses[matched].name } : {}),
      ...(matched >= 0 && matched + 1 < total && bosses[matched + 1]?.name ? { nextBossName: bosses[matched + 1].name } : {}),
    };
  }

  // 三幕为双 Boss 连战：序列缺失时按 2 场兜底，避免把第 1 只误判成最终击杀。
  const total = bosses.length || 2;
  const matched = bosses.findIndex(boss => {
    const keys = [normName(boss.name), normName(boss.id)].filter(Boolean);
    return keys.some(key => enemyKeys.some(enemy => enemy.includes(key) || key.includes(enemy)));
  });
  const byCounter = Math.max(1, (input.finishedFinalBosses ?? 0) + 1);
  const bossIndex = Math.min(matched >= 0 ? matched + 1 : byCounter, total);
  const isLast = input.runEnded === true || bossIndex >= total;
  return {
    phase: isLast ? 'final_last' : 'final_first',
    bossIndex,
    bossTotal: total,
    ...(bosses[bossIndex - 1]?.name ? { bossName: bosses[bossIndex - 1].name } : {}),
    ...(isLast ? {} : (bosses[bossIndex]?.name ? { nextBossName: bosses[bossIndex].name } : {})),
  };
}
