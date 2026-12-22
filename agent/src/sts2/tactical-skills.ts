/**
 * STS2 条件触发微型战术卡：
 * 仅保留纯确定性的高价值提醒（如缺星辉供给），未命中时返回空数组实现零开销。
 */
import { createDeckProfile } from './advisor.ts';
import type { Sts2GameState } from './types.ts';

const TACTICAL_SKILL_DECISIONS = new Set([
  'card_reward',
  'shop',
  'boss_relic',
  'relic_select',
]);

/** 按当前局面与牌组轮廓返回最多 2 条命中的微型战术卡；未命中时返回空数组。 */
export function collectSts2TacticalSkills(input: {
  decision: string;
  state: Sts2GameState;
}): string[] {
  if (!TACTICAL_SKILL_DECISIONS.has(input.decision)) return [];
  const deck = Array.isArray(input.state.player?.deck) ? input.state.player.deck : [];
  const profile = createDeckProfile(deck);
  const skills: string[] = [];

  // 储君：已有多个耗星牌但缺少产星供给
  const starProducers = profile.starProducerCount ?? 0;
  const starConsumers = profile.starConsumerCount ?? 0;
  if (starConsumers >= 2 && starProducers === 0) {
    skills.push(`【缺星辉供给】牌组已有 ${starConsumers} 张耗星牌但 0 张产星牌，耗星牌极易卡手，建议优先补充产星手段或谨慎继续抓耗星牌。`);
  }

  return skills.slice(0, 2);
}
