/**
 * 本地 STS2 商店进店一次规划与药水满格替换后续计划状态管理。
 * 基于游戏真实货架槽位、商品身份与药水状态推进游标，避免同店连续购买时重复请求模型。
 */
import type { Sts2ChoiceCandidate, Sts2EventFollowUp } from './cognitive-choice.ts';
import {
  MAX_EVENT_PLAN_STEPS,
  describeEventPlanStepKind,
  inferEventPlanStepKinds,
  parseModelFollowUpSteps,
  type EventOptionLike,
  type LocalEventPlanStep,
  type LocalEventPlanStepKind,
} from './event-plan-steps.ts';
import { hasSts2MiniatureTent } from './routine-rest.ts';
import { getSts2GameMode, getSts2SelectedCardIndexes } from './state-utils.ts';
import type { Sts2GameState, Sts2McpShopItem } from './types.ts';

const MAX_SHOP_PLANS = 8;
const MAX_SHOP_PLAN_STEPS = 20;

export function isSts2ShopRemovalCategory(category?: string): boolean {
  return category === 'card_removal' || category === 'remove_card';
}

export interface LocalShopPlanStep {
  kind?: 'purchase' | 'discard_potion';
  slot: number;
  category: string;
  itemSignature: string;
  label: string;
  minPrice: number;
  maxPrice: number;
  addsPotion: boolean;
  discardPotionId?: string;
  discardPotionName?: string;
}

export interface LocalShopPlan {
  visitKey: string;
  steps: LocalShopPlanStep[];
  leaveAtEnd: boolean;
  /** 本次规划时的在售货架基础身份快照，用于检测会员卡补货等货架刷新变化。 */
  shelfSnapshot: Map<number, string>;
  followUp?: Sts2EventFollowUp;
  reason: string;
}

export interface LocalPotionFollowUpPlan {
  scopeKey: string;
  potionNames: string[];
  /** 按顺序待替换的药水槽位队列；空数组表示全部保留跳过。 */
  replaceSlots: number[];
  /** 队列替换完成后，同层剩余匹配药水是否自动跳过。 */
  skipRemaining: boolean;
  maxSlots: number;
  /** 记录规划时每个待替换槽位原有的药水身份，用于幂等推进队列。 */
  expectedSlotPotions: Map<number, { id: string; name: string }>;
  reason: string;
}

/**
 * 事件后续计划：一条有序步骤队列，队首即下一个待处理的页。
 *
 * 之所以不再是「单一目标 + 剩余组」，是因为事件后续页远不止连续选牌：
 * 真实数据里还有连续领遗物、选卡包、附魔/变化/移除/升级、以及多页选项。
 * 每步自带 `kind`，消费时按当前决策类型匹配队首，页型不符只推进不整条作废。
 */
export interface LocalEventNextPlan {
  scopeKey: string;
  eventId: string;
  sourcePageToken: string;
  /** 有序步骤队列，`steps[0]` 是下一个待处理的页。 */
  steps: LocalEventPlanStep[];
  /** 事件一次规划出的总步数，用于判断是否处于多步序列中。 */
  totalSteps: number;
  /** 已经消费（命中或交回模型）的步数。 */
  decidedSteps: number;
  /** 卡牌奖励组的预测池，用于「计划跳过」时确认本页确实来自该事件。 */
  expectedPoolNames: string[];
  reason: string;
}

/**
 * 事件计划某一步与预定目标对不上时的提示：该步已交回模型，
 * 事件原计划与剩余队列作为高优约束注入当次上下文，避免后续步继续漂移。
 */
export interface LocalEventPlanNotice {
  scopeKey: string;
  /** 原计划该步要拿的牌；空数组表示计划跳过。 */
  plannedGroup: string[];
  remainingGroups: string[][];
  totalGroups: number;
  decidedGroups: number;
  reason: string;
  /** 失配那一步的页型，以及后续仍会执行的页型（不含具体目标）。 */
  plannedStepKind?: LocalEventPlanStepKind;
  remainingStepKinds?: LocalEventPlanStepKind[];
}

const shopPlans = new Map<string, LocalShopPlan>();
const potionFollowUpPlans = new Map<string, LocalPotionFollowUpPlan>();
const eventNextPlans = new Map<string, LocalEventNextPlan>();
const eventPlanNotices = new Map<string, LocalEventPlanNotice>();

export interface LocalRelicOrderStep {
  rewardId?: string;
  relicId?: string;
  relicName: string;
  label: string;
}

export interface LocalRelicOrderPlan {
  scopeKey: string;
  steps: LocalRelicOrderStep[];
  reason: string;
}

const MAX_RELIC_ORDER_PLANS = 8;
const relicOrderPlans = new Map<string, LocalRelicOrderPlan>();

function buildRelicOrderScopeKey(runId: number | undefined, state: Sts2GameState): string {
  const act = state.run?.act ?? state.run?.act_num ?? 0;
  const floor = state.run?.floor ?? state.run?.floor_num ?? 0;
  return `${Number.isSafeInteger(runId) ? runId : 0}:${act}:${floor}`;
}

function resolveRewardRelicIdentity(
  state: Sts2GameState,
  candidate: Sts2ChoiceCandidate,
): LocalRelicOrderStep {
  const rewards = Array.isArray(state.rewards?.items) ? state.rewards!.items! : [];
  const matched = rewards.find((item, pos) => item.type === 'relic' && (item.index ?? pos) === candidate.index);
  return {
    ...(matched?.reward_id ? { rewardId: matched.reward_id } : {}),
    ...(matched?.relic?.id ? { relicId: matched.relic.id } : {}),
    relicName: (matched?.relic?.name ?? matched?.description ?? candidate.label).trim(),
    label: candidate.label,
  };
}

/**
 * 校验并缓存奖励页多遗物一次性拾取顺序（`indices`）。
 * 首项由本轮立即执行，这里仅缓存后续待拾取遗物的稳定身份（`reward_id`/`relic.id`/`name`），
 * 以便领取后其余遗物索引发生位移时仍可精确定位。
 */
export function validateAndStoreLocalRelicOrderPlan(opts: {
  decision: string;
  runId?: number;
  state: Sts2GameState;
  candidates: Sts2ChoiceCandidate[];
  indices: number[];
  reason: string;
}): { ok: true; stored: boolean } | { ok: false; error: string } {
  const { decision, runId, state, candidates, indices, reason } = opts;
  if (decision !== 'treasure_relic' || candidates.length <= 1) {
    return { ok: false, error: '当前页面不支持通过 indices 规划遗物拾取顺序' };
  }
  const byIndex = new Map(candidates.map(c => [c.index, c]));
  const remainingSteps = indices.slice(1).map(idx => resolveRewardRelicIdentity(state, byIndex.get(idx)!));
  const scopeKey = buildRelicOrderScopeKey(runId, state);
  if (remainingSteps.length === 0) {
    relicOrderPlans.delete(scopeKey);
    return { ok: true, stored: false };
  }
  relicOrderPlans.delete(scopeKey);
  relicOrderPlans.set(scopeKey, { scopeKey, steps: remainingSteps, reason });
  while (relicOrderPlans.size > MAX_RELIC_ORDER_PLANS) {
    const oldest = relicOrderPlans.keys().next().value;
    if (oldest === undefined) break;
    relicOrderPlans.delete(oldest);
  }
  return { ok: true, stored: true };
}

/** 按稳定遗物身份在当前位移后的候选列表中定位下一件待拾取遗物，命中时无需再次请求模型。 */
export function resolvePendingLocalRelicOrderStep(opts: {
  decision: string;
  runId?: number;
  state: Sts2GameState;
  candidates: Sts2ChoiceCandidate[];
}): { index: number; reason: string } | null {
  if (opts.decision !== 'treasure_relic' || opts.candidates.length <= 1) return null;
  const scopeKey = buildRelicOrderScopeKey(opts.runId, opts.state);
  const plan = relicOrderPlans.get(scopeKey);
  if (!plan || !plan.steps.length) return null;

  const nextStep = plan.steps[0];
  const rewards = Array.isArray(opts.state.rewards?.items) ? opts.state.rewards!.items! : [];
  const matchers: Array<(c: Sts2ChoiceCandidate) => boolean> = [
    c => {
      if (!nextStep.rewardId) return false;
      const r = rewards.find((item, pos) => item.type === 'relic' && (item.index ?? pos) === c.index);
      return r?.reward_id === nextStep.rewardId;
    },
    c => {
      if (!nextStep.relicId) return false;
      const r = rewards.find((item, pos) => item.type === 'relic' && (item.index ?? pos) === c.index);
      return r?.relic?.id === nextStep.relicId;
    },
    c => {
      const r = rewards.find((item, pos) => item.type === 'relic' && (item.index ?? pos) === c.index);
      const name = (r?.relic?.name ?? r?.description ?? '').trim();
      return Boolean(name) && name === nextStep.relicName;
    },
    c => c.label === nextStep.label,
  ];

  let matched: Sts2ChoiceCandidate | undefined;
  for (const pred of matchers) {
    matched = opts.candidates.find(pred);
    if (matched) break;
  }
  if (!matched) {
    relicOrderPlans.delete(scopeKey);
    return null;
  }

  plan.steps.shift();
  if (plan.steps.length === 0) relicOrderPlans.delete(scopeKey);
  return {
    index: matched.index,
    reason: `按已定遗物拾取顺序执行：${plan.reason}`,
  };
}

function getShopItems(state: Sts2GameState): Sts2McpShopItem[] {
  const shop = state.state_type === 'fake_merchant' ? state.fake_merchant?.shop : state.shop;
  return Array.isArray(shop?.items) ? shop.items : [];
}

function buildItemSignature(item: Sts2McpShopItem): string {
  return JSON.stringify([
    item.index,
    item.category ?? '',
    item.card_id ?? '',
    item.card_name ?? '',
    item.relic_id ?? '',
    item.relic_name ?? '',
    item.potion_id ?? '',
    item.potion_name ?? '',
    item.on_sale === true,
  ]);
}

function isBlitzMode(state: Sts2GameState): boolean {
  return getSts2GameMode(state) === 'blitz';
}

export function buildLocalShopVisitKey(
  decision: string,
  runId: number | undefined,
  state: Sts2GameState,
): string | null {
  if (decision !== 'shop' || isBlitzMode(state)) return null;
  if (!Number.isSafeInteger(runId)) return null;
  const act = state.run?.act ?? state.run?.act_num;
  const floor = state.run?.floor ?? state.run?.floor_num;
  if (!Number.isSafeInteger(act) || !Number.isSafeInteger(floor)) return null;
  if (!getShopItems(state).length) return null;
  return `${runId}:${act}:${floor}`;
}

function parseRelicDiscountMultiplier(item: Sts2McpShopItem): number | null {
  if (!item.relic_id && item.category !== 'relic') return null;
  const desc = (item.relic_description ?? '').replace(/\s+/gu, '');
  const matched = /所有商品打折(\d+)%/u.exec(desc);
  if (!matched) return null;
  const percent = Number(matched[1]);
  if (!Number.isFinite(percent) || percent <= 0 || percent >= 100) return null;
  return 1 - percent / 100;
}

function priceRangeWithMultiplier(price: number, multiplier: number): { min: number; max: number } | null {
  if (!Number.isSafeInteger(price) || price < 0 || !Number.isFinite(multiplier) || multiplier <= 0 || multiplier > 1) {
    return null;
  }
  return {
    min: Math.floor(price * multiplier),
    max: Math.ceil((price + 1) * multiplier) - 1,
  };
}

export function validateAndStoreLocalShopPlan(opts: {
  decision: string;
  runId?: number;
  state: Sts2GameState;
  candidates: Sts2ChoiceCandidate[];
  indices: number[];
  reason: string;
  followUp?: Sts2EventFollowUp;
}): { ok: true; stored: boolean } | { ok: false; error: string } {
  const { decision, runId, state, candidates, indices, reason, followUp } = opts;
  if (decision !== 'shop') {
    return { ok: false, error: '当前页面不支持通过 indices 输出多步计划' };
  }
  if (isBlitzMode(state)) {
    return { ok: false, error: '极速模式商店限选且每次刷新状态，请仅返回单个 index' };
  }
  if (!indices.length || indices.length > MAX_SHOP_PLAN_STEPS) {
    return { ok: false, error: `商店 indices 数量须在 1..${MAX_SHOP_PLAN_STEPS} 之间` };
  }
  if (new Set(indices).size !== indices.length) {
    return { ok: false, error: '商店 indices 不能包含重复候选序号' };
  }

  const byCandidateIndex = new Map(candidates.map(c => [c.index, c]));
  const items = getShopItems(state);
  const itemsBySlot = new Map(items.filter(item => Number.isSafeInteger(item.index)).map(item => [item.index, item]));
  const hasStructuredSlots = itemsBySlot.size > 0;

  let remainingGold = Number.isSafeInteger(state.player?.gold) ? state.player!.gold! : null;
  const maxPotionSlots = Number.isSafeInteger(state.player?.max_potion_slots) ? state.player!.max_potion_slots! : 3;
  let heldPotions = Array.isArray(state.player?.potions) ? state.player!.potions!.length : 0;
  let multiplier = 1;
  let leaveAtEnd = false;
  const steps: LocalShopPlanStep[] = [];

  for (let pos = 0; pos < indices.length; pos++) {
    const idx = indices[pos];
    const candidate = byCandidateIndex.get(idx);
    const action = candidate?.actions?.[0];
    if (!candidate || !action) {
      return { ok: false, error: `商店计划序号 ${idx} 不在合法候选中` };
    }
    if (action.action === 'proceed') {
      if (pos !== indices.length - 1) {
        return { ok: false, error: '「离开商店」只能作为商店 indices 的最后一项' };
      }
      leaveAtEnd = true;
      break;
    }
    if (action.action === 'discard_potion' && Number.isSafeInteger(action.slot)) {
      const slot = action.slot as number;
      const held = (state.player?.potions ?? []).find((p, i) => (p.slot ?? i) === slot && p.can_discard !== false);
      if (!held) {
        return { ok: false, error: `商店计划中的药水槽位 ${slot} 不可丢弃或为空` };
      }
      heldPotions = Math.max(0, heldPotions - 1);
      steps.push({
        kind: 'discard_potion',
        slot,
        category: 'discard_potion',
        itemSignature: `${slot}:${held.id ?? ''}:${held.name ?? ''}`,
        label: String(held.name || held.id || `槽位${slot}药水`),
        minPrice: 0,
        maxPrice: 0,
        addsPotion: false,
        discardPotionId: String(held.id ?? ''),
        discardPotionName: String(held.name ?? ''),
      });
      continue;
    }
    if (action.action !== 'shop_purchase') {
      // 投掷污浊药水等特殊交互不纳入多步购买计划，由单步直接执行
      return { ok: false, error: '商店计划 indices 仅支持购买商品、删牌、丢弃药水换购或末尾离店，特殊动作请只输出单个 index' };
    }

    const slotIndex = action.index;
    if (!hasStructuredSlots || !Number.isSafeInteger(slotIndex)) {
      if (indices.length > 1) {
        return { ok: false, error: '当前商店缺少结构化货架槽位，暂不支持多步预算校验，请只输出单个 index' };
      }
      return { ok: true, stored: false };
    }

    const item = itemsBySlot.get(slotIndex as number);
    if (!item || item.is_stocked === false) {
      return { ok: false, error: `商店计划中的商品「${candidate.label}」不可购买或已售罄` };
    }
    const basePrice = item.price;
    if (!Number.isSafeInteger(basePrice) || basePrice < 0) {
      return { ok: false, error: `商品「${candidate.label}」缺少有效价格` };
    }
    const range = priceRangeWithMultiplier(basePrice, multiplier);
    if (!range) {
      return { ok: false, error: `无法核算商品「${candidate.label}」的折后价格区间` };
    }
    if (remainingGold !== null) {
      if (remainingGold < range.max) {
        return { ok: false, error: `按当前顺序购买到「${candidate.label}」时预计余额不足（余 ${remainingGold} 金，需至多 ${range.max} 金）` };
      }
      remainingGold -= range.max;
    }
    const addsPotion = item.category === 'potion';
    if (addsPotion) {
      if (heldPotions + 1 > maxPotionSlots) {
        return { ok: false, error: `按当前顺序购买「${candidate.label}」时药水栏将超过上限（${maxPotionSlots} 格）` };
      }
      heldPotions += 1;
    }

    steps.push({
      slot: slotIndex as number,
      category: item.category ?? '',
      itemSignature: buildItemSignature(item),
      label: item.card_name ?? item.relic_name ?? item.potion_name ?? candidate.label,
      minPrice: range.min,
      maxPrice: range.max,
      addsPotion,
    });

    const discount = parseRelicDiscountMultiplier(item);
    if (discount !== null) multiplier *= discount;
  }

  for (let i = 0; i < steps.length; i++) {
    if (steps[i].kind === 'discard_potion' && !steps.slice(i + 1).some(s => s.addsPotion)) {
      return { ok: false, error: '商店计划中丢弃药水后必须跟进购买至少 1 瓶商店药水' };
    }
  }

  const visitKey = buildLocalShopVisitKey(decision, runId, state);
  if (!visitKey || !steps.length) {
    return { ok: true, stored: false };
  }

  const shelfSnapshot = new Map<number, string>();
  for (const item of items) {
    if (Number.isSafeInteger(item.index) && item.is_stocked !== false) {
      shelfSnapshot.set(item.index, buildItemSignature(item));
    }
  }

  const planFollowUp = followUp?.kind === 'card_removal' && steps.some(step => isSts2ShopRemovalCategory(step.category))
    ? followUp
    : undefined;
  shopPlans.delete(visitKey);
  shopPlans.set(visitKey, {
    visitKey,
    steps,
    leaveAtEnd,
    shelfSnapshot,
    ...(planFollowUp ? { followUp: planFollowUp } : {}),
    reason,
  });
  while (shopPlans.size > MAX_SHOP_PLANS) {
    const oldest = shopPlans.keys().next().value;
    if (oldest) shopPlans.delete(oldest);
    else break;
  }
  return { ok: true, stored: true };
}

export function resolvePendingLocalShopStep(opts: {
  decision: string;
  runId?: number;
  state: Sts2GameState;
  candidates: Sts2ChoiceCandidate[];
}): { index: number; reason: string; followUp?: Sts2EventFollowUp } | null {
  const visitKey = buildLocalShopVisitKey(opts.decision, opts.runId, opts.state);
  if (!visitKey) return null;
  const plan = shopPlans.get(visitKey);
  if (!plan) return null;

  const items = getShopItems(opts.state);
  const itemsBySlot = new Map(items.filter(item => Number.isSafeInteger(item.index)).map(item => [item.index, item]));

  // 检测在售槽位是否因会员卡/特殊事件出现新货（原本记录在案的槽位如今出现不同签名）
  for (const item of items) {
    if (!Number.isSafeInteger(item.index) || item.is_stocked === false) continue;
    const prevSig = plan.shelfSnapshot.get(item.index);
    const curSig = buildItemSignature(item);
    if (prevSig && prevSig !== curSig) {
      shopPlans.delete(visitKey);
      return null;
    }
  }

  // 根据真实货架与药水栏状态弹出已执行完成的前置步骤
  while (plan.steps.length > 0) {
    const head = plan.steps[0];
    if (head.kind === 'discard_potion') {
      const currentPotion = (opts.state.player?.potions ?? []).find((p, i) => (p.slot ?? i) === head.slot);
      const stillPresent = Boolean(
        currentPotion
        && (!head.discardPotionId || currentPotion.id === head.discardPotionId)
        && (!head.discardPotionName || currentPotion.name === head.discardPotionName),
      );
      if (!stillPresent) {
        plan.steps.shift();
        continue;
      }
      break;
    }
    const current = itemsBySlot.get(head.slot);
    if (!current) {
      // 删牌服务用完后游戏侧可能直接移除该槽位，仅跳过已完成的删牌步骤，保留后续购买计划。
      if (head.category === 'card_removal' || head.category === 'remove_card') {
        plan.steps.shift();
        continue;
      }
      shopPlans.delete(visitKey);
      return null;
    }
    if (current.is_stocked === false) {
      plan.steps.shift();
      continue;
    }
    if (buildItemSignature(current) !== head.itemSignature) {
      shopPlans.delete(visitKey);
      return null;
    }
    break;
  }

  if (plan.steps.length === 0) {
    shopPlans.delete(visitKey);
    if (!plan.leaveAtEnd) return null;
    const proceed = opts.candidates.find(c => c.actions?.[0]?.action === 'proceed');
    if (!proceed) return null;
    return {
      index: proceed.index,
      reason: '本次进店规划的购买顺序已全部执行完成，按计划离开商店。',
    };
  }

  const next = plan.steps[0];
  if (next.kind === 'discard_potion') {
    const discardCand = opts.candidates.find(
      c => c.actions?.[0]?.action === 'discard_potion' && c.actions[0].slot === next.slot,
    );
    if (!discardCand) {
      shopPlans.delete(visitKey);
      return null;
    }
    return {
      index: discardCand.index,
      reason: `按本次进店计划先丢掉「${next.label}」腾出药水栏位。`,
    };
  }
  const currentItem = itemsBySlot.get(next.slot);
  if (!currentItem || currentItem.is_stocked === false) {
    shopPlans.delete(visitKey);
    return null;
  }
  const gold = opts.state.player?.gold;
  if (Number.isSafeInteger(gold) && gold! < currentItem.price) {
    shopPlans.delete(visitKey);
    return null;
  }
  if (currentItem.price < next.minPrice || currentItem.price > next.maxPrice) {
    shopPlans.delete(visitKey);
    return null;
  }

  const candidate = opts.candidates.find(
    c => c.actions?.[0]?.action === 'shop_purchase' && c.actions[0].index === next.slot,
  );
  if (!candidate) {
    shopPlans.delete(visitKey);
    return null;
  }

  const itemName = currentItem.card_name ?? currentItem.relic_name ?? currentItem.potion_name ?? next.label;
  return {
    index: candidate.index,
    reason: `按本次进店计划购买「${itemName}」（${currentItem.price}金币）。`,
    ...(isSts2ShopRemovalCategory(next.category) && plan.followUp ? { followUp: plan.followUp } : {}),
  };
}

function buildScopeKey(runId: number | undefined, state: Sts2GameState): string | null {
  if (!Number.isSafeInteger(runId)) return null;
  const act = state.run?.act ?? state.run?.act_num;
  const floor = state.run?.floor ?? state.run?.floor_num;
  if (!Number.isSafeInteger(act) || !Number.isSafeInteger(floor)) return null;
  return `${runId}:${act}:${floor}`;
}

export function tryStoreLocalPotionFollowUp(opts: {
  decision: string;
  runId?: number;
  state: Sts2GameState;
  rawFollowUp: unknown;
  selectedOptionIndex: number;
}): void {
  if (opts.decision !== 'event' || !opts.rawFollowUp || typeof opts.rawFollowUp !== 'object' || Array.isArray(opts.rawFollowUp)) {
    return;
  }
  const f = opts.rawFollowUp as Record<string, unknown>;
  const scopeKey = buildScopeKey(opts.runId, opts.state);
  if (!scopeKey) return;
  const potions = opts.state.player?.potions;
  const maxSlots = opts.state.player?.max_potion_slots;
  if (!Array.isArray(potions) || !Number.isSafeInteger(maxSlots) || potions.length < maxSlots!) {
    return;
  }

  let replaceSlots: number[] | null = null;
  if (Array.isArray(f.replace_slots)) {
    const parsed = f.replace_slots.map(v => Number(v));
    if (parsed.every(v => Number.isSafeInteger(v) && v >= 0) && new Set(parsed).size === parsed.length) {
      replaceSlots = parsed;
    }
  } else if (f.replace_slot !== undefined) {
    const replaceSlot = Number(f.replace_slot);
    if (Number.isSafeInteger(replaceSlot)) {
      replaceSlots = replaceSlot === -1 ? [] : replaceSlot >= 0 ? [replaceSlot] : null;
    }
  }
  if (!replaceSlots) return;

  const expectedSlotPotions = new Map<number, { id: string; name: string }>();
  for (const slot of replaceSlots) {
    const matched = potions.find((p, i) => (p.slot ?? i) === slot && p.can_discard !== false);
    if (!matched) return;
    expectedSlotPotions.set(slot, { id: String(matched.id ?? ''), name: String(matched.name ?? '') });
  }

  const reason = typeof f.reason === 'string' ? f.reason.trim().slice(0, 160) : '';
  if (!reason) return;

  const potionNameRaw = typeof f.potion_name === 'string' ? f.potion_name.trim() : '';
  const option = opts.state.event?.options?.find(o => o.index === opts.selectedOptionIndex) as
    | { keywords?: Array<{ name?: string }> }
    | undefined;
  const keywordPotionNames = (option?.keywords ?? []).map(k => k.name?.trim()).filter((n): n is string => Boolean(n));
  const potionNames = [...new Set([potionNameRaw, ...keywordPotionNames].filter(Boolean))];
  if (!potionNames.length && replaceSlots.length > 0) return;

  potionFollowUpPlans.delete(scopeKey);
  potionFollowUpPlans.set(scopeKey, {
    scopeKey,
    potionNames,
    replaceSlots,
    skipRemaining: true,
    maxSlots: maxSlots!,
    expectedSlotPotions,
    reason,
  });
  while (potionFollowUpPlans.size > MAX_SHOP_PLANS) {
    const oldest = potionFollowUpPlans.keys().next().value;
    if (oldest) potionFollowUpPlans.delete(oldest);
    else break;
  }
}

export function clearLocalPotionFollowUp(runId: number | undefined, state: Sts2GameState): void {
  const scopeKey = buildScopeKey(runId, state);
  if (scopeKey) potionFollowUpPlans.delete(scopeKey);
}

function matchesExpectedPotionName(potion: { id?: string; name?: string } | undefined, targets: string[]): boolean {
  if (!potion || !targets.length) return false;
  const name = String(potion.name ?? '').trim();
  const id = String(potion.id ?? '').trim();
  return targets.some(t => (name && (name === t || name.includes(t))) || (id && id === t));
}

export function consumeLocalPotionFollowUp(opts: {
  decision: string;
  runId?: number;
  state: Sts2GameState;
  candidates: Sts2ChoiceCandidate[];
}): { index: number; reason: string } | null {
  if (opts.decision !== 'potion_reward') return null;
  const scopeKey = buildScopeKey(opts.runId, opts.state);
  if (!scopeKey) return null;
  const plan = potionFollowUpPlans.get(scopeKey);
  if (!plan) return null;

  const potions = opts.state.player?.potions;
  const maxSlots = opts.state.player?.max_potion_slots;
  if (!Array.isArray(potions) || !Number.isSafeInteger(maxSlots) || maxSlots !== plan.maxSlots || potions.length < maxSlots!) {
    potionFollowUpPlans.delete(scopeKey);
    return null;
  }

  // 幂等推进队列头部：若槽位已变为目标药水则弹出，若非原药水也非目标药水说明栏位发生意外变化。
  while (plan.replaceSlots.length > 0) {
    const slot = plan.replaceSlots[0];
    const current = potions.find((p, i) => (p.slot ?? i) === slot);
    const expected = plan.expectedSlotPotions.get(slot);
    if (!current || !expected) {
      potionFollowUpPlans.delete(scopeKey);
      return null;
    }
    const stillOriginal = (expected.id && current.id === expected.id) || (expected.name && current.name === expected.name);
    if (stillOriginal) break;
    if (matchesExpectedPotionName(current, plan.potionNames)) {
      plan.replaceSlots.shift();
      continue;
    }
    potionFollowUpPlans.delete(scopeKey);
    return null;
  }

  const potionItems = (opts.state.rewards?.items ?? []).filter(item => item.type === 'potion');

  if (plan.replaceSlots.length === 0) {
    if (!plan.skipRemaining) {
      potionFollowUpPlans.delete(scopeKey);
      return null;
    }
    const skipCandidate = opts.candidates.find(c => !c.actions?.length);
    if (!skipCandidate) {
      potionFollowUpPlans.delete(scopeKey);
      return null;
    }
    if (plan.potionNames.length > 0) {
      const claimRewardActions = opts.candidates
        .flatMap(c => c.actions ?? [])
        .filter(a => a.action === 'claim_reward' && Number.isSafeInteger(a.index));
      const matchedReward = claimRewardActions.some(a => {
        const reward = potionItems.find(item => item.index === a.index);
        const name = reward?.potion_name ?? reward?.potion?.name ?? '';
        return Boolean(name) && plan.potionNames.some(n => name === n || name.includes(n));
      });
      const matchedSkipLabel = plan.potionNames.some(n => skipCandidate.label.includes(n));
      if (!matchedReward && !matchedSkipLabel) {
        potionFollowUpPlans.delete(scopeKey);
        return null;
      }
    }
    return {
      index: skipCandidate.index,
      reason: `按事件选择时定下的方案保留现有药水：${plan.reason}`,
    };
  }

  const targetSlot = plan.replaceSlots[0];
  const matching = opts.candidates.filter(c => {
    const actions = c.actions ?? [];
    if (actions.length !== 2) return false;
    if (actions[0].action !== 'discard_potion' || actions[0].slot !== targetSlot) return false;
    if (actions[1].action !== 'claim_reward') return false;
    const reward = potionItems.find(item => item.index === actions[1].index) ?? potionItems[0];
    if (!plan.potionNames.length) return true;
    const name = reward?.potion_name ?? reward?.potion?.name ?? '';
    return plan.potionNames.some(n => name === n || c.label.includes(n));
  });
  if (matching.length !== 1) {
    potionFollowUpPlans.delete(scopeKey);
    return null;
  }
  return {
    index: matching[0].index,
    reason: `按事件选择时定下的药水替换方案执行：${plan.reason}`,
  };
}

function extractPredictedPoolNames(
  option: NonNullable<NonNullable<Sts2GameState['event']>['options']>[number] | undefined,
): string[] {
  if (!option) return [];
  const names: string[] = [];
  const push = (v: unknown) => {
    if (typeof v === 'string' && v.trim()) names.push(v.trim());
  };
  if (Array.isArray(option.predicted_structured)) {
    for (const entry of option.predicted_structured as Array<Record<string, unknown>>) {
      if (!entry || typeof entry !== 'object') continue;
      push(entry.CardName);
      push(entry.Name);
      if (entry.Card && typeof entry.Card === 'object') push((entry.Card as Record<string, unknown>).name);
      if (Array.isArray(entry.CardNames)) entry.CardNames.forEach(push);
      if (Array.isArray(entry.Cards)) {
        for (const c of entry.Cards as Array<Record<string, unknown>>) push(c?.name);
      }
      if (Array.isArray(entry.Results)) {
        for (const c of entry.Results as Array<Record<string, unknown>>) push(c?.name);
      }
    }
  }
  const oracle = (option as Record<string, unknown>).followup_oracle as Record<string, unknown> | undefined;
  if (oracle && typeof oracle === 'object' && Array.isArray(oracle.Results)) {
    for (const c of oracle.Results as Array<Record<string, unknown>>) push(c?.name);
  }
  return [...new Set(names)];
}

/**
 * 缓存事件后续计划。
 *
 * 准入不再要求 oracle 预测数据：模型给出明确目标时以模型为准；模型没给时，用选项文字
 * 推断后续页骨架（「获得2次卡牌奖励」→ 2 步卡牌奖励、「变化2张牌」→ 2 步变化），
 * 队列照常跟踪进度。推断出来的步没有目标，不会替模型做选择，只用于提示还有几步。
 */
export function tryStoreLocalEventNextPlan(opts: {
  decision: string;
  runId?: number;
  state: Sts2GameState;
  rawFollowUp: unknown;
  selectedOptionIndex: number;
  /** 保留入参：预测数据现在只影响目标来源，不再是存储前提。 */
  hasOptionPrediction: boolean;
}): boolean {
  if (opts.decision !== 'event' && opts.decision !== 'crystal_sphere') return false;
  const scopeKey = buildScopeKey(opts.runId, opts.state);
  if (!scopeKey) return false;
  const eventId = opts.state.event?.event_id || (opts.decision === 'crystal_sphere' ? 'crystal_sphere' : '');
  if (!eventId) return false;

  const isCrystalSphere = opts.decision === 'crystal_sphere';
  const option = isCrystalSphere
    ? undefined
    : opts.state.event?.options?.find((o, pos) => (o.index ?? pos) === opts.selectedOptionIndex);
  const inferred = isCrystalSphere ? [] : inferEventPlanStepKinds(option as EventOptionLike | undefined);
  const parsed = parseModelFollowUpSteps(opts.rawFollowUp);
  // 模型给了计划但结构非法：直接拒绝，不拿推断兜底，避免把错误计划落库。
  if (parsed.ok === false) return false;

  const isExplicitEventOptionPlan = parsed.ok === true
    && parsed.steps.length > 0
    && parsed.steps.every(step => step.kind === 'event_option');
  const isExplicitCrystalPlan = isCrystalSphere
    && parsed.ok === true
    && parsed.steps.length > 0
    && parsed.steps.every(step => step.kind === 'card_reward' || step.kind === 'treasure_relic');
  // 计划必须有客观信号支撑（预测数据或选项文字推断），或是模型显式给出的同事件多页选项/水晶球奖励预案；
  // event_option 严格绑定当前 eventId 与翻页后的 page_token，不会误命中其他页面。
  if (!opts.hasOptionPrediction && inferred.length === 0 && !isExplicitEventOptionPlan && !isExplicitCrystalPlan) return false;

  const modelSteps = parsed.ok ? parsed.steps : [];
  const steps: LocalEventPlanStep[] = modelSteps.length > 0
    ? modelSteps
    : inferred.map(kind => ({ kind }));
  if (steps.length === 0 || steps.length > MAX_EVENT_PLAN_STEPS) return false;

  const rawReason = opts.rawFollowUp && typeof opts.rawFollowUp === 'object' && !Array.isArray(opts.rawFollowUp)
    ? String((opts.rawFollowUp as Record<string, unknown>).reason ?? '').trim()
    : '';
  const plan: LocalEventNextPlan = {
    scopeKey,
    eventId,
    sourcePageToken: opts.state.event?.page_token ?? '',
    steps,
    totalSteps: steps.length,
    decidedSteps: 0,
    expectedPoolNames: extractPredictedPoolNames(option),
    reason: (rawReason || '按事件选项文字推断的后续步骤').slice(0, 160),
  };
  eventPlanNotices.delete(scopeKey);
  eventNextPlans.set(scopeKey, plan);
  while (eventNextPlans.size > MAX_SHOP_PLANS) {
    const oldest = eventNextPlans.keys().next().value;
    if (oldest) eventNextPlans.delete(oldest);
    else break;
  }
  return true;
}

export function clearLocalEventNextPlan(runId: number | undefined, state: Sts2GameState): void {
  const scopeKey = buildScopeKey(runId, state);
  if (!scopeKey) return;
  eventNextPlans.delete(scopeKey);
  eventPlanNotices.delete(scopeKey);
}

/**
 * 取一次「事件计划失配」提示：该步已交回模型，剩余队列仍会继续执行。
 * 只读一次即清，避免同一提示漏到同层后续决策里。
 */
export function readLocalEventPlanNotice(
  runId: number | undefined,
  state: Sts2GameState,
): LocalEventPlanNotice | null {
  const scopeKey = buildScopeKey(runId, state);
  if (!scopeKey) return null;
  const notice = eventPlanNotices.get(scopeKey);
  if (!notice) return null;
  eventPlanNotices.delete(scopeKey);
  return notice;
}

/**
 * 只读地看一眼事件计划还剩哪些步骤（不清队列）。
 * 用于在上下文里提示「这个事件后面还有几步」，让模型别在中途另起一条新轴；
 * 推断出来的步骤没有具体目标，靠这条提示而不是靠硬约束生效。
 */
export function readLocalEventPlanProgress(
  runId: number | undefined,
  state: Sts2GameState,
): { remainingStepKinds: LocalEventPlanStepKind[]; totalSteps: number; decidedSteps: number } | null {
  const scopeKey = buildScopeKey(runId, state);
  if (!scopeKey) return null;
  const plan = eventNextPlans.get(scopeKey);
  if (!plan || plan.steps.length === 0) return null;
  return {
    remainingStepKinds: plan.steps.map(step => step.kind),
    totalSteps: plan.totalSteps,
    decidedSteps: plan.decidedSteps,
  };
}

/**
 * 事件决策没有产出新计划时的收口：同一事件的多页流程保留剩余队列，
 * 只有换了事件才作废。原先是无条件清空，多页事件会在中间页把后面几步全丢掉。
 */
export function retainLocalEventPlanForEvent(runId: number | undefined, state: Sts2GameState): void {
  const scopeKey = buildScopeKey(runId, state);
  if (!scopeKey) return;
  const plan = eventNextPlans.get(scopeKey);
  if (!plan) return;
  if ((state.event?.event_id ?? '') !== plan.eventId) clearLocalEventNextPlan(runId, state);
}

function extractCandidateCardName(
  decision: 'card_reward' | 'card_select',
  state: Sts2GameState,
  candidate: Sts2ChoiceCandidate,
): string {
  if (decision === 'card_reward') {
    const matched = (state.card_reward?.cards ?? []).find((c, pos) => (c.index ?? pos) === candidate.index);
    if (matched?.name) return matched.name.trim();
  } else {
    const matched = (state.card_select?.cards ?? [])[candidate.index];
    if (matched?.name) return matched.name.trim();
  }
  return candidate.label.split(/[（(：\-]/u)[0]?.trim() ?? candidate.label.trim();
}

function stripUpgradePlus(name: string): string {
  return name.replace(/\++$/u, '').trim();
}

function matchCardCandidatesByName(
  decision: 'card_reward' | 'card_select',
  state: Sts2GameState,
  pool: Sts2ChoiceCandidate[],
  targetName: string,
): Sts2ChoiceCandidate[] {
  const target = targetName.trim();
  if (!target) return [];
  const exact = pool.filter(c => extractCandidateCardName(decision, state, c) === target);
  if (exact.length > 0) return exact;
  if (target.endsWith('+')) return [];
  const baseMatches = pool.filter(c => stripUpgradePlus(extractCandidateCardName(decision, state, c)) === target);
  return baseMatches.length === 1 ? baseMatches : [];
}

/** 消费掉队首步骤后把队列推进到下一步；队列空则整条计划结束。 */
function advanceEventPlanStep(scopeKey: string, plan: LocalEventNextPlan): void {
  plan.decidedSteps += 1;
  plan.steps.shift();
  if (plan.steps.length === 0) eventNextPlans.delete(scopeKey);
}

/**
 * 当前步与预定目标不匹配时：这一步交回模型判断，队列同样推进，
 * 并把「事件原计划 + 剩余目标」留成一次性提示，供当次上下文作为高优约束注入。
 */
function noteEventPlanMiss(scopeKey: string, plan: LocalEventNextPlan, step: LocalEventPlanStep): void {
  if (plan.totalSteps > 1) {
    const remaining = plan.steps.slice(1);
    eventPlanNotices.set(scopeKey, {
      scopeKey,
      plannedGroup: step.targetCards ? step.targetCards.slice() : [],
      remainingGroups: remaining
        .filter(next => next.kind === 'card_reward' || next.kind === 'card_select')
        .map(next => next.targetCards ?? []),
      totalGroups: plan.totalSteps,
      decidedGroups: plan.decidedSteps + 1,
      reason: plan.reason,
      plannedStepKind: step.kind,
      remainingStepKinds: remaining.map(next => next.kind),
    });
  }
  advanceEventPlanStep(scopeKey, plan);
}

/** 决策名到步骤类型的映射；不在表里的决策不参与事件计划消费。 */
const DECISION_STEP_KIND: Record<string, LocalEventPlanStepKind> = {
  card_reward: 'card_reward',
  card_select: 'card_select',
  treasure_relic: 'treasure_relic',
  bundle_select: 'bundle_select',
  card_upgrade: 'card_upgrade',
  card_removal: 'card_removal',
  card_transform: 'card_transform',
  card_enchant: 'card_enchant',
  event: 'event_option',
};

/** 出现这些决策说明已经离开事件房间，同层残留计划直接作废，避免漏到后面的普通奖励页。 */
const LEAVE_EVENT_DECISIONS = new Set(['map_route', 'map_route_plan', 'rest_site', 'shop']);

/** 遗物领取页的候选身份：优先用奖励条目里的真实遗物名。 */
function resolveRelicCandidateName(state: Sts2GameState, candidate: Sts2ChoiceCandidate): string {
  const items = Array.isArray(state.rewards?.items) ? state.rewards!.items! : [];
  const matched = items.find(item => (item.index ?? -1) === candidate.index);
  return (matched?.relic?.name ?? matched?.description ?? candidate.label).trim();
}

function buildEventOptionFallbackText(state: Sts2GameState, candidate: Sts2ChoiceCandidate): string {
  const parts: string[] = [candidate.label];
  const eventOpts = Array.isArray(state.event?.options) ? state.event!.options! : [];
  const opt = eventOpts.find((o, pos) => (o.index ?? pos) === candidate.index);
  if (opt) {
    if (typeof opt.title === 'string') parts.push(opt.title);
    if (typeof opt.description === 'string') parts.push(opt.description);
    if (typeof opt.text === 'string') parts.push(opt.text);
    if (Array.isArray(opt.predicted)) {
      for (const p of opt.predicted) {
        if (typeof p === 'string') parts.push(p);
      }
    }
    const keywords = (opt as unknown as { keywords?: unknown[] }).keywords;
    if (Array.isArray(keywords)) {
      for (const kw of keywords) {
        if (typeof kw === 'string') parts.push(kw);
        else if (kw && typeof kw === 'object' && typeof (kw as Record<string, unknown>).name === 'string') {
          parts.push(String((kw as Record<string, unknown>).name));
        }
      }
    }
  }
  return parts.join('\n');
}

function buildCardCandidateEquivalenceSignature(state: Sts2GameState, candidate: Sts2ChoiceCandidate): string {
  const selectCards = Array.isArray(state.card_select?.cards) ? state.card_select!.cards! : [];
  const card = selectCards[candidate.index] ?? selectCards.find(item => item.index === candidate.index);
  const headName = candidate.label.split(/[（(：\-]/u)[0]?.trim() ?? candidate.label.trim();
  const cardId = (card?.id ?? headName).toUpperCase();
  const cardName = (card?.name ?? headName).trim();
  const isUpgraded = Boolean(card?.is_upgraded) || (card?.upgrades ?? 0) > 0 || /\+$/.test(headName);
  const upgrades = card?.upgrades ?? (isUpgraded ? 1 : 0);
  const enchantments = Array.isArray(card?.enchantments)
    ? card!.enchantments!
        .map(e => `${e.id ?? ''}:${e.localized_name ?? ''}:${e.amount ?? 0}`)
        .sort()
    : [];
  const cardRecord = card as unknown as Record<string, unknown> | undefined;
  const candRecord = candidate as unknown as Record<string, unknown>;
  const cardPredicted = cardRecord?.predicted ?? cardRecord?.predicted_structured ?? null;
  const candPredicted = candRecord.predicted ?? candRecord.predicted_structured ?? null;

  const actions = Array.isArray((state.card_select as { actions?: unknown[] } | undefined)?.actions)
    ? ((state.card_select as { actions?: unknown[] }).actions ?? [])
    : [];
  const matchedAction = actions.find(raw => {
    if (!raw || typeof raw !== 'object') return false;
    const act = raw as Record<string, unknown>;
    return act.TargetIndex === candidate.index
      || (card?.card_instance_id && act.CardInstanceId === card.card_instance_id);
  }) as Record<string, unknown> | undefined;
  const actionPred = matchedAction
    ? {
        id: matchedAction.PredictedReplacementCardId ?? null,
        name: matchedAction.PredictedReplacementCardName ?? null,
        seq: matchedAction.PredictedReplacementSequence ?? null,
        enchant: matchedAction.EnchantId ?? null,
      }
    : null;

  return JSON.stringify({
    label: candidate.label.trim(),
    cardId,
    cardName,
    isUpgraded,
    upgrades,
    enchantments,
    cardPredicted,
    candPredicted,
    actionPred,
  });
}

function resolveSingleTargetStep(
  step: LocalEventPlanStep,
  opts: { state: Sts2GameState; candidates: Sts2ChoiceCandidate[] },
  planReason: string,
): StepResolution {
  if (step.kind === 'event_option') {
    const target = step.targetOption?.trim() ?? '';
    if (!target) return { status: 'untargeted' };
    const exact = opts.candidates.filter(candidate => candidate.label.split(' - ')[0].trim() === target);
    let matched = exact.length > 0
      ? exact
      : opts.candidates.filter(candidate => candidate.label.includes(target));
    if (matched.length === 0) {
      const searchTexts = new Map(
        opts.candidates.map(candidate => [candidate.index, buildEventOptionFallbackText(opts.state, candidate)]),
      );
      if (target.length >= 2) {
        const directFallbackHits = opts.candidates.filter(
          candidate => (searchTexts.get(candidate.index) ?? '').includes(target),
        );
        if (directFallbackHits.length === 1) matched = directFallbackHits;
      }
      if (matched.length === 0) {
        // 多页事件首页面常只知成卡完整效果（如“获得8点格挡。抽3张牌”），后续页仅显示其中子句或关键词
        const clauses = target
          .split(/[。；;，,、/\s]+/u)
          .map(s => s.trim())
          .filter(s => s.length >= 3);
        if (clauses.length > 0) {
          const clauseHits = opts.candidates.filter(candidate => {
            const text = searchTexts.get(candidate.index) ?? candidate.label;
            return clauses.some(clause => text.includes(clause));
          });
          if (clauseHits.length === 1) matched = clauseHits;
        }
      }
    }
    return matched.length === 1
      ? { status: 'hit', choice: { index: matched[0].index, reason: `按事件预案选择「${target}」：${planReason}` } }
      : { status: 'miss' };
  }
  const pool = opts.candidates.filter(candidate => candidate.index >= 0);
  if (step.kind === 'treasure_relic') {
    const targets = step.targetRelics ?? [];
    if (targets.length === 0) {
      return pool.length === 1
        ? { status: 'hit', choice: { index: pool[0].index, reason: `按事件后续步骤领取「${resolveRelicCandidateName(opts.state, pool[0])}」：${step.kind}` } }
        : { status: 'miss' };
    }
    const matched = pool.filter(candidate => {
      const name = resolveRelicCandidateName(opts.state, candidate);
      return targets.some(target => name === target || name.includes(target) || target.includes(name));
    });
    return matched.length === 1
      ? { status: 'hit', choice: { index: matched[0].index, reason: `按事件后续步骤领取「${targets[0]}」` } }
      : { status: 'miss' };
  }
  if (step.kind === 'bundle_select') {
    const target = step.targetBundle?.trim() ?? '';
    if (!target) return pool.length === 1 ? { status: 'hit', choice: { index: pool[0].index, reason: '按事件后续步骤领取唯一卡包' } } : { status: 'miss' };
    let matched = pool.filter(candidate => candidate.label.includes(target));
    if (matched.length === 0) {
      const numMatch = target.match(/^(?:第\s*)?(\d+)\s*(?:包|套组)?$/u)
        ?? target.match(/^(?:卡牌?套组|卡包|牌包|bundle)\s*(\d+)$/iu);
      if (numMatch) {
        const idx = Number(numMatch[1]) - 1;
        if (idx >= 0 && idx < pool.length) matched = [pool[idx]];
      }
    }
    return matched.length === 1
      ? { status: 'hit', choice: { index: matched[0].index, reason: `按事件后续步骤选择卡包「${target}」` } }
      : { status: 'miss' };
  }
  // card_upgrade / card_removal / card_transform / card_enchant：候选是牌组里的牌。
  const target = step.targetCard?.trim() ?? '';
  if (!target) return { status: 'untargeted' };
  const matched = pool.filter(candidate => candidate.label.split(/[（(：\-]/u)[0]?.trim() === target
    || candidate.label.includes(target));
  if (matched.length === 1) {
    return { status: 'hit', choice: { index: matched[0].index, reason: `按事件后续步骤对「${target}」执行${describeEventPlanStepKind(step.kind)}` } };
  }
  if (matched.length > 1) {
    const firstSig = buildCardCandidateEquivalenceSignature(opts.state, matched[0]);
    const allEquivalent = matched.every(candidate => buildCardCandidateEquivalenceSignature(opts.state, candidate) === firstSig);
    if (allEquivalent) {
      return { status: 'hit', choice: { index: matched[0].index, reason: `按事件后续步骤对「${target}」（${matched.length}张完全等价，取首张）执行${describeEventPlanStepKind(step.kind)}` } };
    }
  }
  return { status: 'miss' };
}

/**
 * 按队首步骤给出本页选择。
 *
 * 与 agent-loop 的 `pendingEventFollowUp` 分工（两条路径互斥，不会重复消费同一页）：
 * - 单目标卡牌改造页（升级/移除/变化/附魔）优先由 agent-loop 按 card_instance_id 与合法
 *   ActionId 直接执行，模型根本不会被调用；队列里对应的步会在下一次决策按「页型不符」
 *   自动跳过，因此这里的四类解析是兜底路径（pending 已失效或该页不合法时才会走到）。
 * - 多选页则由本队列直接给出选择，agent-loop 拿到 indices 后清空 pending。
 */
export function consumeLocalEventNextPlan(opts: {
  decision: string;
  runId?: number;
  state: Sts2GameState;
  candidates: Sts2ChoiceCandidate[];
}): { index: number; indices?: number[]; reason: string } | null {
  const scopeKey = buildScopeKey(opts.runId, opts.state);
  if (!scopeKey) return null;
  const plan = eventNextPlans.get(scopeKey);
  if (!plan) return null;

  const kind = DECISION_STEP_KIND[opts.decision];
  if (!kind) {
    if (LEAVE_EVENT_DECISIONS.has(opts.decision)) clearLocalEventNextPlan(opts.runId, opts.state);
    return null;
  }
  if (kind === 'event_option') {
    const eventId = opts.state.event?.event_id ?? '';
    if (eventId !== plan.eventId) {
      clearLocalEventNextPlan(opts.runId, opts.state);
      return null;
    }
    // 还停在规划时那一页，说明这一页还没真正推进。
    if ((opts.state.event?.page_token ?? '') === plan.sourcePageToken) return null;
  }

  // 事件选项页只是流程中的一页，不代表队列里的后续页被跳过：队首不是选项页时原样保留。
  if (kind === 'event_option' && plan.steps[0]?.kind !== 'event_option') return null;

  // 页型与队首不符（例如选项页被游戏直接跳过）：只推进，不打扰模型。
  let guard = plan.totalSteps + 1;
  while (plan.steps.length > 0 && plan.steps[0].kind !== kind && guard-- > 0) {
    advanceEventPlanStep(scopeKey, plan);
  }
  if (plan.steps.length === 0) return null;

  const step = plan.steps[0];
  const resolution = kind === 'card_reward' || kind === 'card_select'
    ? resolveCardStep(step, kind, plan, opts)
    : resolveSingleTargetStep(step, opts, plan.reason);
  if (resolution.status === 'not_applicable') return null;
  if (resolution.status === 'untargeted') {
    advanceEventPlanStep(scopeKey, plan);
    return null;
  }
  if (resolution.status === 'miss') {
    noteEventPlanMiss(scopeKey, plan, step);
    return null;
  }
  if (kind === 'event_option') {
    plan.sourcePageToken = opts.state.event?.page_token ?? plan.sourcePageToken;
  }
  advanceEventPlanStep(scopeKey, plan);
  return resolution.choice;
}

type StepResolution =
  | { status: 'hit'; choice: { index: number; indices?: number[]; reason: string } }
  | { status: 'miss' }
  | { status: 'untargeted' }
  | { status: 'not_applicable' };

/** 卡牌类步骤（单张卡牌奖励 / 多选页）的解析，沿用原有的按名匹配与预测池校验。 */
function resolveCardStep(
  step: LocalEventPlanStep,
  kind: 'card_reward' | 'card_select',
  plan: LocalEventNextPlan,
  opts: { state: Sts2GameState; candidates: Sts2ChoiceCandidate[] },
): StepResolution {
  const plannedGroup = step.targetCards;
  if (!plannedGroup) return { status: 'untargeted' };
  if (kind === 'card_reward') {
    const cardCandidates = opts.candidates.filter(candidate => candidate.index >= 0);
    if (plannedGroup.length === 0) {
      const skip = opts.candidates.find(candidate => candidate.index === -1);
      if (!skip) return { status: 'miss' };
      // 防御多组选牌顺序写反（例如先白卡后金卡）：后续预案想拿的牌若就出现在当前页，不执行盲跳，交回模型核对。
      const futureTargetNames = plan.steps
        .slice(1)
        .filter(s => s !== step && Array.isArray(s.targetCards) && s.targetCards.length > 0)
        .flatMap(s => s.targetCards!);
      if (futureTargetNames.length > 0) {
        const collidesWithFuturePick = cardCandidates.some(candidate => {
          const name = extractCandidateCardName('card_reward', opts.state, candidate);
          return futureTargetNames.some(target => target === name || stripUpgradePlus(target) === stripUpgradePlus(name));
        });
        if (collidesWithFuturePick) return { status: 'miss' };
      }
      if (plan.expectedPoolNames.length > 0) {
        const poolMatched = cardCandidates.some(candidate => {
          const name = extractCandidateCardName('card_reward', opts.state, candidate);
          return plan.expectedPoolNames.some(expected => expected === name || stripUpgradePlus(expected) === stripUpgradePlus(name));
        });
        if (!poolMatched) return { status: 'miss' };
      }
      return { status: 'hit', choice: { index: -1, reason: `按事件预测方案跳过选牌：${plan.reason}` } };
    }
    const matched = matchCardCandidatesByName('card_reward', opts.state, cardCandidates, plannedGroup[0]);
    if (matched.length !== 1) return { status: 'miss' };
    return { status: 'hit', choice: { index: matched[0].index, reason: `按事件预测方案选择「${plannedGroup[0]}」：${plan.reason}` } };
  }

  if (!opts.state.card_select) return { status: 'not_applicable' };
  const selection = opts.state.card_select;
  const min = selection.enchant_selection?.MinSelect ?? selection.min_cards ?? selection.transform_selection?.RequiredCount ?? 1;
  const max = selection.enchant_selection?.MaxSelect ?? selection.max_cards ?? selection.transform_selection?.RequiredCount ?? 1;
  const selected = new Set(getSts2SelectedCardIndexes(selection));

  if (plannedGroup.length === 0) {
    const skip = opts.candidates.find(candidate => candidate.index === -1);
    if (min !== 0 || selection.can_confirm !== true || !skip) return { status: 'miss' };
    return {
      status: 'hit',
      choice: {
        index: -1,
        ...(max > 1 ? { indices: [-1] } : {}),
        reason: `按事件预测方案跳过选牌：${plan.reason}`,
      },
    };
  }

  const available = opts.candidates.filter(candidate => candidate.index >= 0 && !selected.has(candidate.index));
  const used = new Set<number>();
  const matchedIndexes: number[] = [];
  for (const targetName of plannedGroup) {
    const pool = available.filter(candidate => !used.has(candidate.index));
    const matched = matchCardCandidatesByName('card_select', opts.state, pool, targetName);
    if (matched.length !== 1) return { status: 'miss' };
    used.add(matched[0].index);
    matchedIndexes.push(matched[0].index);
  }

  if (max > 1) {
    const totalSelected = selected.size + matchedIndexes.length;
    if (totalSelected < min || totalSelected > max) return { status: 'miss' };
    return {
      status: 'hit',
      choice: {
        index: matchedIndexes[0],
        indices: matchedIndexes,
        reason: `按事件预测方案选择「${plannedGroup.join('、')}」：${plan.reason}`,
      },
    };
  }
  if (matchedIndexes.length !== 1) return { status: 'miss' };
  return {
    status: 'hit',
    choice: { index: matchedIndexes[0], reason: `按事件预测方案选择「${plannedGroup[0]}」：${plan.reason}` },
  };
}

export interface LocalRestSitePlanStep {
  optionId: string;
  optionName: string;
  label: string;
  isSmith: boolean;
}

export interface LocalRestSitePlan {
  scopeKey: string;
  steps: LocalRestSitePlanStep[];
  leaveAtEnd: boolean;
  followUp?: Sts2EventFollowUp;
  reason: string;
}

const MAX_REST_SITE_PLANS = 8;
const MAX_REST_SITE_PLAN_STEPS = 10;
const restSitePlans = new Map<string, LocalRestSitePlan>();

export function isSts2RestSmithOption(option?: { id?: string; name?: string }, label?: string): boolean {
  return String(option?.id ?? '').trim().toUpperCase() === 'SMITH'
    || /锻造|升级|smith/iu.test(`${option?.name ?? ''} ${label ?? ''}`);
}

function buildRestSiteScopeKey(runId: number | undefined, state: Sts2GameState): string {
  const act = state.run?.act ?? state.run?.act_num ?? 0;
  const floor = state.run?.floor ?? state.run?.floor_num ?? 0;
  return `${Number.isSafeInteger(runId) ? runId : 0}:${act}:${floor}`;
}

function findRestSiteOption(state: Sts2GameState, candidateIndex: number) {
  const options = Array.isArray(state.rest_site?.options) ? state.rest_site!.options! : [];
  return options[candidateIndex] ?? options.find((opt, pos) => (opt.index ?? pos) === candidateIndex);
}

/**
 * 校验并缓存持微型帐篷时的营地多步行动顺序（`indices`）。
 * 采用与商店计划相同的幂等游标模式：仅当选完第一步并在新状态中消失后，才推进到下一步，
 * 避免服务端尚未刷新时跳步，同时把锻造 `follow_up` 延迟透传到真正执行锻造的回合。
 */
export function validateAndStoreLocalRestSitePlan(opts: {
  decision: string;
  runId?: number;
  state: Sts2GameState;
  candidates: Sts2ChoiceCandidate[];
  indices: number[];
  reason: string;
  followUp?: Sts2EventFollowUp;
}): { ok: true; stored: boolean } | { ok: false; error: string } {
  const { decision, runId, state, candidates, indices, reason, followUp } = opts;
  if (decision !== 'rest_site' || !hasSts2MiniatureTent(state.player?.relics)) {
    return { ok: false, error: '当前营地未持有微型帐篷，不支持通过 indices 规划多步行动' };
  }
  if (!indices.length || indices.length > MAX_REST_SITE_PLAN_STEPS) {
    return { ok: false, error: `营地 indices 数量须在 1..${MAX_REST_SITE_PLAN_STEPS} 之间` };
  }
  if (new Set(indices).size !== indices.length) {
    return { ok: false, error: '营地 indices 不能包含重复候选序号' };
  }

  const byIndex = new Map(candidates.map(c => [c.index, c]));
  const actionSteps: LocalRestSitePlanStep[] = [];
  let leaveAtEnd = false;

  for (let pos = 0; pos < indices.length; pos++) {
    const idx = indices[pos];
    if (idx === -1) {
      if (pos !== indices.length - 1) {
        return { ok: false, error: '「离开营地（-1）」只能作为营地 indices 的最后一项' };
      }
      if (pos === 0 && !byIndex.has(-1)) {
        return { ok: false, error: '当前营地尚不可直接离开（-1）' };
      }
      leaveAtEnd = true;
      break;
    }
    const candidate = byIndex.get(idx);
    if (!candidate) {
      return { ok: false, error: `营地计划序号 ${idx} 不在合法候选中` };
    }
    const opt = findRestSiteOption(state, idx);
    actionSteps.push({
      optionId: String(opt?.id ?? '').trim().toUpperCase(),
      optionName: String(opt?.name ?? '').trim(),
      label: candidate.label,
      isSmith: isSts2RestSmithOption(opt, candidate.label),
    });
  }

  const scopeKey = buildRestSiteScopeKey(runId, state);
  if (!actionSteps.length || (actionSteps.length === 1 && !leaveAtEnd)) {
    restSitePlans.delete(scopeKey);
    return { ok: true, stored: false };
  }

  const planFollowUp = followUp && actionSteps.some(step => step.isSmith) ? followUp : undefined;
  restSitePlans.delete(scopeKey);
  restSitePlans.set(scopeKey, {
    scopeKey,
    steps: actionSteps,
    leaveAtEnd,
    ...(planFollowUp ? { followUp: planFollowUp } : {}),
    reason,
  });
  while (restSitePlans.size > MAX_REST_SITE_PLANS) {
    const oldest = restSitePlans.keys().next().value;
    if (oldest === undefined) break;
    restSitePlans.delete(oldest);
  }
  return { ok: true, stored: true };
}

/** 按稳定选项身份在刷新后的营地列表中定位下一步行动或末尾离开（-1），命中时无需再次请求模型。 */
export function resolvePendingLocalRestSiteStep(opts: {
  decision: string;
  runId?: number;
  state: Sts2GameState;
  candidates: Sts2ChoiceCandidate[];
}): { index: number; reason: string; followUp?: Sts2EventFollowUp } | null {
  if (opts.decision !== 'rest_site' || !hasSts2MiniatureTent(opts.state.player?.relics)) return null;
  const scopeKey = buildRestSiteScopeKey(opts.runId, opts.state);
  const plan = restSitePlans.get(scopeKey);
  if (!plan) return null;

  const actionCandidates = opts.candidates.filter(c => c.index >= 0);
  const matchStep = (step: LocalRestSitePlanStep): Sts2ChoiceCandidate | undefined => {
    if (step.optionId) {
      const byId = actionCandidates.find(c => {
        const opt = findRestSiteOption(opts.state, c.index);
        return String(opt?.id ?? '').trim().toUpperCase() === step.optionId;
      });
      if (byId) return byId;
    }
    if (step.optionName) {
      const byName = actionCandidates.find(c => {
        const opt = findRestSiteOption(opts.state, c.index);
        return String(opt?.name ?? '').trim() === step.optionName;
      });
      if (byName) return byName;
    }
    return actionCandidates.find(c => c.label === step.label);
  };

  while (plan.steps.length > 0 && !matchStep(plan.steps[0])) {
    plan.steps.shift();
  }

  if (plan.steps.length === 0) {
    restSitePlans.delete(scopeKey);
    if (!plan.leaveAtEnd) return null;
    const leaveCandidate = opts.candidates.find(c => c.index === -1);
    if (!leaveCandidate) return null;
    return {
      index: -1,
      reason: `本次微型帐篷营地计划已全部完成，按计划离开营地。${plan.reason}`,
    };
  }

  const next = plan.steps[0];
  const matched = matchStep(next);
  if (!matched) {
    restSitePlans.delete(scopeKey);
    return null;
  }

  return {
    index: matched.index,
    reason: `按微型帐篷营地计划执行「${next.optionName || next.label}」：${plan.reason}`,
    ...(next.isSmith && plan.followUp ? { followUp: plan.followUp } : {}),
  };
}

/** 按局清理该局缓存的多步内存计划；未传有效 runId 时清空全部计划。 */
export function clearLocalSts2DecisionPlansForRun(runId?: number): void {
  if (!Number.isSafeInteger(runId) || (runId ?? 0) <= 0) {
    resetLocalSts2DecisionPlans();
    return;
  }
  const prefix = `${runId}:`;
  for (const map of [shopPlans, potionFollowUpPlans, eventNextPlans, eventPlanNotices, relicOrderPlans, restSitePlans]) {
    for (const key of map.keys()) {
      if (key.startsWith(prefix)) map.delete(key);
    }
  }
}

/** 仅供测试清理内存计划缓存。 */
export function resetLocalSts2DecisionPlans(): void {
  shopPlans.clear();
  potionFollowUpPlans.clear();
  eventNextPlans.clear();
  eventPlanNotices.clear();
  relicOrderPlans.clear();
  restSitePlans.clear();
}
