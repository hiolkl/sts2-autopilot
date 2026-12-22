/**
 * 原生战斗由外部 mod 自行启动，提供重算恢复动作与启发式备用出牌。
 */
import type { Sts2BattleState, Sts2PlayerState, Sts2CardState } from '../types.ts';

export interface CombatPlayAction {
  card: Sts2CardState;
  cardIndex: number;
  targetIndex?: number;
}

export interface CombatPlan {
  plays: CombatPlayAction[];
  shouldEndTurn: boolean;
}

/**
 * 轻量启发式备用出牌逻辑：当外部 mod 未开启时的简单安全出牌规则。
 * 规则：先计算敌方总威胁伤害 -> 优先打防御牌格挡 -> 剩余费用打最低血量敌人 -> 结束回合。
 */
export function planCombatHeuristic(
  battle: Sts2BattleState,
  player: Sts2PlayerState,
): CombatPlan {
  const hand = (player.hand ?? []).map((c, index) => ({ card: c, index }));
  const enemies = (battle.enemies ?? []).filter((e) => !e.is_dead && e.hp > 0);

  if (enemies.length === 0) {
    return { plays: [], shouldEndTurn: true };
  }

  // 1. 计算敌方对玩家的总威胁伤害
  let incomingDamage = 0;
  for (const enemy of enemies) {
    for (const intent of enemy.intents ?? []) {
      if (intent.damage && intent.damage > 0) {
        const hits = intent.hits ?? 1;
        incomingDamage += intent.damage * hits;
      }
    }
  }

  let currentEnergy = player.energy ?? 3;
  const plays: CombatPlayAction[] = [];
  // 真实载荷 cost 是纯数字字符串，统一换算成数值再比较/扣费，避免字符串参与算术。
  const cardCost = (card: { cost?: number | string }): number => {
    const raw = card.cost;
    if (typeof raw === 'number') return Number.isFinite(raw) ? raw : 1;
    if (typeof raw === 'string' && /^\d+$/u.test(raw.trim())) return Number(raw.trim());
    return 1;
  };

  // 2. 若受到攻击且有格挡牌，优先使用技能防御牌
  if (incomingDamage > 0) {
    const defenseCards = hand.filter(
      ({ card }) => card.type === 'Skill' && card.can_play !== false && cardCost(card) <= currentEnergy,
    );
    for (const item of defenseCards) {
      if (currentEnergy >= cardCost(item.card)) {
        plays.push({ card: item.card, cardIndex: item.index });
        currentEnergy -= cardCost(item.card);
      }
    }
  }

  // 3. 找出当前生命值最低的敌人作为集火目标
  let targetIdx = 0;
  let lowestHp = 99999;
  enemies.forEach((e, idx) => {
    if (e.hp < lowestHp) {
      lowestHp = e.hp;
      targetIdx = idx;
    }
  });

  // 4. 将剩余费用用于打攻击牌
  const attackCards = hand.filter(
    ({ card, index }) =>
      card.type === 'Attack' &&
      card.can_play !== false &&
      cardCost(card) <= currentEnergy &&
      !plays.some((p) => p.cardIndex === index),
  );

  for (const item of attackCards) {
    if (currentEnergy >= cardCost(item.card)) {
      plays.push({ card: item.card, cardIndex: item.index, targetIndex: targetIdx });
      currentEnergy -= cardCost(item.card);
    }
  }

  return { plays, shouldEndTurn: true };
}
