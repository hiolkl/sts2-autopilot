import { createHash } from 'node:crypto';
import {executeNeighborRequest} from '../compat/neighbor-execution.ts';
import {setTimeout as delay} from 'node:timers/promises';
import {executeSts2Model,Sts2ModelRequestError} from './model-execution.ts';
import type { Sts2GameState, Sts2ActionPayload } from "./types.ts";
import type { Sts2Simulation } from "./sim-client.ts";
import type { Sts2AdvisorReport } from "./advisor.ts";
import { createDeckProfile } from "./advisor.ts";
import type { Sts2CombatSummary } from './agent-loop.ts';
import type { Sts2UsageQueryContext } from './card-usage-types.ts';
import { cleanSts2CardDescription, countSts2PermanentEnergyRelics, formatSts2RekindlableRelicName, formatSts2RelicDisplayName, getSts2FloorPhase, getSts2SelectedCardIndexes, isSts2CardUpgradable, isSts2DreadMode, isSts2PickupOnlyRelic, isSts2RekindlableRelic, isSts2RelicExhausted } from './state-utils.ts';
import { isSts2EternalCard } from './routine-removal.ts';
import type { Sts2SeedAssistanceConfig, Sts2LlmConfig } from './config.ts';
import type { Sts2RecentCombatRecord } from './local-decision.ts';
import type { Sts2DecisionSource } from './decision-source.ts';
import { STS2_DECISION_REASON_MAX_CHARS } from './decision-scenes.ts';
import type { Sts2LocalStore } from './local-store.ts';
import type { Sts2LocalKnowledge } from './local-knowledge.ts';
import { createSts2PromptCompleter, type Sts2PromptCompleter } from './local-model.ts';
import { chooseSts2OptionLocally, type Sts2AppliedLearning } from './local-decision.ts';

export interface Sts2ChoiceCandidate {
  index: number;
  label: string;
  /** 候选的原始说明（事件选项描述、卡牌文本），只用于机制词条命中，不进提示词候选列表。 */
  description?: string;
  cardIds?: string[];
  actions?: Sts2ActionPayload[];
  route_nodes?: { x: number; y: number; type: string }[];
  /** 该候选进入的首个地图节点；路线 DP 摘要的起点。 */
  route_start?: { x: number; y: number; type: string };
}

export interface Sts2CognitiveChoice {
  index: number;
  /** 同一选择页的一次完整有序多选，不是候选排名。 */
  indices?: number[];
  reason: string;
  decisionId?: string;
  followUp?: Sts2EventFollowUp;
  /** 奖励页满槽药水合并进选牌决策时：true 表示放弃全部待决药水。 */
  keep_potions?: boolean;
  /** 奖励页满槽药水合并进选牌决策时：指定用哪瓶待决药水替换哪个现有药水槽位。 */
  potion_replacements?: Array<{ potion_index: number; discard_slot: number }>;
  /** 本局行动纲领（核心轴 / 短板 / 禁抓），更新后写入 continuity 供后续决策延续。 */
  playbook?: string;
  /** 直播归票来源，仅由本地流程填写。 */
  decisionSource?: Sts2DecisionSource;
  broadcast?: string;
  appliedLearning?: Sts2AppliedLearning;
}

/** 奖励页上因药水栏已满而暂缓处理的待决药水（并入同一次 card_reward 决策）。 */
export interface Sts2PendingPotionReward {
  index: number;
  potion_id?: string;
  name: string;
  description?: string;
}

export type Sts2EventFollowUpKind = 'card_upgrade' | 'card_enchant' | 'card_removal' | 'card_transform';

export interface Sts2EventFollowUp {
  kind: Sts2EventFollowUpKind;
  target_card_instance_id: string;
  reason: string;
}

export interface Sts2RouteDecisionContext {
  remainingNodeTypes: string[];
  preference?: 'safe' | 'balanced' | 'aggressive';
  review?: { id: string; goal: string; source: 'chat'; scope: 'current_act' };
  reassessment?: { reason: string; hp_ratio_at_plan: number; inventory_changed: boolean | null; new_combat_observations?: boolean };
}

function usageContextForCurrentState(
  context: Sts2UsageQueryContext | null | undefined,
  state: Sts2GameState,
): Sts2UsageQueryContext | undefined {
  if (!context) return undefined;
  const act = Number.isSafeInteger(state.run?.act_num ?? state.run?.act)
    ? (state.run?.act_num ?? state.run?.act)!
    : context.act;
  const query: Sts2UsageQueryContext = { ...context, act };
  delete query.floor;
  const floor = state.run?.floor_num ?? state.run?.floor;
  if (getSts2FloorPhase(act, floor ?? 0)) query.floor = floor;
  return query;
}

// 一次选择包含资料核实、用途提案与独立审查，必要时整套修订一次；取消信号仍即时生效。
const COGNITIVE_CHOICE_TIMEOUT_MS = 300_000;
const EVENT_FOLLOW_UP_KINDS = new Set<Sts2EventFollowUpKind>([
  'card_upgrade', 'card_enchant', 'card_removal', 'card_transform',
]);

export class Sts2CognitiveChoiceError extends Error {
  readonly reason: string;
  readonly detail?: string;
  constructor(reason: string, detail?: string) {
    super(`游戏理解决策失败（${reason}）${detail ? '：' + detail : ''}；自主游玩已暂停。`);
    this.name = 'Sts2CognitiveChoiceError';
    this.reason = reason;
    this.detail = detail;
  }
}

function parseEventFollowUp(value: unknown, state: Sts2GameState): Sts2EventFollowUp | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const followUp = value as Record<string, unknown>;
  if (typeof followUp.kind !== 'string' || !EVENT_FOLLOW_UP_KINDS.has(followUp.kind as Sts2EventFollowUpKind)
    || typeof followUp.target_card_instance_id !== 'string' || !followUp.target_card_instance_id.trim()
    || followUp.target_card_instance_id.length > 200
    || typeof followUp.reason !== 'string' || !followUp.reason.trim() || followUp.reason.trim().length > 160
    || !state.player?.deck?.some(card => card.card_instance_id === followUp.target_card_instance_id)) return undefined;
  return {
    kind: followUp.kind as Sts2EventFollowUpKind,
    target_card_instance_id: followUp.target_card_instance_id,
    reason: followUp.reason.trim(),
  };
}

const MAP_NODE_OMIT_DECISIONS = new Set([
  'potion_replace', 'treasure', 'relic', 'bundle', 'card_upgrade',
]);
const LIGHTWEIGHT_GUIDANCE_OMIT_DECISIONS = new Set([
  'potion_replace', 'treasure', 'treasure_relic', 'relic', 'relic_select', 'bundle',
]);
const USAGE_OMIT_DECISIONS = new Set([
  'potion_replace', 'treasure', 'map_route', 'map_route_plan', 'route',
]);

/** 统计事件选项 `predicted_structured` 中的预测卡牌总数及是否包含多卡包/变化组。 */
export function countSts2EventPredictedCards(state?: Sts2GameState): {
  totalCards: number;
  hasMultiCardGroup: boolean;
} {
  let totalCards = 0;
  let hasMultiCardGroup = false;
  for (const opt of state?.event?.options ?? []) {
    const raw = (opt as { predicted_structured?: unknown }).predicted_structured;
    if (!Array.isArray(raw)) continue;
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const type = String(rec.PredictionType ?? rec.type ?? '');
      if (type === 'CardBundle' || type === 'TransformResultSet') {
        hasMultiCardGroup = true;
        const cards = Array.isArray(rec.Cards) ? rec.Cards : Array.isArray(rec.cards) ? rec.cards : [];
        totalCards += cards.length;
      } else if (type === 'CardResult' && (rec.Card || rec.card)) {
        totalCards += 1;
      }
    }
  }
  return { totalCards, hasMultiCardGroup };
}

/** 判定事件是否包含多卡包/多变牌或大量卡牌预测，用于自动抬升推理档位。 */
export function hasSts2ComplexEventCardPrediction(state?: Sts2GameState): boolean {
  const { totalCards, hasMultiCardGroup } = countSts2EventPredictedCards(state);
  return hasMultiCardGroup || totalCards >= 6;
}

/** 判定事件是否包含任意卡牌预测（CardBundle / TransformResultSet / CardResult）。 */
export function hasSts2EventCardPrediction(state?: Sts2GameState): boolean {
  return countSts2EventPredictedCards(state).totalCards > 0;
}

/** 统一计算局外各决策场景的推理强度档位：除 crystal_sphere 多方案保留 medium 外，全部统一使用 low。 */
export function resolveSts2ChoiceReasoningEffort(
  decision: string,
  candidateCount: number,
  _state?: Sts2GameState,
  _routeContext?: Sts2RouteDecisionContext,
): 'low' | 'medium' | 'high' {
  if (decision === 'crystal_sphere' && candidateCount > 1) return 'medium';
  return 'low';
}

function defaultReasoningEffortForDecision(
  decision: string,
  candidateCount: number,
  state?: Sts2GameState,
  routeContext?: Sts2RouteDecisionContext,
): 'low' | 'medium' | 'high' {
  return resolveSts2ChoiceReasoningEffort(decision, candidateCount, state, routeContext);
}

/** 提交当前资源、页面机制与公开地图；排除第三方对未来房间、商店和掉落的预报。
 * 当前选项绑定的奖励/变牌预测与未知机制扩展保留，省略路径可追溯。
 * 例外：皮草大衣的标记落点由开局种子决定，属于尚未发生的未来信息，单独省略。 */
export function compactSts2StateForCognitive(
  state: Sts2GameState,
  decision: string,
  options?: { hasRemainingRoute?: boolean },
): Sts2GameState {
  const omitted: string[] = [];
  const diagnosticFields = new Set(['debug_payload', 'debug_trace', 'huge', 'blob']);
  const uiNoiseFields = new Set([
    'render_data', 'ui_bounds', 'screen_bounds', 'texture',
    'icon_path', 'portrait_path', 'animation', 'hover_state',
  ]);
  const heuristics = new Set(['shop_evaluation', 'shop_spending', 'upgrade_evaluation', 'transform_evaluation', 'chat_upgrade_intent']);
  const futureForecasts = new Set(['next_shop', 'mystery_rooms', 'upcoming_fights', 'elite_encounters',
    'elite_encounters_visited', 'next_boss', 'next_potion_drop']);
  const deckUpgradeFields = new Set(['upgrade_name', 'upgrade_description', 'upgrade_cost', 'upgrade_keywords']);
  const keepDeckUpgrades = decision === 'card_upgrade' || decision === 'rest_site' || state.card_select?.screen_type === 'upgrade';
  const omitMapNodes = Boolean(options?.hasRemainingRoute) && MAP_NODE_OMIT_DECISIONS.has(decision);
  /** 皮草大衣的落点预测：拾起即定的未来信息，不投给模型（黄金罗盘等其他预言仍保留）。 */
  const isFurCoatMapFacts = (value: unknown): boolean => Boolean(value && typeof value === 'object'
    && String((value as Record<string, unknown>).RelicId ?? '').toUpperCase() === 'FUR_COAT');
  const copy = (value: unknown, path: string): unknown => {
    if (Array.isArray(value)) return value.map((item, index) => copy(item, path + '[' + index + ']'));
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).flatMap(([key, item]) => {
      const next = path ? path + '.' + key : key;
      if (key === 'ancient_map_facts' && isFurCoatMapFacts(item)) {
        omitted.push(next + ':皮草大衣标记落点'); return [];
      }
      if (diagnosticFields.has(key) || heuristics.has(key) || uiNoiseFields.has(key)
        || (path === '' && key === 'combat')
        || (path !== '' && key === 'state_revision')
        || (!keepDeckUpgrades && /^player\.deck\[\d+\]$/u.test(path) && deckUpgradeFields.has(key))
        || (omitMapNodes && path === 'map' && key === 'nodes')
        || (path === '' || path === 'map') && futureForecasts.has(key)) { omitted.push(next); return []; }
      return [[key, copy(item, next)]];
    }));
  };
  const result = copy(state, '') as Sts2GameState;
  const sphere = result.crystal_sphere;
  if (sphere?.sequence_prediction?.status === 'ready') {
    delete sphere.cells;
    delete sphere.clickable_cells;
    delete sphere.revealed_items;
    delete sphere.sequence_prediction.state_key;
    sphere.sequence_prediction.plans = sphere.sequence_prediction.plans?.map(plan => ({ ...plan,
      steps: plan.steps.map(({ tool, x, y }) => ({ tool, x, y })) as typeof plan.steps }));
    omitted.push('crystal_sphere:逐格单步预览、执行指纹');
  }
  if (omitted.length) (result as unknown as Record<string, unknown>).cognitive_omissions = {
    paths: omitted, reason: '省略诊断、启发式估值与未来房间/商店/掉落预报；保留公开地图、当前牌面及当前选项绑定的结果预测（皮草大衣的标记落点属未来信息，一并省略）。' };

  const char = String(result.player?.character ?? result.run?.character ?? '').toUpperCase();
  const isFoolChar = char === 'FOOL' || char === '愚者';

  if (result.player) {
    const deck = Array.isArray(result.player.deck) ? result.player.deck : [];
    const profile = createDeckProfile(deck);
    let cost0 = 0;
    let cost1 = 0;
    let cost2Plus = 0;
    let costSum = 0;
    let costCount = 0;
    let curseOrStatusCount = 0;
    let basicCardsCount = 0;
    let cheapFunctionalCount = 0;
    let highCostAndXCount = 0;
    let upgradedAttackCount = 0;
    const highCostCounts = new Map<string, number>();
    const powerCounts = new Map<string, number>();
    const lowCostEnergyCounts = new Map<string, number>();
    const enchantedCardCounts = new Map<string, number>();

    const formatCardWithCost = (card: { name?: string; id?: string; cost?: unknown }): string => {
      const name = String(card.name || card.id || '未知牌').trim();
      const costStr = card.cost === -1 || String(card.cost).toUpperCase() === 'X'
        ? 'X'
        : typeof card.cost === 'number' || (typeof card.cost === 'string' && /^\d+$/u.test(card.cost.trim()))
          ? String(card.cost).trim()
          : '?';
      return `${name}(${costStr})`;
    };
    const pushCount = (map: Map<string, number>, key: string) => map.set(key, (map.get(key) ?? 0) + 1);
    const formatCounts = (map: Map<string, number>): string[] =>
      [...map.entries()].map(([label, count]) => (count > 1 ? `${label}×${count}` : label));

    const hasGhostSeed = Array.isArray(result.player.relics)
      && result.player.relics.some(r => /ghost_?seed|幽灵种子/iu.test(`${r?.id ?? ''} ${r?.name ?? ''}`));
    let starterBasicCount = 0;
    let draftedAttackCount = 0;
    let zeroCostTokenSources = 0;
    let costedTokenSources = 0;

    for (const card of deck) {
      const isCurseOrStatus = /curse|status/iu.test(`${card.rarity ?? ''} ${card.type ?? ''}`);
      if (isCurseOrStatus) {
        curseOrStatusCount += 1;
        continue;
      }
      const isX = card.cost === -1 || String(card.cost ?? '').toUpperCase() === 'X';
      const rawCost = typeof card.cost === 'number' ? card.cost
        : typeof card.cost === 'string' && /^\d+$/u.test((card.cost as string).trim()) ? Number((card.cost as string).trim()) : null;
      if (rawCost !== null && rawCost >= 0) {
        costSum += rawCost;
        costCount += 1;
        if (rawCost === 0) cost0 += 1;
        else if (rawCost === 1) cost1 += 1;
        else cost2Plus += 1;
      }
      const baseName = String(card.name || '').replace(/\++$/u, '').trim();
      const cardIdUpper = String(card.id || '').toUpperCase();
      const isStrikeOrDefend = /^(?:打击|防御|strike|defend)$/iu.test(baseName)
        || /^(?:STRIKE|DEFEND)_/iu.test(cardIdUpper);
      const isBasic = /basic/iu.test(String(card.rarity ?? '')) || isStrikeOrDefend;
      const isUpgraded = card.is_upgraded === true || (card.upgrades ?? 0) > 0 || String(card.name ?? '').endsWith('+');
      const isEnchanted = Array.isArray(card.enchantments) && card.enchantments.length > 0;
      if (isStrikeOrDefend && !isUpgraded && !isEnchanted && !(hasGhostSeed && isStrikeOrDefend)) {
        starterBasicCount += 1;
      }
      const isHighCost = isX || (rawCost !== null && rawCost >= 2);
      if (isHighCost) {
        highCostAndXCount += 1;
        pushCount(highCostCounts, formatCardWithCost(card));
      } else if (isBasic) {
        basicCardsCount += 1;
      } else {
        cheapFunctionalCount += 1;
      }
      if (/^power$/iu.test(String(card.type ?? ''))) {
        pushCount(powerCounts, formatCardWithCost(card));
      }
      const desc = String(card.description ?? '');
      if (!isX && rawCost !== null && rawCost >= 0 && rawCost <= 1 && /(?:获得|回复|gain)\s*(?:额外\s*)?(?:(?:\d+|X)\s*点?)?(?:能量|\[(?:[a-z0-9_]+_)?energy_icon\.png\]|\[energy\])/iu.test(desc)) {
        pushCount(lowCostEnergyCounts, formatCardWithCost(card));
      }
      // 仅基于卡牌描述稳定识别衍生源，排除向自己牌堆塞入状态/诅咒的负面副作用
      const hasTokenGenText = /(?:(?:生成|加入|放入|置入|添加|创造|发现|锻造)[^。.\n]{0,24}(?:手牌|抽牌堆|弃牌堆|牌堆|小刀|随机牌|选择一张)|(?:add|create|generate|discover|forge)[^.\n]{0,30}(?:into your hand|draw pile|discard pile|shiv|random card))/iu.test(desc);
      const isNegativeJunk = /(?:眩晕|伤口|灼伤|黏液|虚空|诅咒|状态牌|dazed|wound|burn|slimed|void|curse|status)/iu.test(desc);
      if (hasTokenGenText && !isNegativeJunk) {
        const isZeroCostToken = /(?:0\s*费|0\s*点?(?:能量|\[(?:[a-z0-9_]+_)?energy_icon\.png\])|costs?\s*0\b|小刀|shiv)/iu.test(desc)
          && !/(?:[1-9]\d*\s*费|costs?\s*[1-9]\d*\b)/iu.test(desc);
        if (isZeroCostToken) zeroCostTokenSources += 1;
        else costedTokenSources += 1;
      }
      if (/^attack$/iu.test(String(card.type ?? ''))
        && (card.is_upgraded === true || (card.upgrades ?? 0) > 0 || String(card.name ?? '').endsWith('+'))) {
        upgradedAttackCount += 1;
      }
      const rawRarity = String(card.rarity ?? '').trim().toLowerCase();
      const isStarterAttack = rawRarity === 'basic'
        || rawRarity === 'starter'
        || /^(?:STRIKE|FOOLISH_SHOT|BASH|NEUTRALIZE)(?:_|$)/iu.test(cardIdUpper)
        || /^(?:打击|愚蠢射击|痛击|中和)$/u.test(baseName);
      if (/^attack$/iu.test(String(card.type ?? '')) && !isStarterAttack) {
        draftedAttackCount += 1;
      }
      if (Array.isArray(card.enchantments) && card.enchantments.length > 0) {
        const enchNames = card.enchantments
          .map(e => String(e?.localized_name || e?.id || '').trim())
          .filter(Boolean);
        if (enchNames.length > 0) {
          const cardLabel = String(card.name || card.id || '未知牌').trim();
          pushCount(enchantedCardCounts, `${cardLabel}(${enchNames.join('+')})`);
        }
      }
    }
    // 统计每回合稳定提供能量加成的常规遗物，并推算基础每回合能量上限
    const energyRelicCount = countSts2PermanentEnergyRelics(result.player.relics);
    const baseEnergyPerTurn = typeof result.player.max_energy === 'number' && result.player.max_energy > 0
      ? result.player.max_energy
      : 3 + energyRelicCount;

    const showArrowFields = isFoolChar
      || (profile.arrowShooterCount ?? 0) > 0
      || (profile.arrowSupportCount ?? 0) > 0
      || profile.hasQuiver === true;
    const melodyCounts = {
      wah: profile.melodyWahCount ?? 0,
      cho: profile.melodyChoCount ?? 0,
      ki: profile.melodyKiCount ?? 0,
    };
    const showMelodyCounts = isFoolChar || (melodyCounts.wah + melodyCounts.cho + melodyCounts.ki) > 0;
    const starterRatioPct = profile.totalCards > 0
      ? Math.round((starterBasicCount / profile.totalCards) * 100)
      : 0;

    result.player.deck_composition = {
      total_cards: profile.totalCards,
      attack_count: profile.attackCount,
      defense_count: profile.blockCount,
      draw_count: profile.drawCount,
      energy_producers: profile.energyProducerCount,
      low_cost_energy_producers: profile.lowCostEnergyProducerCount ?? 0,
      x_cost_count: profile.xCostCardCount ?? 0,
      energy_relic_count: energyRelicCount,
      base_energy_per_turn: baseEnergyPerTurn,
      ...(zeroCostTokenSources > 0 ? { zero_cost_token_sources: zeroCostTokenSources } : {}),
      ...(costedTokenSources > 0 ? { costed_token_sources: costedTokenSources } : {}),
      permanent_energy_powers: profile.permanentEnergyPowerCount ?? 0,
      quality_attack_count: profile.qualityAttackCount,
      drafted_attack_count: draftedAttackCount,
      quality_defense_count: profile.qualityBlockCount,
      aoe_count: profile.aoeCount,
      scaling_count: profile.scalingCount,
      offense_scaling_count: profile.offenseScalingCount,
      defense_scaling_count: profile.defenseScalingCount,
      starter_ratio_pct: starterRatioPct,
      curse_status_count: curseOrStatusCount,
      exhaust_thinning_count: profile.exhaustCardCount,
      power_count: profile.powerCount,
      high_cost_count: profile.highCostCardCount,
      unremoved_basic_cards: profile.basicCardCount,
      ...(showArrowFields ? {
        arrow_shooters: profile.arrowShooterCount ?? 0,
        arrow_supports: profile.arrowSupportCount ?? 0,
        has_quiver: profile.hasQuiver ?? false,
      } : {}),
      ...(showMelodyCounts ? { melody_counts: melodyCounts } : {}),
      ...(((profile.starProducerCount ?? 0) > 0 || (profile.starConsumerCount ?? 0) > 0) ? {
        star_producers: profile.starProducerCount ?? 0,
        star_consumers: profile.starConsumerCount ?? 0,
      } : {}),
      ...(((profile.orbProducerCount ?? 0) > 0 || (profile.focusSourceCount ?? 0) > 0) ? {
        orb_producers: profile.orbProducerCount ?? 0,
        focus_sources: profile.focusSourceCount ?? 0,
      } : {}),
      ...((profile.soulProducerCount ?? 0) > 0 ? { soul_producers: profile.soulProducerCount } : {}),
      ...((profile.doomProducerCount ?? 0) > 0 ? { doom_producers: profile.doomProducerCount } : {}),
      ...((profile.discardPayoffCount ?? 0) > 0 ? { discard_payoffs: profile.discardPayoffCount } : {}),
      ...(costCount > 0 ? {
        cost_curve: {
          cost0,
          cost1,
          cost2_plus: cost2Plus,
          avg_cost: Math.round((costSum / costCount) * 100) / 100,
        },
      } : {}),
    };

    const functionalCount = cheapFunctionalCount + highCostAndXCount;
    const enchantedCards = formatCounts(enchantedCardCounts);
    result.player.deck_structure = {
      total_cards: deck.length,
      curse_or_status_count: curseOrStatusCount,
      basic_cards_count: basicCardsCount,
      cheap_functional_count: cheapFunctionalCount,
      high_cost_and_x_count: highCostAndXCount,
      high_cost_functional_share_pct: functionalCount > 0
        ? Math.round((highCostAndXCount / functionalCount) * 100)
        : 0,
      high_cost_cards: formatCounts(highCostCounts),
      power_cards: formatCounts(powerCounts),
      low_cost_energy_cards: formatCounts(lowCostEnergyCounts),
      ...(enchantedCards.length ? { enchanted_cards: enchantedCards } : {}),
      ...(upgradedAttackCount > 0 ? { upgraded_attack_count: upgradedAttackCount } : {}),
    };
  }

  if (result.player && isFoolChar) {
    result.player.fool_mechanic_note =
      '【愚者核心机制与构筑法则（箭袋物理循环）】：\n' +
      '愚者的射击牌受物理箭矢数量限制，遵循以下构筑法则：\n' +
      '1. 初始爆发定位与理性补强：愚者自带的《愚蠢射击》提供了较强的早期单体爆发，因此前期无需饥不择食去抓平庸的低效过渡攻击牌；面对本幕精英与 Boss 所需的优质防御、过牌流转、群伤（AOE）或高单卡质量的上位射击/爆发/成长牌，仍应积极抓取补齐短板；但射击牌较少（1~3张）时靠常规攻击即可自然循环，不必高估纯功能性拔箭牌；\n' +
      '2. 物理供需与 0 费射击约束：愚者初始箭袋仅有 1 支箭。所有标有「发射箭矢」的射击牌（含初始《愚蠢射击》）命中敌人后，箭矢扎入敌身即施加「扎穿」状态（敌人受击累计 3 次自动松脱回箭）；未拔出或脱落前手中空箭袋，任何射击牌（包括 0 费射击）都无法继续打出；\n' +
      '3. 常规射击的数量与质量权衡：单箭袋下既要避免「有箭无牌」（全副牌仅靠初始《愚蠢射击》容易前两回合摸不到射击牌导致箭矢空转、输出乏力），也要避免「有牌无箭」（缺乏拔箭或额外箭袋时无节制堆叠过多平庸射击牌导致卡手）。因此完全允许且鼓励抓取高单卡质量的优质射击牌（作为《愚蠢射击》的上位替代，或补足 AOE、易伤、保留高伤等功能互补），无需等到松脱闭环完全成型才敢拿第 2 张射击牌；仅在常规射击牌密度已经偏高、且缺乏拔箭或额外箭袋支持时，才应克制继续堆叠同质射击牌；\n' +
      '4. 区分「循环射击」与「终结/爆发牌」的代价评估：\n' +
      '   箭矢物理负荷与松脱闭环约束主要针对需要反复打出的常规射击牌；而对于单次爆发极高、但带有可控负面代价（如摧毁箭矢、大幅损耗资源或限制后续行动）的终结型大牌，其定位是在斩杀或收尾回合一锤定音——既然出手时机由玩家自主控制，在斩杀回合打出时，摧毁箭矢等后续副作用并无实际代价。\n' +
      '   评估这类终结牌时，应权衡「未到斩杀线前偶发卡手的代价」与「提前结束战斗、大幅降低战损的收益」：既不要因为副作用看似严重就直接一票否决，也不要在已有足够斩杀手段时重复多抓导致前期卡手。';
  }

  if (isSts2DreadMode(result)) {
    result.run ??= {};
    const dominionDesc = result.run.dominion
      ? `\n当前幕统治领域（仅非首领战生效，首领战不触发该领域、另有首领强化）（${result.run.dominion.id}）：${result.run.dominion.description}`
      : '';
    result.run.dread_mode_guidance =
      '【恐惧模式（Dread Mode）高难特性】：\n' +
      '当前处于恐惧模式，非首领战受当前幕统治领域负面效果压制（首领战本身不触发该领域，改为首领自身强化），且跨幕强制塞入无法移除的《进阶之灾》（增加卡组厚度并带来死抽风险）。\n' +
      '营地休息与锻造、商店消费与删牌、选牌强化均结合当前血线、战损与后续路线（如 rest_values、boss_briefs、deck_combat_health）综合权衡，不预设默认休息或死板优先级。' +
      dominionDesc;
  }

  return result;
}

/**
 * 关键词只留名字：词条说明是百科内容，机制纠偏由 `sts2_mechanic_notes.json` 按需注入。
 *
 * 游戏下发的 `keywords` 是悬停提示链，不只是这张牌自己的关键词：它还包含这张牌引用的卡牌
 * （`entity_type: 'Card'` / `card_id`），以及被引用卡牌自己的关键词。例如铸剑者的 keywords 是
 * 「铸造、君王之剑、保留」，其中「保留」属于君王之剑，铸剑者本身没有关键词。整串照收会直接
 * 造成误判（曾据此断言「铸剑者自带保留」），所以先摘出引用卡，再用它们的描述把传递进来的
 * 关键词滤掉；引用卡本身另有 `referenced_cards` 承载，不会丢信息。
 */
function projectKeywordNames(raw: unknown, description: string): string[] {
  const referencedText: string[] = [];
  const own: string[] = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    if (item && typeof item === 'object') {
      const record = item as {
        name?: unknown; description?: unknown; card_id?: unknown; cardId?: unknown; entity_type?: unknown;
      };
      const cardId = typeof record.card_id === 'string'
        ? record.card_id
        : typeof record.cardId === 'string' ? record.cardId : '';
      const name = String(record.name ?? '').trim();
      if (cardId || String(record.entity_type ?? '').toLowerCase() === 'card') {
        const text = typeof record.description === 'string' && record.description.trim()
          ? record.description
          : name;
        if (text) referencedText.push(text);
        continue;
      }
      if (name) own.push(name);
      continue;
    }
    const name = typeof item === 'string' ? item.trim() : '';
    if (name) own.push(name);
  }

  const names: string[] = [];
  for (const name of own) {
    if (names.includes(name)) continue;
    // 描述里已经写明的词条不再重复列出。
    if (description.includes(name)) continue;
    // 出现在被引用卡牌描述里的词条属于那张牌，不是这张牌的。
    if (referencedText.some(text => text.includes(name))) continue;
    names.push(name);
    if (names.length >= 3) break;
  }
  return names;
}

function projectEnchantmentNames(raw: unknown): string[] {
  return (Array.isArray(raw) ? raw : [])
    .map(item => typeof item === 'string'
      ? item
      : String((item as { localized_name?: unknown; id?: unknown })?.localized_name
        ?? (item as { id?: unknown })?.id ?? ''))
    .map(name => name.trim())
    .filter(Boolean);
}

/**
 * 单张牌的提示词投影：只留决策字段。
 * 运行时元数据（实例 ID、会话 ID、身份状态、牌池、下标）与默认值标记一律不发给模型；
 * 实例 ID 只在按实例回填的事件 follow_up 场景保留，避免同名牌无法定位。
 */
export function projectSts2CardForPrompt(
  card: Record<string, unknown>,
  options: { keepInstanceId?: boolean; keepUpgrade?: boolean } = {},
): Record<string, unknown> {
  const description = cleanSts2CardDescription(card.description);
  const out: Record<string, unknown> = { id: card.id, name: card.name };
  if (card.cost !== undefined) out.cost = card.cost;
  if (card.type) out.type = card.type;
  if (card.rarity) out.rarity = card.rarity;
  if (description) out.description = description;
  const star = card.star_cost;
  if ((typeof star === 'number' && star !== 0) || (typeof star === 'string' && star.trim() && star !== '0')) {
    out.star_cost = star;
  }
  if (card.is_upgraded === true) out.is_upgraded = true;
  if (typeof card.upgrades === 'number' && card.upgrades > 0) out.upgrades = card.upgrades;
  // 默认 true 的可用性标记只在为 false 时才有信息量；但已强化且仍可继续锻造的牌须显式保留 is_upgradable=true。
  for (const key of ['is_removable', 'is_transformable', 'is_upgradable'] as const) {
    if (card[key] === false) out[key] = false;
  }
  if (card.is_upgradable === true && (card.is_upgraded === true || (typeof card.upgrades === 'number' && card.upgrades > 0))) {
    out.is_upgradable = true;
  }
  if (isSts2EternalCard(card as never)) {
    out.is_removable = false;
    out.is_transformable = false;
  }
  const enchantments = projectEnchantmentNames(card.enchantments);
  if (enchantments.length) out.enchantments = enchantments;
  const keywords = projectKeywordNames(card.keywords, description);
  if (keywords.length) out.keywords = keywords;
  if (options.keepUpgrade && isSts2CardUpgradable(card as never)) {
    const upgradeDescription = cleanSts2CardDescription(card.upgrade_description);
    if (upgradeDescription) out.upgrade_description = upgradeDescription;
    if (card.upgrade_cost !== undefined && card.upgrade_cost !== card.cost) out.upgrade_cost = card.upgrade_cost;
    const upgradeKeywords = projectKeywordNames(card.upgrade_keywords, upgradeDescription);
    if (upgradeKeywords.length) out.upgrade_keywords = upgradeKeywords;
  }
  if (options.keepInstanceId && card.card_instance_id) out.card_instance_id = card.card_instance_id;
  return out;
}

/** 预测结构化字段通用投影：保留牌面/遗物/药水核心信息，砍掉内部提示元数据与重复关键词长段。 */
export function projectSts2PredictedStructuredForPrompt(raw: unknown): unknown {
  if (!Array.isArray(raw)) return raw;
  const projectPredCard = (card: unknown) => card && typeof card === 'object'
    ? projectSts2CardForPrompt(card as Record<string, unknown>, { keepInstanceId: false, keepUpgrade: false })
    : card;

  const out: unknown[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const type = String(rec.PredictionType ?? rec.type ?? '').trim();
    if (type === 'CardBundle' || type === 'TransformResultSet') {
      const rawCards = Array.isArray(rec.Cards) ? rec.Cards : Array.isArray(rec.cards) ? rec.cards : [];
      out.push({
        type,
        cards: rawCards.map(projectPredCard),
      });
      continue;
    }
    if (type === 'CardResult') {
      const card = rec.Card ?? rec.card;
      out.push({
        type,
        ...(card ? { card: projectPredCard(card) } : {}),
      });
      continue;
    }
    if (type === 'RelicResult') {
      const id = rec.RelicId ?? rec.id;
      const name = rec.RelicName ?? rec.name;
      const desc = rec.RelicDescription ?? rec.Description ?? rec.description;
      out.push({
        type,
        ...(typeof id === 'string' && id ? { id } : {}),
        ...(typeof name === 'string' && name ? { name } : {}),
        ...(typeof desc === 'string' && desc ? { description: cleanSts2CardDescription(desc) } : {}),
      });
      continue;
    }
    if (type === 'PotionResult') {
      const id = rec.PotionId ?? rec.id;
      const name = rec.PotionName ?? rec.name;
      const desc = rec.PotionDescription ?? rec.Description ?? rec.description;
      out.push({
        type,
        ...(typeof id === 'string' && id ? { id } : {}),
        ...(typeof name === 'string' && name ? { name } : {}),
        ...(typeof desc === 'string' && desc ? { description: cleanSts2CardDescription(desc) } : {}),
      });
      continue;
    }
    const text = rec.Text ?? rec.Description ?? rec.Summary ?? rec.description ?? rec.text;
    out.push({
      ...(type ? { type } : {}),
      ...(typeof text === 'string' && text.trim() ? { text: cleanSts2CardDescription(text.trim()) } : {}),
    });
  }
  return out;
}

/** 商店条目投影：价格、折扣与可买性保留，卡面字段按同一套规则去噪。 */
export function projectSts2ShopItemForPrompt(item: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { index: item.index, category: item.category, price: item.price };
  if (item.is_stocked === false) out.is_stocked = false;
  if (item.can_afford === false) out.can_afford = false;
  if (item.on_sale === true) out.on_sale = true;
  const hasStructured = Array.isArray(item.predicted_structured) && item.predicted_structured.length > 0;
  const descriptionKeys = new Set(['description', 'card_description', 'potion_description', 'relic_description']);
  for (const key of ['name', 'description', 'cost', 'type', 'rarity', 'star_cost', 'is_cursed',
    'predicted', 'predicted_structured', 'prediction_source',
    'card_id', 'card_name', 'card_type', 'card_cost', 'card_rarity', 'card_description',
    'potion_id', 'potion_name', 'potion_description', 'relic_id', 'relic_name', 'relic_description'] as const) {
    if (key === 'predicted' && hasStructured) continue;
    if (item[key] !== undefined && item[key] !== null) {
      if (key === 'predicted_structured') out[key] = projectSts2PredictedStructuredForPrompt(item[key]);
      else if (descriptionKeys.has(key)) out[key] = cleanSts2CardDescription(item[key]);
      else out[key] = item[key];
    }
  }
  const star = item.card_star_cost;
  if ((typeof star === 'number' && star !== 0) || (typeof star === 'string' && star.trim() && star !== '0')) {
    out.card_star_cost = star;
  }
  if (item.card_is_upgraded === true) out.card_is_upgraded = true;
  if (typeof item.card_upgrades === 'number' && item.card_upgrades > 0) out.card_upgrades = item.card_upgrades;
  const enchantments = projectEnchantmentNames(item.card_enchantments);
  if (enchantments.length) out.card_enchantments = enchantments;
  const cleanedDescription = cleanSts2CardDescription(item.card_description ?? item.description);
  const keywords = projectKeywordNames(item.keywords, cleanedDescription);
  if (keywords.length) out.keywords = keywords;
  return out;
}

const SHOP_SEQUENCE_ITEM_FIELDS = [
  'index', 'category', 'price', 'card_id', 'card_name', 'card_type', 'card_cost', 'card_rarity',
  'relic_id', 'relic_name', 'potion_id', 'potion_name',
] as const;

/**
 * 商店补货预测投影：剥离内部随机状态与与 shop.items / card_dictionary 重复的牌面描述，
 * 只保留补货路径、花费与商品最小标识。原始 state 不受影响。
 */
export function projectSts2ShopSequencePredictionForPrompt(
  prediction: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of ['status', 'source', 'coverage', 'reason', 'failed_branches', 'max_steps', 'max_plans', 'budget_ms']) {
    const value = prediction[key];
    if (value !== undefined && value !== null) out[key] = value;
  }
  const items = prediction.items;
  if (items && typeof items === 'object' && !Array.isArray(items)) {
    const projectedItems: Record<string, Record<string, unknown>> = {};
    for (const [ref, rawItem] of Object.entries(items as Record<string, unknown>)) {
      if (!rawItem || typeof rawItem !== 'object') continue;
      const item = rawItem as Record<string, unknown>;
      const projected: Record<string, unknown> = {};
      for (const key of SHOP_SEQUENCE_ITEM_FIELDS) {
        const value = item[key];
        if (value !== undefined && value !== null) projected[key] = value;
      }
      if (item.is_stocked === false) projected.is_stocked = false;
      if (item.on_sale === true) projected.on_sale = true;
      if (item.card_is_upgraded === true) projected.card_is_upgraded = true;
      if (typeof item.card_upgrades === 'number' && item.card_upgrades > 0) projected.card_upgrades = item.card_upgrades;
      const enchantments = projectEnchantmentNames(item.card_enchantments);
      if (enchantments.length) projected.card_enchantments = enchantments;
      projectedItems[ref] = projected;
    }
    out.items = projectedItems;
  }
  const plans = prediction.plans;
  if (Array.isArray(plans)) {
    out.plans = plans.map(plan => {
      if (!plan || typeof plan !== 'object') return plan;
      const rec = plan as Record<string, unknown>;
      const projectedPlan: Record<string, unknown> = {};
      if (rec.index !== undefined) projectedPlan.index = rec.index;
      if (rec.terminal !== undefined) projectedPlan.terminal = rec.terminal;
      if (rec.stop_reason !== undefined && rec.stop_reason !== null) projectedPlan.stop_reason = rec.stop_reason;
      if (Array.isArray(rec.steps)) {
        projectedPlan.steps = rec.steps.map(step => {
          if (!step || typeof step !== 'object') return step;
          const stepRec = step as Record<string, unknown>;
          const projectedStep: Record<string, unknown> = {};
          for (const key of ['slot', 'item_ref', 'price', 'gold_before', 'gold_after', 'stock_after_ref', 'stock_after_known']) {
            const value = stepRec[key];
            if (value !== undefined && value !== null) projectedStep[key] = value;
          }
          return projectedStep;
        });
      }
      return projectedPlan;
    });
  }
  return out;
}

/** 卡牌静态牌面字段：同一次决策上下文内收进 card_dictionary，牌实例只保留 card_ref 与实例字段。 */
const CARD_DICTIONARY_STATIC_KEYS = [
  'name', 'cost', 'type', 'rarity', 'description', 'star_cost', 'keywords',
  'upgrade_description', 'upgrade_cost', 'upgrade_keywords',
] as const;

const CARD_DICTIONARY_STATIC_KEY_SET = new Set<string>(CARD_DICTIONARY_STATIC_KEYS);

export type Sts2CardDictionary = Record<string, Record<string, unknown>>;

const cardDictionaryIndexes = new WeakMap<Sts2CardDictionary, Map<string, string>>();

function cardDictionaryIndex(dictionary: Sts2CardDictionary): Map<string, string> {
  let index = cardDictionaryIndexes.get(dictionary);
  if (!index) {
    index = new Map();
    for (const [ref, face] of Object.entries(dictionary)) index.set(JSON.stringify(face), ref);
    cardDictionaryIndexes.set(dictionary, index);
  }
  return index;
}

/** 把投影后的静态牌面写入字典并返回 card_ref；相同牌面复用同一引用。 */
export function internSts2CardFace(dictionary: Sts2CardDictionary, card: Record<string, unknown>): string {
  const face: Record<string, unknown> = {};
  for (const key of CARD_DICTIONARY_STATIC_KEYS) {
    const value = card[key];
    if (value === undefined || value === null) continue;
    if (key === 'keywords' && Array.isArray(value) && value.length === 0) continue;
    face[key] = value;
  }
  const index = cardDictionaryIndex(dictionary);
  const signature = JSON.stringify(face);
  const existing = index.get(signature);
  if (existing) return existing;
  // 按静态牌面签名生成确定性短哈希，确保跨轮次/跨场景下相同牌面保持同一 card_ref。
  const baseRef = `card_${createHash('sha1').update(signature).digest('hex').slice(0, 8)}`;
  let next = baseRef;
  let suffix = 1;
  while (next in dictionary) {
    next = `${baseRef}_${suffix}`;
    suffix += 1;
  }
  dictionary[next] = face;
  index.set(signature, next);
  return next;
}

/** 牌实例投影：card_ref + 实例特有字段（id、数量、强化/附魔、实例标记等）。 */
export function applySts2CardDictionary(
  dictionary: Sts2CardDictionary,
  card: Record<string, unknown>,
): Record<string, unknown> {
  if (typeof card.card_ref === 'string' && card.card_ref) return card;
  const ref = internSts2CardFace(dictionary, card);
  const out: Record<string, unknown> = { card_ref: ref };
  for (const [key, value] of Object.entries(card)) {
    if (CARD_DICTIONARY_STATIC_KEY_SET.has(key)) continue;
    if (value === undefined || value === null) continue;
    if (key === 'keywords' && Array.isArray(value) && value.length === 0) continue;
    if (key === 'enchantments' && Array.isArray(value) && value.length === 0) continue;
    out[key] = value;
  }
  return out;
}

/** 商店条目里的卡面字段并入字典，条目本身只留 card_ref、价格、折扣、可买性与预测。 */
export function applySts2CardDictionaryToShopItem(
  dictionary: Sts2CardDictionary,
  item: Record<string, unknown>,
): Record<string, unknown> {
  if (item.category !== 'card' && !item.card_id && !item.card_name) return item;
  const cardName = item.card_name ?? item.name;
  const cardCost = item.card_cost ?? item.cost;
  const cardType = item.card_type ?? item.type;
  const cardRarity = item.card_rarity ?? item.rarity;
  const cardDescription = item.card_description ?? item.description;
  const cardStarCost = item.card_star_cost ?? item.star_cost;
  const ref = internSts2CardFace(dictionary, {
    name: cardName,
    cost: cardCost,
    type: cardType,
    rarity: cardRarity,
    description: cleanSts2CardDescription(cardDescription),
    star_cost: cardStarCost,
    keywords: item.keywords,
  });
  const out: Record<string, unknown> = { card_ref: ref };
  const faceKeys = new Set([
    'card_name', 'card_cost', 'card_type', 'card_rarity', 'card_description', 'card_star_cost',
    'keywords', 'cost', 'type', 'rarity', 'star_cost',
  ]);
  for (const [key, value] of Object.entries(item)) {
    if (faceKeys.has(key)) continue;
    if (key === 'name' && value === cardName) continue;
    if (key === 'description' && value === cardDescription) continue;
    if (value === undefined || value === null) continue;
    out[key] = value;
  }
  return out;
}

function applyCardDictionaryToPredictedStructured(dictionary: Sts2CardDictionary, raw: unknown): unknown {
  if (!Array.isArray(raw)) return raw;
  return raw.map(entry => {
    if (!entry || typeof entry !== 'object') return entry;
    const rec = entry as Record<string, unknown>;
    const out: Record<string, unknown> = { ...rec };
    let changed = false;
    if (Array.isArray(rec.cards)) {
      out.cards = rec.cards.map(card => card && typeof card === 'object'
        ? applySts2CardDictionary(dictionary, card as Record<string, unknown>)
        : card);
      changed = true;
    }
    if (rec.card && typeof rec.card === 'object' && !Array.isArray(rec.card)) {
      out.card = applySts2CardDictionary(dictionary, rec.card as Record<string, unknown>);
      changed = true;
    }
    return changed ? out : entry;
  });
}

/** 多选页的动作列表：保留动作类型、目标与合法性，去掉实例 ID 与会话/修订号。 */
function projectSelectionAction(raw: Record<string, unknown>): Record<string, unknown> {
  return {
    ActionType: raw.ActionType,
    ...(raw.TargetIndex !== undefined ? { TargetIndex: raw.TargetIndex } : {}),
    ...(raw.TargetCardId ? { TargetCardId: raw.TargetCardId } : {}),
    ...(raw.TargetCardName ? { TargetCardName: raw.TargetCardName } : {}),
    ...(raw.Legal === false ? { Legal: false } : {}),
  };
}

/** 恐惧模式的常驻说明：只留规则骨架，路线重火堆覆盖但火堆内按实际血线与威胁权衡休/锻。 */
const DREAD_GUIDANCE_PROMPT = '【恐惧模式】跨幕强制塞入不可移除的《进阶之灾》，增加卡组厚度与死抽风险；非首领战受当前幕统治领域压制（首领战不触发该领域，另有首领强化）。高难下营地是关键生存与发育节点：路线优先保障火堆覆盖，但进营地后仍按当前血线、rest_values 溢出量与下场精英/首领威胁理性权衡回血或锻造；选牌兼顾控制死抽与硬战力达标。';

/** 愚者的常驻说明：只留箭矢循环骨架，单卡（如取箭神技）与词条纠偏交给 mechanic_notes 按需注入。 */
const FOOL_NOTE_PROMPT = '【愚者箭矢循环】所有标有「发射箭矢」的射击牌（含初始《愚蠢射击》）消耗手中 1 支箭，命中后箭扎入敌身即施加「扎穿」状态（受击累计 3 次自动松脱回箭），箭未回收前无法再射击（0费同样受限）。常规射击 1~3 张时靠普攻即可自然循环，不必高估纯功能拔箭牌；允许抓优质射击牌补 AOE/易伤/保留，仅在密度偏高且缺回收或箭袋时克制堆叠；斩杀回合终结牌摧毁箭矢无实际代价。';

/** 折叠完全相同的已投影卡牌（保留首次出现顺序），仅在重复出现时附带 `count`。 */
function foldProjectedDeckCards(cards: unknown[]): unknown[] {
  const folded: Array<{ card: unknown; count: number }> = [];
  const indexByKey = new Map<string, number>();
  for (const card of cards) {
    if (!card || typeof card !== 'object') {
      folded.push({ card, count: 1 });
      continue;
    }
    const key = JSON.stringify(card);
    const hit = indexByKey.get(key);
    if (hit !== undefined) {
      folded[hit].count += 1;
    } else {
      indexByKey.set(key, folded.length);
      folded.push({ card, count: 1 });
    }
  }
  return folded.map(({ card, count }) => (
    count > 1 && card && typeof card === 'object'
      ? { ...(card as Record<string, unknown>), count }
      : card
  ));
}

/**
 * 提示词专用投影：在 compactSts2StateForCognitive 之后再做一层去噪。
 * 只改发给模型的那份副本，原始状态、落库状态与 card_performance 的输入都不受影响。
 */
export function projectSts2PromptState(state: Sts2GameState, decision: string): Sts2GameState {
  const keepInstanceId = decision === 'event';
  const keepUpgrade = decision === 'card_upgrade' || decision === 'rest_site' || state.card_select?.screen_type === 'upgrade';
  const projectCard = (card: unknown) => card && typeof card === 'object'
    ? projectSts2CardForPrompt(card as Record<string, unknown>, { keepInstanceId, keepUpgrade })
    : card;
  const dictionary: Sts2CardDictionary = {};
  const toCardRef = (card: unknown) => card && typeof card === 'object' && !Array.isArray(card)
    ? applySts2CardDictionary(dictionary, card as Record<string, unknown>)
    : card;
  const toCardRefList = (list: unknown) => Array.isArray(list) ? list.map(toCardRef) : list;
  delete (state as Record<string, unknown>).card_dictionary;

  const lightweight = LIGHTWEIGHT_GUIDANCE_OMIT_DECISIONS.has(decision);
  const player = state.player;
  if (player) {
    for (const key of ['deck', 'hand', 'draw_pile', 'discard_pile', 'exhaust_pile'] as const) {
      const list = player[key];
      if (!Array.isArray(list)) continue;
      const projected = list.map(projectCard);
      (player as unknown as Record<string, unknown>)[key] = key === 'deck' && !keepInstanceId
        ? foldProjectedDeckCards(projected)
        : projected;
    }
    if (Array.isArray(player.relics)) {
      player.relics = player.relics.map(relic => {
        if (!relic || typeof relic !== 'object') return relic;
        if (isSts2RelicExhausted(relic)) {
          // 可在休息处添火复燃的遗物（如南瓜蜡烛）不是一次性消耗品：保留说明/关键词/充能层数，改写为可复燃状态。
          if (relic.is_melted !== true && isSts2RekindlableRelic(relic)) {
            return { ...relic, name: formatSts2RekindlableRelicName(relic) } as unknown as typeof relic;
          }
          const { description: _desc, keywords: _kw, counter: _cnt, ...rest } = relic as unknown as Record<string, unknown>;
          return { ...rest, name: formatSts2RelicDisplayName(relic) } as unknown as typeof relic;
        }
        if (isSts2PickupOnlyRelic(relic)) {
          const { description: _desc, keywords: _kw, counter: _cnt, ...rest } = relic as unknown as Record<string, unknown>;
          const base = String(relic.name ?? relic.id ?? '').trim();
          const name = base && !base.includes('已生效') ? `${base}（已生效）` : base;
          return { ...rest, name } as unknown as typeof relic;
        }
        return relic;
      });
    }
    if (player.fool_mechanic_note) {
      if (lightweight) delete player.fool_mechanic_note;
      else player.fool_mechanic_note = FOOL_NOTE_PROMPT;
    }
    // 提示词副本去重：deck_composition 已含总牌数、诅咒/状态数与未移除基础牌数，不再在 deck_structure 重复下发。
    if (player.deck_composition && player.deck_structure && typeof player.deck_structure === 'object') {
      const ds = { ...(player.deck_structure as Record<string, unknown>) };
      delete ds.total_cards;
      delete ds.curse_or_status_count;
      delete ds.basic_cards_count;
      player.deck_structure = ds as typeof player.deck_structure;
    }
  }

  const rewardCards = state.card_reward?.cards;
  if (Array.isArray(rewardCards)) state.card_reward!.cards = rewardCards.map(projectCard) as never;

  const selection = state.card_select;
  if (selection) {
    // card_upgrade 的候选列表与 player.deck 已覆盖完整升级预览与牌面，去掉重复 card_select 列表以削减 Prompt 体积。
    if (decision === 'card_upgrade') {
      delete selection.cards;
      delete selection.selected_cards;
      delete selection.selection_actions;
    } else {
      if (Array.isArray(selection.cards)) selection.cards = selection.cards.map(projectCard) as never;
      if (Array.isArray(selection.selected_cards)) selection.selected_cards = selection.selected_cards.map(projectCard) as never;
      if (Array.isArray(selection.selection_actions)) {
        selection.selection_actions = selection.selection_actions.map(action =>
          projectSelectionAction(action as unknown as Record<string, unknown>)) as never;
      }
    }
  }

  const shopItems = state.shop?.items;
  if (Array.isArray(shopItems)) {
    state.shop!.items = shopItems.map(item =>
      applySts2CardDictionaryToShopItem(dictionary, projectSts2ShopItemForPrompt(item as unknown as Record<string, unknown>))) as never;
  }
  const fakeShopItems = state.fake_merchant?.shop?.items;
  if (Array.isArray(fakeShopItems)) {
    state.fake_merchant!.shop!.items = fakeShopItems.map(item =>
      applySts2CardDictionaryToShopItem(dictionary, projectSts2ShopItemForPrompt(item as unknown as Record<string, unknown>))) as never;
  }
  for (const shopState of [state.shop, state.fake_merchant?.shop]) {
    const seq = shopState?.sequence_prediction;
    if (seq && typeof seq === 'object') {
      shopState!.sequence_prediction = projectSts2ShopSequencePredictionForPrompt(
        seq as unknown as Record<string, unknown>,
      ) as never;
    }
  }

  const rewardItems = state.rewards?.items;
  if (Array.isArray(rewardItems)) {
    for (const item of rewardItems) {
      if (item?.card) item.card = projectCard(item.card) as never;
      const itemAny = item as unknown as Record<string, unknown> | undefined;
      if (itemAny && Array.isArray(itemAny.predicted_structured) && itemAny.predicted_structured.length > 0) {
        itemAny.predicted_structured = applyCardDictionaryToPredictedStructured(dictionary,
          projectSts2PredictedStructuredForPrompt(itemAny.predicted_structured));
        delete itemAny.predicted;
      }
    }
  }

  const eventOptions = state.event?.options;
  if (Array.isArray(eventOptions)) {
    for (const opt of eventOptions) {
      const optAny = opt as unknown as Record<string, unknown> | undefined;
      if (optAny && Array.isArray(optAny.predicted_structured) && optAny.predicted_structured.length > 0) {
        optAny.predicted_structured = applyCardDictionaryToPredictedStructured(dictionary,
          projectSts2PredictedStructuredForPrompt(optAny.predicted_structured));
        delete optAny.predicted;
      }
    }
  }

  const treasureRelics = state.treasure?.relics;
  if (Array.isArray(treasureRelics)) {
    for (const relic of treasureRelics) {
      const relicAny = relic as unknown as Record<string, unknown> | undefined;
      if (relicAny && Array.isArray(relicAny.predicted_structured) && relicAny.predicted_structured.length > 0) {
        relicAny.predicted_structured = applyCardDictionaryToPredictedStructured(dictionary,
          projectSts2PredictedStructuredForPrompt(relicAny.predicted_structured));
        delete relicAny.predicted;
      }
    }
  }

  // 同一次决策上下文内所有牌实例统一改为 card_ref + 实例字段，静态牌面收进 card_dictionary。
  if (player) {
    for (const key of ['deck', 'hand', 'draw_pile', 'discard_pile', 'exhaust_pile'] as const) {
      const list = (player as unknown as Record<string, unknown>)[key];
      if (Array.isArray(list)) (player as unknown as Record<string, unknown>)[key] = toCardRefList(list);
    }
  }
  if (Array.isArray(state.card_reward?.cards)) {
    state.card_reward!.cards = toCardRefList(state.card_reward!.cards) as never;
  }
  if (selection) {
    if (Array.isArray(selection.cards)) selection.cards = toCardRefList(selection.cards) as never;
    if (Array.isArray(selection.selected_cards)) selection.selected_cards = toCardRefList(selection.selected_cards) as never;
  }
  const rewardItemList = state.rewards?.items;
  if (Array.isArray(rewardItemList)) {
    for (const item of rewardItemList) {
      if (item?.card) item.card = toCardRef(item.card) as never;
    }
  }
  const bundles = state.bundle_select?.bundles;
  if (Array.isArray(bundles)) {
    for (const bundle of bundles) {
      if (bundle && Array.isArray(bundle.cards)) bundle.cards = toCardRefList(bundle.cards.map(projectCard)) as never;
    }
  }
  const sphereCards = state.crystal_sphere?.sequence_prediction?.cards;
  if (Array.isArray(sphereCards)) {
    state.crystal_sphere!.sequence_prediction!.cards = toCardRefList(sphereCards.map(projectCard)) as never;
  }
  if (Object.keys(dictionary).length > 0) state.card_dictionary = dictionary;

  const run = state.run;
  if (run) {
    const runRecord = run as unknown as Record<string, unknown>;
    if (isSts2DreadMode(state)) {
      // 恐惧局保留 Mod 原生下发的进阶规则与换幕诅咒标记；字段缺省时不补造。
      if (!Array.isArray(run.dread_rules) || run.dread_rules.length === 0) delete runRecord.dread_rules;
      if (typeof run.curse_on_act_entry !== 'boolean') delete runRecord.curse_on_act_entry;
    } else {
      delete runRecord.dread_rules;
      delete runRecord.curse_on_act_entry;
    }
  }
  if (run?.dread_mode_guidance) {
    const dominion = run.dominion
      ? `当前幕统治领域（仅非首领战生效，首领战不触发）（${run.dominion.id}）：${run.dominion.description}`
      : '';
    if (lightweight) {
      if (dominion) run.dread_mode_guidance = dominion;
      else delete run.dread_mode_guidance;
    } else {
      run.dread_mode_guidance = DREAD_GUIDANCE_PROMPT + (dominion ? `\n${dominion}` : '');
    }
  }
  // 非地图/非营地决策不需要全图节点与已访坐标明细（保留 boss / current_coord）。
  if (state.map && !['map_route', 'map_route_plan', 'route', 'rest_site'].includes(decision)) {
    delete state.map.nodes;
    delete (state.map as unknown as Record<string, unknown>).visited;
  }
  delete (state as Record<string, unknown>).cognitive_omissions;
  delete (state as Record<string, unknown>).build_playbook;
  delete (state as Record<string, unknown>).last_combat_record;
  return state;
}


export interface ChooseSts2OptionInput {
  runtimeUrl?: string;
  characterId?: number;
  decision: string;
  decisionId?: string;
  runId?: number;
  state: Sts2GameState;
  candidates: Sts2ChoiceCandidate[];
  simulation?: Sts2Simulation;
  advisor?: Sts2AdvisorReport;
  routeContext?: Sts2RouteDecisionContext;
  combatSummary?: Sts2CombatSummary;
  recentCombats?: Sts2RecentCombatRecord[];
  actBosses?: Array<{ id?: string; name?: string }>;
  /** 直播会话；Neighbor 用它取该会话的近期群聊作为决策参考。单机自玩不传。 */
  conversation?: { platform: 'qq'; kind: 'group' | 'private'; external_id: string };
  usageContext?: Sts2UsageQueryContext | null;
  requestedSeed?: string;
  seedAssistance?: Sts2SeedAssistanceConfig;
  /** 奖励页满槽药水（并入本次 card_reward 决策一起处理）。 */
  pendingPotions?: Sts2PendingPotionReward[];
  signal?: AbortSignal;
  onFailure?: (reason: string, elapsedMs: number, detail?: string) => void;
  onRetry?: (reason: string, attempt: number, detail?: string) => void;
  /** 正式游玩向执行循环传递失败原因；只读调用仍可返回 null。 */
  throwOnFailure?: boolean;
  /** 重试时抬高一次输出预算：长思考被截断不应直接暂停自主游玩。 */
  retryBudgetBoost?: boolean;
  /** 可选覆盖重试退避延迟列表（毫秒），用于测试或自定义退避节奏。 */
  retryDelaysMs?: readonly number[];
  /** 专用决策模型独立配置（优先使用，不与 QQ 聊天争抢通道） */
  llm?: Sts2LlmConfig;
  /** 局内决策引擎：neighbor 走原 HTTP/ExecutionSession，local 使用 Cortico 本地决策。 */
  decisionBackend?: 'neighbor' | 'local';
  /** 关闭决策期流派注入（active_builds 与 build_synergy），仅用于消融实验；不影响 character_playstyle。 */
  disableBuildInjection?: boolean;
  /** 牌风 character_playstyle 注入模式（来自部署配置 worlds.sts2.playstyleInjectionMode）。 */
  playstyleInjectionMode?: 'conditional' | 'full' | 'off';
  localStore?: Sts2LocalStore;
  localKnowledge?: Sts2LocalKnowledge;
  localCompleter?: Sts2PromptCompleter | null;
  broadcastPersonaPrompt?: string;
  announcedLearningIds?: ReadonlySet<string>;
  /** 本地决策的耗时与上下文体积；用于区分模型慢与网络/查证慢。 */
  onTelemetry?: (data: { decision: string; backend: 'local'; elapsed_ms: number; prompt_chars: number; query_rounds: number; queries?: string[] }) => void;
  fetchImpl?: typeof fetch;
}

export async function chooseSts2Option(input: ChooseSts2OptionInput): Promise<Sts2CognitiveChoice | null> {
  const charBlocked = input.decisionBackend === 'local'
    ? (input.characterId !== undefined && (!Number.isSafeInteger(input.characterId) || input.characterId <= 0))
    : (!Number.isSafeInteger(input.characterId) || (input.characterId ?? 0) <= 0);
  if (charBlocked || input.candidates.length === 0 || (input.candidates.length <= 1 && input.decision !== "card_reward")) return null;
  const startedAt=Date.now();
  const deadline=AbortSignal.timeout(COGNITIVE_CHOICE_TIMEOUT_MS);
  const signal=input.signal ? AbortSignal.any([input.signal,deadline]) : deadline;
  // 常规瞬时故障最多重试 1 次（500ms）；上游网关流式断流包装成的 422（GENERATION_FAILED / NATIVE_STREAM_RESET）允许退避重试 2 次。
  const customDelays = input.retryDelaysMs;
  const standardRetryDelays = customDelays ?? [500];
  const gatewayRetryDelays = customDelays ?? [2000, 4000];
  const maxAttempts = Math.max(standardRetryDelays.length, gatewayRetryDelays.length);
  let failure: {reason:string;detail?:string} | undefined;
  for(let attempt=0;attempt<=maxAttempts;attempt++) {
    failure=undefined;
    const choice=await chooseSts2OptionOnce({...input,signal,throwOnFailure:false,
      retryBudgetBoost: attempt>0,
      onFailure:(reason,_elapsed,detail)=>{failure={reason,detail};}});
    if(choice)return choice;
    if(!failure)return null;
    if(signal.aborted){failure={reason:input.signal?.aborted?'aborted':'timeout',detail:(failure as {detail?:string}).detail};break;}
    const {reason,detail}=failure as {reason:string;detail?:string};
    const credentialFailure=/auth_unavailable|invalid_api_key|incorrect.api.key|凭证.*(?:失效|过期)/iu.test(detail || '');
    const gateway422 = reason==='http_422'
      && /(?:GENERATION_FAILED|NATIVE_STREAM_RESET|"type"\s*:\s*"server_error"|"upstream_status"\s*:\s*50[0234])/iu.test(detail || '');
    const transient=!credentialFailure && (gateway422
      || /^http_(429|500|502|503|504)$/u.test(reason)
      || /^model_(?:connect_timeout|request_timeout|response_interrupted|empty_response|invalid_json|empty_text|truncated)$/u.test(reason)
      || reason==='request_error' && /(?:model_network_unavailable|neighbor_network_unavailable|neighbor_response_interrupted)/u.test(detail || '')
      || reason==='model_unavailable' && /\b(?:429|500|502|503|504)\b/u.test(detail || '') && !/auth|凭证/iu.test(detail || ''));
    const activeDelays = gateway422 ? gatewayRetryDelays : standardRetryDelays;
    if(!transient || attempt>=activeDelays.length)break;
    input.onRetry?.(reason,attempt+1,detail);
    try {await delay(activeDelays[attempt],undefined,{signal});}
    catch {failure={reason:input.signal?.aborted?'aborted':'timeout'};break;}
  }
  if(!failure)return null;
  const {reason,detail}=failure as {reason:string;detail?:string};
  input.onFailure?.(reason,Date.now()-startedAt,detail);
  if(input.throwOnFailure && reason!=='aborted')throw new Sts2CognitiveChoiceError(reason,detail);
  return null;
}

async function chooseSts2OptionOnce(input: ChooseSts2OptionInput): Promise<Sts2CognitiveChoice | null> {
  const startedAt = Date.now();
  const fail = (reason: string, detail?: string): null => {
    input.onFailure?.(reason, Date.now() - startedAt, detail);
    if (input.throwOnFailure && reason !== 'aborted') throw new Sts2CognitiveChoiceError(reason, detail);
    return null;
  };
  const fetchFn = input.fetchImpl ?? globalThis.fetch;
  const directBaseUrl = input.llm?.baseURL?.trim() || process.env.STS2_LLM_BASE_URL?.trim();
  const timeout = AbortSignal.timeout(COGNITIVE_CHOICE_TIMEOUT_MS);
  const signal = input.signal ? AbortSignal.any([timeout, input.signal]) : timeout;

  if (input.decisionBackend === 'local') {
    const completer = input.localCompleter
      ?? createSts2PromptCompleter({
        llm: directBaseUrl ? { ...input.llm, baseURL: directBaseUrl } : input.llm,
        fetchImpl: fetchFn,
      });
    if (!completer) return fail('model_unavailable', 'STS2 本地决策未配置可用模型端点');
    try {
      const localResult = await chooseSts2OptionLocally(
        {
          decision: input.decision,
          decisionId: input.decisionId,
          runId: input.runId,
          state: input.state,
          candidates: input.candidates,
          simulation: input.simulation,
          advisor: input.advisor,
          routeContext: input.routeContext,
          combatSummary: input.combatSummary,
          recentCombats: input.recentCombats,
          actBosses: input.actBosses,
          conversation: input.conversation,
          usageContext: input.usageContext,
          requestedSeed: input.requestedSeed,
          seedAssistance: input.seedAssistance,
          ...(input.pendingPotions?.length ? { pendingPotions: input.pendingPotions } : {}),
          defaultReasoningEffort: defaultReasoningEffortForDecision(
            input.decision,
            input.candidates.length,
            input.state,
            input.routeContext,
          ),
          retryBudgetBoost: input.retryBudgetBoost,
          broadcastPersonaPrompt: input.broadcastPersonaPrompt,
          announcedLearningIds: input.announcedLearningIds,
          signal,
        },
        {
          store: input.localStore,
          knowledge: input.localKnowledge,
          completer,
          fetchImpl: fetchFn,
          ...(input.disableBuildInjection === true ? { disableBuildInjection: true } : {}),
          ...(input.playstyleInjectionMode ? { playstyleInjectionMode: input.playstyleInjectionMode } : {}),
          ...(input.llm?.sessionCache ? { sessionCache: input.llm.sessionCache } : {}),
          ...(directBaseUrl || input.llm?.model
            ? { sessionScope: `${directBaseUrl ?? ''}|${input.llm?.model?.trim() ?? ''}` }
            : {}),
        },
      );
      if (localResult.telemetry) {
        input.onTelemetry?.({ decision: input.decision, backend: 'local', ...localResult.telemetry });
      }
      if (localResult.status !== 'ok' || !localResult.choice) {
        return fail(localResult.status, localResult.validation_error);
      }
      return {
        index: localResult.choice.index,
        ...(localResult.choice.indices ? { indices: localResult.choice.indices } : {}),
        reason: localResult.choice.reason,
        ...(localResult.choice.keep_potions !== undefined ? { keep_potions: localResult.choice.keep_potions } : {}),
        ...(localResult.choice.potion_replacements?.length ? { potion_replacements: localResult.choice.potion_replacements } : {}),
        ...(localResult.choice.broadcast ? { broadcast: localResult.choice.broadcast } : {}),
        ...(localResult.appliedLearning ? { appliedLearning: localResult.appliedLearning } : {}),
        ...(localResult.choice.decision_id ? { decisionId: localResult.choice.decision_id } : {}),
        ...(localResult.choice.playbook ? { playbook: localResult.choice.playbook } : {}),
        ...((input.decision === 'event' || input.decision === 'rest_site' || input.decision === 'shop') && localResult.choice.follow_up
          ? { followUp: parseEventFollowUp(localResult.choice.follow_up, input.state) }
          : {}),
      };
    } catch (error) {
      if (error instanceof Sts2CognitiveChoiceError) throw error;
      if (error instanceof Sts2ModelRequestError) {
        const reason = error.code === 'model_http_error' ? `http_${error.status}`
          : error.code === 'model_network_unavailable' ? 'request_error' : error.code;
        return fail(reason, `stage=model code=${error.code} ${error.detail}`);
      }
      const name = error instanceof Error ? error.name : '';
      return fail(name === 'TimeoutError' ? 'timeout' : name === 'AbortError' ? 'aborted' : 'model_unavailable',
        error instanceof Error ? error.message.slice(0, 300) : undefined);
    }
  }

  if (!input.runtimeUrl) return fail('runtime_unconfigured');
  let endpoint: URL;
  try {
    endpoint = new URL(input.runtimeUrl);
  } catch {
    return fail('invalid_runtime_url');
  }
  if (!["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname)
    || !endpoint.pathname.endsWith("/turn")) return fail('invalid_runtime_endpoint');
  endpoint.pathname = endpoint.pathname.replace(/\/turn$/, "/sts2/choose");
  try {
    const compactState = compactSts2StateForCognitive(input.state, input.decision, {
      hasRemainingRoute: Boolean(input.routeContext?.remainingNodeTypes?.length),
    });
    const usageContext = USAGE_OMIT_DECISIONS.has(input.decision)
      ? undefined
      : usageContextForCurrentState(input.usageContext, input.state);
    const payload: Record<string, unknown> = {
      character_id: 2,
      decision: input.decision,
      ...(input.decisionId ? { decision_id: input.decisionId } : {}),
      ...(input.runId ? { run_id: input.runId } : {}),
      state: compactState,
      candidates: input.candidates.map(({ index, label, cardIds, actions, route_nodes }) => ({ index, label,
        ...(cardIds ? { cardIds } : {}), ...(actions ? { actions } : {}), ...(route_nodes ? { route_nodes } : {}) })),
      ...(usageContext ? { usage_context: usageContext } : {}),
      ...(input.simulation ? { simulation: input.simulation } : {}),
      ...(input.advisor ? { advisor: input.advisor } : {}),
      ...(input.combatSummary && Array.isArray(input.combatSummary.enemies) && input.combatSummary.enemies.length ? {
        combat_summary: {
          enemies: input.combatSummary.enemies,
          ...(input.combatSummary.hpBefore !== undefined ? { hp_before: input.combatSummary.hpBefore } : {}),
          ...(input.combatSummary.hpAfter !== undefined ? { hp_after: input.combatSummary.hpAfter } : {}),
          ...(input.combatSummary.maxHpAfter !== undefined ? { max_hp_after: input.combatSummary.maxHpAfter } : {}),
          ...(input.combatSummary.netHpChange !== undefined ? { net_hp_change: input.combatSummary.netHpChange } : {}),
        }
      } : {}),
      ...(input.routeContext ? { route_context: { remaining_node_types: input.routeContext.remainingNodeTypes,
        ...(input.routeContext.preference ? { preference: input.routeContext.preference } : {}),
        ...(input.routeContext.review ? { review: input.routeContext.review } : {}),
        ...(input.routeContext.reassessment ? { reassessment: input.routeContext.reassessment } : {}) } } : {}),
      ...(input.conversation ? { conversation: input.conversation } : {}),
      ...(input.seedAssistance?.enabled && input.requestedSeed && input.state.run_session_id
        && input.requestedSeed === input.state.run?.seed ? { seed_assistance: {
          requested_seed: input.requestedSeed, api_base: input.seedAssistance.apiBase,
          timeout_ms: input.seedAssistance.timeoutMs,
        } } : {}),
    };
    let result: { status?:unknown;validation_error?:unknown;message?:unknown;
      choice?:{index?:unknown;indices?:unknown;reason?:unknown;follow_up?:unknown;decision_id?:unknown;broadcast?:unknown}|null };
    if(directBaseUrl){
      const defaultEffort=defaultReasoningEffortForDecision(input.decision,input.candidates.length,input.state,input.routeContext);
      result=await executeNeighborRequest({endpoint:input.runtimeUrl!,operation:'/sts2/choose',body:payload,characterId:2,
        fetchImpl:fetchFn,signal,generate:async(request,requestSignal)=>{
          const answer=await executeSts2Model(request,{...input.llm,baseURL:directBaseUrl},fetchFn,requestSignal,{defaultReasoningEffort:defaultEffort});
          if(!('error' in answer) && (answer.finish_reason==='length' || answer.finish_reason==='max_tokens')){
            throw new Sts2ModelRequestError('model_truncated',`${request.options?.label ?? 'STS2'} (${answer.finish_reason})`);
          }
          return answer;
        }}) as typeof result;
    }else{
      let response:Response;
      try { response=await fetchFn(endpoint,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(payload),signal}); }
      catch(error) {
        signal.throwIfAborted();
        if(error instanceof Error && (error.name==='AbortError' || error.name==='TimeoutError'))throw error;
        throw Object.assign(new Error('Neighbor transport failed',{cause:error}),{stage:'neighbor',code:'neighbor_network_unavailable'});
      }
      try{result=await response.json() as typeof result;}
      catch{return fail(response.ok ? 'invalid_json' : `http_${response.status}`);}
      if(!response.ok){const value=result?.validation_error ?? result?.message;
        return fail(`http_${response.status}`,typeof value==='string' ? value.replace(/[\r\n\t]+/g,' ').slice(0,500) : undefined);}
    }
    const detailValue=result?.validation_error ?? result?.message;
    const detail=typeof detailValue==='string' ? detailValue.replace(/[\r\n\t]+/g,' ').slice(0,500) : undefined;
    if(!result?.choice && typeof result?.status==='string')return fail(result.status.slice(0,80),detail);
    const choice = result?.choice;
    if (input.decisionId && choice?.decision_id !== input.decisionId) return fail('invalid_decision_id');
    if (!choice || !Number.isSafeInteger(choice.index)
      || !input.candidates.some(candidate => candidate.index === choice.index)
      || typeof choice.reason !== "string" || !choice.reason.trim()
      || Array.from(choice.reason).length > STS2_DECISION_REASON_MAX_CHARS) return fail('invalid_choice');
    if (choice.indices !== undefined && (!Array.isArray(choice.indices) || !choice.indices.length
      || choice.indices[0] !== choice.index || new Set(choice.indices).size !== choice.indices.length
      || choice.indices.some(index => !Number.isSafeInteger(index) || !input.candidates.some(candidate => candidate.index === index))
      || !['card_select','card_upgrade','card_removal','card_transform','card_enchant'].includes(input.decision)
      || !input.state.card_select)) return fail('invalid_selection');
    if (Array.isArray(choice.indices)) {
      const selection=input.state.card_select!, selected=getSts2SelectedCardIndexes(selection);
      const min=selection.enchant_selection?.MinSelect ?? selection.min_cards ?? selection.transform_selection?.RequiredCount;
      const max=selection.enchant_selection?.MaxSelect ?? selection.max_cards ?? selection.transform_selection?.RequiredCount;
      const finish=choice.indices.length===1 && choice.indices[0]===-1 && selection.can_confirm===true;
      if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || max!<=1
        || (!finish && (choice.indices.some(index=>index<0 || !selection.cards?.[index] || selected.includes(index))
          || selected.length+choice.indices.length<min! || selected.length+choice.indices.length>max!))) return fail('invalid_selection');
    }
    return {
      index: choice.index as number,
      ...(Array.isArray(choice.indices) ? { indices: choice.indices as number[] } : {}),
      reason: choice.reason.trim(),
      ...(typeof choice.broadcast==='string' && choice.broadcast.trim() && choice.broadcast.length<=400 ? {broadcast:choice.broadcast.trim()} : {}),
      ...(typeof choice.decision_id === 'string' ? { decisionId: choice.decision_id } : {}),
      ...(input.decision === 'event' && choice.follow_up !== null
        ? { followUp: parseEventFollowUp(choice.follow_up, input.state) }
        : {}),
    };
  } catch (error) {
    if (error instanceof Sts2CognitiveChoiceError) throw error;
    if (error instanceof Sts2ModelRequestError) {
      const reason=error.code==='model_http_error' ? `http_${error.status}`
        : error.code==='model_network_unavailable' ? 'request_error' : error.code;
      return fail(reason,`stage=model code=${error.code} ${error.detail}`);
    }
    const name = error instanceof Error ? error.name : '';
    const status=(error as {status?:unknown})?.status;
    const fields=error as {stage?:unknown;code?:unknown};
    const safe=[['stage',fields?.stage],['code',fields?.code]].filter(([,value])=>typeof value==='string' && /^[a-z0-9_-]{1,80}$/u.test(value))
      .map(([key,value])=>`${key}=${value}`).join(' ');
    return fail(name==='TimeoutError' ? 'timeout' : name==='AbortError' ? 'aborted' : typeof status==='number' ? `http_${status}` : 'request_error',safe || undefined);
  }
}
