/**
 * STS2 核心状态机驱动循环：负责监听游戏状态、执行防抖与屏幕路由、
 * 调度 Evaluator 进行单机自动游玩，或向直播/互动模式发起决策征集，
 * 并向游戏脑日志 (game_brain.log) 写入实时思考记录。
 */
import { isSts2ActionSuccessful, type Sts2Client } from './client.ts';
import { existsSync, writeFileSync } from 'node:fs';
import { readTextFile } from '../compat/util.ts';
import { join } from 'node:path';
import type { Sts2Chronicle } from './chronicle.ts';
import type { Sts2BrainLogger } from './brain-log.ts';
import type { Sts2GameState, Sts2ActionPayload, Sts2ActionResponse, Sts2MapNode, Sts2RewardItem, Sts2CardState } from './types.ts';
import type { Sts2ChoiceCandidate, Sts2CognitiveChoice, Sts2PendingPotionReward, Sts2RouteDecisionContext } from './cognitive-choice.ts';
import { STS2_DEFAULTS, type Sts2SimulationConfig } from './config.ts';
import { STS2_DECISION_REASON_MAX_CHARS } from './decision-scenes.ts';
import { formatSts2DecisionDisplay, formatSts2EventChoiceTitle } from './decision-display.ts';
import {
  isSts2ModelDecisionSource,
  isSts2StoredDecisionSource,
  type Sts2DecisionSource,
  type Sts2StoredDecisionSource,
} from './decision-source.ts';
import { getSts2TransformPlan, isSts2TransformResultCurrent } from './transform-plan.ts';
import { getSts2EventRemovalPlans, getSts2EventRemovalAction, getSts2EventRemovalHpCost, type Sts2EventRemovalPlan } from './event-removal-plan.ts';
import { findMandatorySts2EventOption, isSts2EternalCard } from './routine-removal.ts';
import { evaluateSts2Choices, type Sts2Simulation } from './sim-client.ts';
import type { Sts2AdvisorReport } from './advisor.ts';
import { planCombatHeuristic } from './evaluators/combat-engine.ts';
import { attachStructuredRunSnapshot, generateRunRecap, type RunRecapReport } from './run-recap.ts';
import {
  cleanSts2CardDescription,
  formatEventOptionLabel,
  formatSts2CardCost,
  getSts2Act, getSts2Character, getSts2Floor, getSts2GameMode, getSts2PlayerHp, getSts2RunAscension,
  getSts2SelectedCardIndexes, isSts2CardUpgradable,
  isSts2CombatDefeat, isSts2DreadMode, getSts2CardDisplayName, normalizePotionId, normalizeSts2CardId,
  normalizeSts2RewardPotion,
  translateSts2CardType,
} from './state-utils.ts';
import { resolveSts2CharacterTitle } from './character-names.ts';
import type { Sts2AppliedLearning } from './local-decision.ts';
import { clearLocalSts2DecisionPlansForRun } from './local-shop-plan.ts';
import { randomUUID } from 'node:crypto';
import { localizeSts2Node } from './chat-text.ts';
import { buildSts2TopologyRoutes, classifySts2RouteChange,
  getSts2RouteMapFingerprint,
  type Sts2RoutePlanStep, type Sts2TopologyRoute } from './route-options.ts';
import { hasSts2MiniatureTent, hasSts2RestEntryHealRelic, isRestOptionEnabled, isSts2RestHealLabel, isSts2RestHealWasteful } from './routine-rest.ts';
import { freeTravelBudget, mapRouteFromCurrent, remainingRouteCost, traversalIdentity } from './map-traversal.ts';

const STS2_UNDERSTOOD_ROUTE_VERSION = 103;
/** 卡牌奖励页遗物替代动作的起始序号；-1 留给「跳过卡牌」。 */
const RELIC_ACTION_BASE = -2;
/** 决策日志里的来源标签。 */
const DECISION_SOURCE_LABELS: Readonly<Record<Sts2StoredDecisionSource, string>> = {
  local_model: 'AGENT',
  deterministic: '本地策略',
  route_plan: '路线计划',
  audience: '外部建议',
  neighbor_persona: 'AGENT',
  heuristic_fallback: '本地策略',
};
const ROUTINE_REASON_NOTE = '（采用本地策略）';

/** 按字符而不是 UTF-16 码元截断，避免切出半个汉字。 */
function clipReason(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, Math.max(0, max - 1)).join('')}…`;
}
const strategicInventory = (state: Sts2GameState, includeHpAndGold = true) => JSON.stringify({
  hp: includeHpAndGold ? state.player?.current_hp ?? state.player?.hp : undefined,
  max_hp: state.player?.max_hp, gold: includeHpAndGold ? state.player?.gold : undefined, energy: state.player?.max_energy,
  deck: state.player?.deck, relics: state.player?.relics, potions: state.player?.potions },
  (key, value) => ['state_revision', 'StateRevision'].includes(key) ? undefined : value);
const routeReadiness = (state: Sts2GameState) => strategicInventory(state, false);

const KEY_ROUTE_FORK_TYPES = new Set(['Shop', 'Elite', 'RestSite']);

/** 提取当前遗物列表与诅咒数量，用于判断关键状态是否变化。 */
function routeRelicAndCurseSnapshot(state: Sts2GameState): { relicSignature: string; curseCount: number } {
  const relicSignature = (state.player?.relics ?? [])
    .map(r => String(r.id ?? r.name ?? '').trim())
    .filter(Boolean)
    .sort()
    .join('|');
  const curseCount = (state.player?.deck ?? [])
    .filter(c => /curse|诅咒/iu.test(String(c.type ?? '')))
    .length;
  return { relicSignature, curseCount };
}

/** 仅当多出口存在下一格关键节点类型或后续（商店/精英/营地）构成差异时，才判定为关键分叉。 */
function hasDivergentKeyRouteFork(
  nodes: ReadonlyArray<Sts2MapNode>,
  candidateRoutes: ReadonlyArray<Sts2TopologyRoute>,
): boolean {
  if (nodes.length <= 1) return false;
  const nextTypes = nodes.map(n => n.type ?? n.symbol ?? 'Unknown');
  if (nextTypes.some(t => KEY_ROUTE_FORK_TYPES.has(t)) && new Set(nextTypes).size > 1) {
    return true;
  }
  const profilesByStart = new Map<string, Set<string>>();
  for (const r of candidateRoutes) {
    const first = r.nodes[0];
    if (!first) continue;
    const startKey = `${first.x},${first.y}`;
    let rest = 0, elite = 0, shop = 0;
    for (const step of r.nodes) {
      if (step.type === 'RestSite') rest++;
      else if (step.type === 'Elite') elite++;
      else if (step.type === 'Shop') shop++;
    }
    const set = profilesByStart.get(startKey) ?? new Set<string>();
    set.add(`${rest},${elite},${shop}`);
    profilesByStart.set(startKey, set);
  }
  if (profilesByStart.size <= 1) return false;
  const serialized = [...profilesByStart.values()].map(s => [...s].sort().join('|'));
  return new Set(serialized).size > 1;
}

export interface Sts2RoutePlan {
  runId: number;
  act: number;
  origin: { x: number; y: number };
  mapFingerprint: string;
  nodes: Sts2RoutePlanStep[];
  cursor: number;
  hpAtPlan: number;
  goldAtPlan: number;
  relicCurseAtPlan?: { relicSignature: string; curseCount: number };
  inventoryAtPlan?: string;
  readinessAtPlan?: string;
  combatCountAtPlan?: number;
  traversalAtPlan?: { identity: string; remainingUses: number | null };
  source: Sts2DecisionSource;
  reason: string;
}

interface Sts2PendingMapMove {
  runId: number;
  act: number;
  floor: number;
  origin: { x?: number; y?: number };
  target: { x: number; y: number };
}

interface Sts2PendingEventFollowUp {
  source: 'event' | 'rest_site' | 'shop';
  runSessionId: string;
  gameId: string;
  act: number;
  floor: number;
  eventId?: string;
  pageToken?: string;
  optionIdentity?: string;
  kind: NonNullable<Sts2CognitiveChoice['followUp']>['kind'];
  targetCardInstanceId: string;
  reason: string;
}

interface Sts2PendingEventPredictionContext {
  runSessionId: string;
  gameId: string;
  act: number;
  floor: number;
  eventId: string;
  eventName: string;
  optionText: string;
  predictions: string[];
}

export interface Sts2DecisionCandidate {
  index: number;
  label: string;
  score?: number;
  routeNodes?: Array<{ x: number; y: number }>;
  actions?: Sts2ActionPayload[];
}

export interface Sts2CombatSummary {
  enemies: string[];
  /** 开战时的页面类型（boss / elite / monster），Boss 战必须交代战损，不能按普通小怪带过。 */
  combatType?: string;
  /** 本场战斗是否为玩家阵亡战败。 */
  defeated?: boolean;
  hpBefore?: number;
  hpAfter?: number;
  maxHpAfter?: number;
  /** 战斗前后生命净变化，包含回复，不能当作累计受伤。 */
  netHpChange?: number;
  /** 关底 Boss 序列位置：final_first=双 Boss 第 1 只刚打完，final_last=最终 Boss 已击杀、整局通关。 */
  bossPhase?: 'non_final' | 'final_first' | 'final_last';
  /** 刚打完的是本幕第几只 Boss（1 起）与总数。 */
  bossIndex?: number;
  bossTotal?: number;
  /** 紧接着还要打的 Boss；已通关时不给。 */
  nextBossName?: string;
  /** 这场战斗打了几个回合（取自该场单卡归因，缺失时不给）。 */
  rounds?: number;
  /** 这一场伤害贡献最大的牌（≤3，中文名，按贡献降序）。 */
  topDamageCards?: string[];
  /** 这一场格挡贡献最大的牌（≤2，中文名，按贡献降序）。 */
  topBlockCards?: string[];
}

export interface Sts2DecisionRequest {
  type: string;
  question: string;
  candidates: Sts2DecisionCandidate[];
  recommendedIndex: number;
  reason: string;
  decisionId?: string;
  runId?: number;
  state?: Sts2GameState;
  simulation?: Sts2Simulation;
  fixedFlow?: boolean;
  silent?: boolean;
  routeChange?: { trigger: string };
  combatSummary?: Sts2CombatSummary;
  selectionIndexes?: number[];
}

export interface Sts2DecisionFlowStep {
  label: string;
  executed: boolean;
  reason: string;
  selectionStage?: 'selected' | 'confirmed';
  /** 绑定原决策账本，汇总时核对实际选择并复用同轮表达。 */
  decisionId?: string;
  selectedIndex?: number;
  selectedIndexes?: number[];
  broadcast?: string;
  appliedLearning?: Sts2AppliedLearning;
}

export interface Sts2DecisionOutcome {
  selectedIndex: number;
  reason: string;
  executed: boolean;
  vote?: unknown;
  action?: string;
  selectionStage?: 'selected' | 'confirmed';
  selectedIndexes?: number[];
  shopSteps?: Sts2DecisionFlowStep[];
  flowSteps?: Sts2DecisionFlowStep[];
  broadcast?: string;
  appliedLearning?: Sts2AppliedLearning;
}

interface ShopChoice {
  index: number;
  label: string;
  action: Sts2ActionPayload;
  summary: string;
  purchaseType?: 'relic' | 'card' | 'potion' | 'removal';
  purchaseIndex?: number;
  cost?: number;
}

interface Sts2ActionCandidate extends Sts2ChoiceCandidate {
  actions?: Sts2ActionPayload[];
  followUp?: Sts2CognitiveChoice['followUp'];
  routeNodes?: Array<{ x: number; y: number }>;
}

/** 奖励页满槽药水：暂缓处理并并入同一次 card_reward 决策。 */
interface Sts2PendingRewardPotion extends Sts2PendingPotionReward {
  rewardIndex: number;
  potionKey: string;
  runId: number;
  act: number;
  floor: number;
}

interface Sts2RewardPotionPlan {
  replacements: Array<{ potionKey: string; rewardIndex: number; discardSlot: number; potionName: string }>;
}

export interface Sts2LoopOptions {
  autoPlay?: boolean;
  strategyMode?: 'auto' | 'hybrid' | 'manual';
  pollIntervalMs?: number;
  actionDelayMs?: number;
  combatMode?: 'native' | 'heuristic';
  routePreference?: 'safe' | 'balanced' | 'aggressive';
  brainLogger?: Sts2BrainLogger;
  simulation?: Sts2SimulationConfig;
  restEntryHealPollMs?: number;
  restEntryHealTimeoutMs?: number;
  onChooseOption?: (decision: string, state: Sts2GameState, candidates: Sts2ChoiceCandidate[], simulation?: Sts2Simulation, advisor?: Sts2AdvisorReport, routeContext?: Sts2RouteDecisionContext, signal?: AbortSignal, decisionId?: string, extra?: { pendingPotions?: Sts2PendingPotionReward[] }) => Promise<Sts2CognitiveChoice | null>;
}

export function formatRewardCardLabel(card: Sts2CardState): string {
  const nameWithPlus = getSts2CardDisplayName(card);
  const rawRarity = card.rarity || '普通';
  const rarityLower = String(rawRarity).toLowerCase();
  const rarity = rarityLower === 'common' ? '普通' :
    rarityLower === 'uncommon' ? '罕见' :
    rarityLower === 'rare' ? '稀有' :
    rarityLower === 'basic' ? '基础' :
    rarityLower === 'special' ? '特殊' : rawRarity;

  const costLabel = formatSts2CardCost(card.cost, card.star_cost);
  const hasExtra = Boolean(costLabel) || Boolean(card.type) || Boolean(card.description);
  if (!hasExtra) {
    return `${nameWithPlus} (${rarity})`;
  }

  const details: string[] = [rarity];
  if (costLabel) {
    details.push(costLabel);
  }
  const typeCn = translateSts2CardType(card.type);
  if (typeCn) {
    details.push(typeCn);
  }

  let label = `${nameWithPlus} (${details.join(' ')})`;
  const cleanDesc = cleanSts2CardDescription(card.description);
  if (cleanDesc) {
    label += `：${cleanDesc}`;
  }
  if (label.length > 280) {
    label = label.slice(0, 277) + '...';
  }
  return label;
}

export class Sts2AgentLoop {
  private timer: NodeJS.Timeout | null = null;
  private isTicking: boolean = false;
  private runAuthorized: boolean = false;
  private ownedRun: { seed?: string; runSessionId?: string; character?: string; requestedSeed?: string; runMode?: 'standard'|'custom'|'daily'|'blitz'|'dread' } | null = null;
  private ownershipPending = false;
  private lastFingerprint: string = '';
  private lastFixedEventFingerprint: string = '';
  private inCombat: boolean = false;
  private runId: number = Date.now();
  private runCharacter?: string;
  private readonly runIdentityFile: string;
  private completedRun: boolean = false;
  private terminalFingerprint: string = '';
  private currentRoutePlan: Sts2RoutePlan | null = null;
  private routeReviewEpoch = 0;
  private pendingMapMove: Sts2PendingMapMove | null = null;
  private pendingEventFollowUp: Sts2PendingEventFollowUp | null = null;
  private pendingEventPredictionContext: Sts2PendingEventPredictionContext | null = null;
  private pendingCardRewardClaim: { scope: string; itemKey: string } | null = null;
  private pendingRewardPotions: Sts2PendingRewardPotion[] | null = null;
  private pendingRewardPotionPlan: Sts2RewardPotionPlan | null = null;
  private pendingPotionUse: { slot: number; session: string; potionId: string; countBefore: number; startedAt: number } | null = null;
  private readonly handledCardRewardItems = new Map<string, Set<string>>();
  private readonly unattachedCardRewardDecisions = new Map<string, number>();
  private actionEpoch = 0;
  private understoodChoice: { decision: string; fingerprint: string; id: string; source?: Sts2DecisionSource; broadcast?: string; playbook?: string; appliedLearning?: Sts2AppliedLearning } | null = null;
  private shopEntryIdentity: string | null = null;
  private shopStallTicks = 0;
  private activeChoice: { fingerprint: string; controller: AbortController } | null = null;
  private tickEpoch: number | null = null;
  private readonly simulation: Sts2SimulationConfig;
  private readonly restEntryHealPollMs: number;
  private readonly restEntryHealTimeoutMs: number;
  private settledRestEntryHealKey = '';
  private rewardSimulation: { identity: string; data: Sts2Simulation | null } | null = null;
  private readonly skippedPotionRewards = new Set<string>();

  autoPlay: boolean;
  strategyMode: 'auto' | 'hybrid' | 'manual';
  pollIntervalMs: number;
  actionDelayMs: number;
  combatMode: 'native' | 'heuristic';
  routePreference: 'safe' | 'balanced' | 'aggressive';

  onCombatStarted?: (state: Sts2GameState) => void;
  onCombatEnded?: (state: Sts2GameState) => void | Promise<void>;
  onDecisionNeeded?: (decision: Sts2DecisionRequest, signal?: AbortSignal) => Promise<number | Sts2CognitiveChoice | null> | number | Sts2CognitiveChoice | null | void;
  onDecisionPreview?: (decision: Sts2DecisionRequest, signal: AbortSignal) => Promise<void>;
  onDecisionEarlyResult?: (decision: Sts2DecisionRequest, signal: AbortSignal) => Promise<Sts2CognitiveChoice | null>;
  onDecisionCompleted?: (decision: Sts2DecisionRequest, outcome: Sts2DecisionOutcome) => void | Promise<void>;
  onShopEntered?: (state: Sts2GameState, signal: AbortSignal) => Promise<void>;
  onBeforeDecisionAction?: (request: Sts2DecisionRequest, action: Sts2ActionPayload, signal: AbortSignal) => Promise<void>;
  onCardSelectionReady?: (request: Sts2DecisionRequest) => Promise<void>;
  onMapEntered?: (state: Sts2GameState, signal: AbortSignal) => Promise<void>;
  onBeforeMapMove?: (state: Sts2GameState, signal: AbortSignal) => Promise<void>;
  onRunEnded?: (report: RunRecapReport) => void | Promise<void>;
  onStateObserved?: (state: Sts2GameState | null) => void;
  onBeforeOutOfCombatStep?: (state: Sts2GameState) => Promise<boolean | void>;
  onUsageObserved?: (observation: { runId: number; state: Sts2GameState }) => void | Promise<void>;
  onChooseOption?: (decision: string, state: Sts2GameState, candidates: Sts2ChoiceCandidate[], simulation?: Sts2Simulation, advisor?: Sts2AdvisorReport, routeContext?: Sts2RouteDecisionContext, signal?: AbortSignal, decisionId?: string, extra?: { pendingPotions?: Sts2PendingPotionReward[] }) => Promise<Sts2CognitiveChoice | null>;
  onDecisionRecorded?: (record: {
    decisionId: string;
    runId: number;
    decision: string;
    act: number;
    floor: number;
    state: Sts2GameState;
    candidates: Sts2ChoiceCandidate[];
    selectedIndex: number;
    reason: string;
    decisionSource: Sts2DecisionSource;
    executed: boolean;
    receipt: { status: string; success: boolean; selected_indexes?: number[]; confirmed?: boolean };
  }) => Promise<boolean | void> | boolean | void;

  readonly brainLogger?: Sts2BrainLogger;

  constructor(
    readonly client: Sts2Client,
    readonly chronicle: Sts2Chronicle,
    options: Sts2LoopOptions = {},
  ) {
    this.runIdentityFile = join(chronicle.dataDir, 'sts2_run_identity.json');
    this.restoreRunIdentity();
    this.brainLogger = options.brainLogger;
    this.autoPlay = options.autoPlay ?? true;
    this.strategyMode = options.strategyMode ?? 'auto';
    this.pollIntervalMs = options.pollIntervalMs ?? 500;
    this.actionDelayMs = options.actionDelayMs ?? 600;
    this.combatMode = options.combatMode ?? 'native';
    this.routePreference = options.routePreference ?? STS2_DEFAULTS.routePreference;
    this.simulation = { ...STS2_DEFAULTS.simulation, ...options.simulation };
    this.restEntryHealPollMs = Math.max(1, options.restEntryHealPollMs ?? 250);
    this.restEntryHealTimeoutMs = Math.max(0, options.restEntryHealTimeoutMs ?? 4000);
    if (options.onChooseOption) this.onChooseOption = options.onChooseOption;
  }

  /** 启动状态机轮询定时器。 */
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tickOnce();
    }, this.pollIntervalMs);
  }

  /** 停止状态机轮询。 */
  stop(): void {
    this.activeChoice?.controller.abort();
    this.actionEpoch++;
    this.pendingEventFollowUp = null;
    this.pendingEventPredictionContext = null;
    this.lastFixedEventFingerprint = '';
    this.settledRestEntryHealKey = '';
    clearLocalSts2DecisionPlansForRun(this.getRunId());
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  reset(): void {
    this.activeChoice?.controller.abort();
    this.actionEpoch++;
    this.pendingEventFollowUp = null;
    this.pendingEventPredictionContext = null;
    this.lastFixedEventFingerprint = '';
    this.lastFingerprint = '';
    clearLocalSts2DecisionPlansForRun(this.getRunId());
  }

  setAutoPlay(enabled: boolean): void {
    if (!enabled) {
      this.activeChoice?.controller.abort();
      this.actionEpoch++;
      this.pendingEventFollowUp = null;
      this.pendingEventPredictionContext = null;
      this.lastFixedEventFingerprint = '';
      clearLocalSts2DecisionPlansForRun(this.getRunId());
    }
    this.autoPlay = enabled;
  }

  authorizeRun(state?: Sts2GameState, requestedSeed?: string, runMode?: 'standard'|'custom'|'blitz'|'dread'): void {
    this.runAuthorized = true;
    this.ownershipPending = true;
    if (state && !['menu','unknown'].includes(state.state_type)) this.claimRun(state);
    if (requestedSeed && state?.run_session_id && this.ownedRun?.runSessionId === state.run_session_id
      && requestedSeed === state.run?.seed) {
      this.ownedRun.requestedSeed = requestedSeed;
      this.ownedRun.runMode = state.run?.game_mode ?? 'custom';
      this.saveRunIdentity();
    }
    if(runMode && this.ownedRun && state && !this.isDifferentRun(state)){
      this.ownedRun.runMode=state.run?.game_mode ?? runMode;
      this.saveRunIdentity();
    }
  }

  getRequestedSeed(state: Sts2GameState): string | undefined {
    return this.runAuthorized && !this.completedRun && state.run_session_id
      && this.ownedRun?.runSessionId === state.run_session_id && this.ownedRun.requestedSeed === state.run?.seed
      ? this.ownedRun.requestedSeed : undefined;
  }

  revokeRunAuthorization(): void {
    this.activeChoice?.controller.abort();
    this.actionEpoch++;
    this.runAuthorized = false;
    this.ownershipPending = false;
    this.pendingEventFollowUp = null;
    this.pendingEventPredictionContext = null;
    this.lastFixedEventFingerprint = '';
    clearLocalSts2DecisionPlansForRun(this.getRunId());
  }

  isRunAuthorized(): boolean {
    return this.runAuthorized;
  }

  setStrategyMode(mode: 'auto' | 'hybrid' | 'manual'): void {
    this.strategyMode = mode;
  }

  getRunId(): number {
    return this.runId;
  }

  getRouteReview(state: Sts2GameState) {
    const events = this.chronicle.getRunEvents(this.runId);
    const request = events.slice().reverse().find(event => event.type === 'route_review'
      && event.act === getSts2Act(state) && event.details?.runSessionId === state.run_session_id);
    if (!request) return null;
    const id = String(request.details!.id), goal = String(request.details!.goal);
    const result = events.slice().reverse().find(event => ['route_plan', 'route_replan'].includes(event.type)
      && event.details?.reviewId === id);
    return { id, goal, status: result ? result.details?.routeChanged === true ? 'changed'
      : result.details?.routeChanged === false ? 'unchanged' : 'planned' : 'queued',
      reason: result?.details?.reason ?? '等待下一次地图页面，按实际可达路线复核。' };
  }

  requestRouteReview(state: Sts2GameState, goal: string, conversationId: string) {
    if (!this.autoPlay || !this.runAuthorized || this.completedRun || !state.run_session_id
      || !this.ownedRun || this.ownedRun.runSessionId !== state.run_session_id
      || this.ownedRun.seed !== state.run?.seed || ['menu', 'unknown', 'unavailable', 'game_over', 'victory', 'win'].includes(state.state_type)) {
      throw new Error('当前没有已授权且仍在推进的本局，未修改路线。');
    }
    const pending = this.getRouteReview(state);
    if (pending?.status === 'queued' && pending.goal === goal) return pending;
    const id = randomUUID();
    this.chronicle.recordEvent({ runId: this.runId, timestamp: Date.now(), act: getSts2Act(state), floor: getSts2Floor(state),
      type: 'route_review', summary: '聊天中请求复核本幕路线',
      details: { id, goal, conversationId, runSessionId: state.run_session_id } });
    const stored = this.getRouteReview(state);
    if (stored?.id !== id) throw new Error('路线复核请求未保存，未确认排队。');
    this.routeReviewEpoch++;
    this.lastFingerprint = '';
    if (state.state_type === 'map') this.activeChoice?.controller.abort();
    return stored;
  }

  getPendingDecisionRecords(decisionId?: string): Array<{
    decisionId: string;
    runId: number;
    decision: string;
    act: number;
    floor: number;
    state: Sts2GameState;
    candidates: Sts2ChoiceCandidate[];
    selectedIndex: number;
    reason: string;
    /** 回放历史记录时可能是已停止写入的旧标签。 */
    decisionSource: Sts2StoredDecisionSource;
    executed: true;
    receipt: { status: string; success: true; selected_indexes?: number[]; confirmed?: boolean };
  }> {
    const records: ReturnType<Sts2AgentLoop['getPendingDecisionRecords']> = [];
    for (const event of this.chronicle.pendingDecisionEvents(decisionId)) {
      const details = event.details;
      if (event.type !== 'decision' || details?.executed !== true
        || typeof details.decisionId !== 'string'
        || !isSts2StoredDecisionSource(details.decisionSource)) continue;
      let state: unknown = details.state;
      try {
        if (typeof state === 'string') state = JSON.parse(state);
      } catch {
        continue;
      }
      const receipt = details.receipt && typeof details.receipt === 'object' && !Array.isArray(details.receipt)
        ? details.receipt as Record<string, unknown> : null;
      if (!state || typeof state !== 'object' || Array.isArray(state)
        || !Array.isArray(details.candidates) || !Number.isSafeInteger(details.selectedIndex)
        || typeof details.reason !== 'string' || !receipt || receipt.success !== true) continue;
      records.push({
        decisionId: details.decisionId,
        runId: event.runId,
        decision: String(details.decision || ''),
        act: event.act ?? 0,
        floor: event.floor ?? 0,
        state: state as Sts2GameState,
        candidates: details.candidates as Sts2ChoiceCandidate[],
        selectedIndex: details.selectedIndex as number,
        reason: details.reason,
        decisionSource: details.decisionSource as Sts2StoredDecisionSource,
        executed: true as const,
        receipt: { status: String(receipt.status || ''), success: true as const,
          ...(Array.isArray(receipt.selected_indexes) && receipt.selected_indexes.every(index=>Number.isSafeInteger(index))
            ? { selected_indexes:receipt.selected_indexes as number[], confirmed:receipt.confirmed===true } : {}) },
      });
      if (records.length >= 16) break;
    }
    return records;
  }

  markDecisionMemorySynced(decisionId: string): void {
    const pending = this.getPendingDecisionRecords(decisionId)[0];
    if (!pending) return;
    this.chronicle.recordEvent({
      runId: pending.runId,
      timestamp: Date.now(),
      type: 'decision_sync',
      summary: `决策经验 ${decisionId} 已同步至邻舍`,
      details: { decisionId },
    });
  }

  /** 单次驱动状态机流转。 */
  async tickOnce(): Promise<void> {
    if (this.isTicking) return;
    this.isTicking = true;
    this.tickEpoch = this.actionEpoch;
    try {
      const state = await this.client.getState();
      if (!state) {
        this.onStateObserved?.(null);
        return;
      }

      this.reconcilePendingEventFollowUp(state);
      this.onStateObserved?.(state);
      const st = state.state_type;
      if (!['shop', 'fake_merchant', 'card_select'].includes(st)) this.shopEntryIdentity = null;
      if (!['shop', 'fake_merchant'].includes(st)) this.shopStallTicks = 0;
      if (st !== 'map') this.pendingMapMove = null;
      if (st !== 'card_reward') this.rewardSimulation = null;
      const floor = getSts2Floor(state);
      const terminal = st === 'game_over' || st === 'victory' || st === 'win';
      if (['menu','unknown'].includes(st) || terminal) this.pendingPotionUse = null;
      if (st === 'menu' && this.ownershipPending && this.runAuthorized && this.autoPlay) {
        const fingerprint=this.computeFingerprint(state);
        if (fingerprint!==this.lastFingerprint) {this.lastFingerprint=fingerprint;await this.handleMenu();}
        return;
      }
      if (this.ownershipPending && !['menu','unknown'].includes(st)) this.claimRun(state);
      if (this.ownedRun && this.isDifferentRun(state)) {
        this.revokeRunAuthorization();
        this.ownedRun = null;
        this.inCombat = false;
        this.brainLogger?.clearRunContext?.();
        this.saveRunIdentity();
      }
      if (!this.ownedRun || st === 'menu' || st === 'unknown') {
        const combat = state.combat_in_progress ?? ['monster','elite','boss','combat'].includes(st);
        if (!combat) await this.onBeforeOutOfCombatStep?.(state);
        return;
      }
      if (this.completedRun) {
        if (terminal) this.observeUsage(state);
        return;
      }
      const observedCharacter = getSts2Character(state);
      if (observedCharacter && observedCharacter !== '未知角色'
        && observedCharacter !== this.runCharacter) {
        this.runCharacter = observedCharacter;
        this.saveRunIdentity();
      }
      this.brainLogger?.setRunContext({ runId: this.runId, act: getSts2Act(state), character: this.runCharacter });
      this.observeUsage(state);

      // 战斗状态感知转换
      const isCombatState = typeof state.combat_in_progress === 'boolean' ? state.combat_in_progress
        : ['monster','elite','boss','combat'].includes(st);
      if (isCombatState && !this.inCombat) {
        this.inCombat = true;
        const enemyNames = (state.battle?.enemies ?? []).map((e) => e.name).filter(Boolean);
        const enemies = (state.battle?.enemies ?? []).map((e) => `${e.name}(${e.hp}HP)`).join('、');
        this.chronicle.recordEvent({
          runId: this.runId,
          timestamp: Date.now(),
          act: getSts2Act(state),
          floor,
          type: 'combat_start',
          summary: `开始战斗 (${st}): 遭遇 ${enemies}`,
          ...(enemyNames.length ? { details: { enemies: enemyNames } } : {}),
        });
        this.brainLogger?.logBrain('GAME', floor, 'COMBAT', `遭遇战开始！敌人：${enemies || '未知强敌'}`);
        this.onCombatStarted?.(state);
      } else if (!isCombatState && this.inCombat && st !== 'hand_select') {
        this.inCombat = false;
        const p = state.player;
        const defeated = isSts2CombatDefeat(state);
        this.chronicle.recordEvent({
          runId: this.runId,
          timestamp: Date.now(),
          type: 'combat_end',
          summary: defeated ? '战斗失利' : '战斗胜利',
        });
        this.brainLogger?.logBrain(
          'GAME',
          floor,
          'COMBAT',
          `${defeated ? '战斗失利' : '战斗胜利'}！生命 ${getSts2PlayerHp(p)}/${p?.max_hp} 金币 ${p?.gold}`,
        );
        await this.onCombatEnded?.(state);
      }

      if (terminal) this.pendingPotionUse = null;
      if (!isCombatState && await this.onBeforeOutOfCombatStep?.(state)) {
        const current = await this.client.getState();
        if (!current || this.computeFingerprint(current) !== this.computeFingerprint(state)) return;
      }
      if (this.tickEpoch !== this.actionEpoch || !this.runAuthorized || !this.autoPlay) {
        if (terminal) await this.handleGameOver(state);
        return;
      }

      if (await this.handleOutOfCombatPotionUse(state)) return;
      if (this.tickEpoch !== this.actionEpoch || !this.autoPlay || !this.runAuthorized) return;

      // 防抖检测：状态未改变且非战斗回合中时避免重复执行
      const fp = this.computeFingerprint(state);
      if (fp === this.lastFingerprint && !isCombatState) {
        return;
      }
      this.lastFingerprint = fp;

      // 屏幕路由器
      await this.dispatchScreen(state);
    } catch (error) {
      if (error instanceof Error && error.name !== 'AbortError') {
        if (this.ownedRun) this.brainLogger?.logBrain('ERROR', 0, 'DECISION', error.message);
        this.lastFingerprint = '';
        this.setAutoPlay(false);
      }
      // 取消不会提交旧动作
    } finally {
      this.tickEpoch = null;
      this.isTicking = false;
    }
  }

  observeExternalState(state: Sts2GameState | null): void {
    const pending = this.activeChoice;
    if (pending && (!state || pending.fingerprint !== this.computeFingerprint(state))) {
      pending.controller.abort();
      this.lastFingerprint = '';
    }
  }

  /**
   * 决策预览的默认倾向。营地回血溢出时不要把休息排在最前：预览同时喂给播报与自身投票，
   * 默认指向休息会让「我倾向选休息」在真正做出锻造决定前就发出去。
   */
  private defaultRecommendedIndex(decision: string, state: Sts2GameState, candidates: Sts2ChoiceCandidate[]): number {
    if (decision === 'rest_site' && isSts2RestHealWasteful(state)) {
      const alternative = candidates.find(candidate => !isSts2RestHealLabel(candidate.label));
      if (alternative) return alternative.index;
    }
    return candidates[0]?.index ?? 0;
  }

  private async chooseOption(decision: string, state: Sts2GameState, candidates: Sts2ChoiceCandidate[],
    simulation?: Sts2Simulation, advisor?: Sts2AdvisorReport, routeContext?: Sts2RouteDecisionContext, silent = false,
    extra?: { pendingPotions?: Sts2PendingPotionReward[] }): Promise<Sts2CognitiveChoice | null> {
    if (!this.onChooseOption) {
      throw new Error('未配置游戏理解引擎，自主游玩已暂停。');
    }
    routeContext ??= this.getRemainingPlannedRoute(state);
    const isDread = isSts2DreadMode(state);
    const effectivePreference = isDread
      ? (this.routePreference === 'aggressive' ? 'safe' : this.routePreference)
      : this.routePreference;
    if (['map_route_plan','map_route'].includes(decision)) routeContext = {
      ...routeContext, remainingNodeTypes: routeContext?.remainingNodeTypes ?? [], preference: effectivePreference };
    const decisionId = randomUUID();
    const result = await this.awaitPageDecision(state, async signal => {
      const request = { type: decision === 'boss_relic' ? 'relic_select' : decision,
        state, candidates, question: '', recommendedIndex: this.defaultRecommendedIndex(decision, state, candidates),
        reason: '', runId: this.runId, decisionId, silent };
      const thinking = new AbortController();
      const abort = () => thinking.abort(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      try {
        const preview = this.onDecisionPreview?.(request, signal);
        const thought = this.onChooseOption!(decision, state, candidates, simulation, advisor,
          routeContext, thinking.signal, decisionId, extra)
          .then(choice => ({ choice, audience: false }));
        const early = Promise.resolve(preview).then(async () => {
          const choice = await this.onDecisionEarlyResult?.(request, signal);
          return choice ? { choice, audience: true } : thought;
        });
        const result = await Promise.race([thought, early]);
        await preview;
        if (result.audience) thinking.abort(new DOMException('观众投票已确定选择', 'AbortError'));
        return result.choice;
      } finally { signal.removeEventListener('abort', abort); }
    });
    if (!result) {
      // 单候选页面不构成选择：引擎按契约不接手，交给调用方执行唯一选项。
      if (candidates.length <= 1 && decision !== 'card_reward') return null;
      throw new Error('游戏理解决策不可用，自主游玩已暂停；未采用评分器替代判断。');
    }
    if (!candidates.some(candidate => candidate.index === result.index)) {
      throw new Error('游戏理解决策不可用，自主游玩已暂停；未采用评分器替代判断。');
    }
    this.understoodChoice = {
      decision,
      fingerprint: this.computeFingerprint(state),
      id: decisionId,
      source: result.decisionSource,
      broadcast: result.broadcast,
      ...(result.appliedLearning ? { appliedLearning: result.appliedLearning } : {}),
      ...(result.playbook ? { playbook: result.playbook } : {}),
    };
    return { ...result, decisionId };
  }

  private async awaitPageDecision<T>(state: Sts2GameState, work: (signal: AbortSignal) => T | Promise<T>): Promise<T> {
    const controller = new AbortController();
    const pending = { fingerprint: this.computeFingerprint(state), controller };
    this.activeChoice = pending;
    let abort!: () => void;
    const canceled = new Promise<never>((_resolve, reject) => {
      abort = () => reject(new DOMException('选择页面已改变或游玩已停止', 'AbortError'));
      controller.signal.addEventListener('abort', abort, { once: true });
    });
    try {
      const result = await Promise.race([work(controller.signal), canceled]);
      controller.signal.throwIfAborted();
      return result;
    } finally {
      controller.signal.removeEventListener('abort', abort);
      if (controller.signal.aborted && this.lastFingerprint === pending.fingerprint) this.lastFingerprint = '';
      if (this.activeChoice === pending) this.activeChoice = null;
    }
  }

  private observeUsage(state: Sts2GameState): void {
    try { void Promise.resolve(this.onUsageObserved?.({ runId: this.runId, state })).catch(() => {}); } catch {}
  }

  private getEventFollowUpGameId(state: Sts2GameState): string {
    return state.run?.seed || String(this.runId);
  }

  private reconcilePendingEventFollowUp(state: Sts2GameState): void {
    const pred = this.pendingEventPredictionContext;
    if (pred) {
      const sameRunPred = state.run_session_id === pred.runSessionId
        && this.getEventFollowUpGameId(state) === pred.gameId
        && getSts2Act(state) === pred.act
        && getSts2Floor(state) === pred.floor;
      if (!sameRunPred || (state.state_type !== 'card_select'
        && !(state.state_type === 'event' && state.event?.event_id === pred.eventId))) {
        this.pendingEventPredictionContext = null;
      }
    }
    const pending = this.pendingEventFollowUp;
    if (!pending) return;
    const sameRun = state.run_session_id === pending.runSessionId
      && this.getEventFollowUpGameId(state) === pending.gameId
      && getSts2Act(state) === pending.act
      && getSts2Floor(state) === pending.floor;
    if (!sameRun) {
      this.pendingEventFollowUp = null;
      return;
    }
    if (state.state_type === 'card_select') return;
    if (pending.source === 'rest_site') {
      if (state.state_type !== 'rest_site') this.pendingEventFollowUp = null;
      return;
    }
    if (pending.source === 'shop') {
      if (state.state_type !== 'shop' && state.state_type !== 'fake_merchant') this.pendingEventFollowUp = null;
      return;
    }
    const sameEventPage = state.state_type === 'event'
      && state.event?.event_id === pending.eventId
      && state.event?.page_token === pending.pageToken;
    if (!sameEventPage) this.pendingEventFollowUp = null;
  }

  private extractEventOptionPredictions(option: NonNullable<NonNullable<Sts2GameState['event']>['options']>[number] | undefined): string[] {
    if (!option) return [];
    const results: string[] = [];
    const pushText = (v: unknown) => {
      if (typeof v === 'string' && v.trim()) results.push(v.trim().slice(0, 160));
    };
    if (Array.isArray(option.predicted)) option.predicted.forEach(pushText);
    else pushText(option.predicted);
    if (Array.isArray(option.predicted_structured)) {
      for (const entry of option.predicted_structured as Array<Record<string, unknown>>) {
        if (!entry || typeof entry !== 'object') continue;
        pushText(entry.Text);
        pushText(entry.CardName);
        pushText(entry.RelicName);
        pushText(entry.Name);
        if (entry.Card && typeof entry.Card === 'object') pushText((entry.Card as Record<string, unknown>).name);
        if (Array.isArray(entry.CardNames)) entry.CardNames.forEach(pushText);
        if (Array.isArray(entry.Cards)) {
          for (const c of entry.Cards as Array<Record<string, unknown>>) pushText(c?.name);
        }
        if (Array.isArray(entry.Results)) {
          for (const c of entry.Results as Array<Record<string, unknown>>) pushText(c?.name);
        }
      }
    }
    const oracle = (option as Record<string, unknown>).followup_oracle as Record<string, unknown> | undefined;
    if (oracle && typeof oracle === 'object') {
      if (Array.isArray(oracle.Results)) {
        for (const c of oracle.Results as Array<Record<string, unknown>>) pushText(c?.name);
      }
      if (Array.isArray(oracle.Cards)) {
        for (const c of oracle.Cards as Array<Record<string, unknown>>) pushText(c?.name);
      }
      if (!results.length) {
        try { pushText(JSON.stringify(oracle)); } catch {}
      }
    }
    return [...new Set(results)].slice(0, 10);
  }

  private withEventPredictionContext(state: Sts2GameState): Sts2GameState {
    const ctx = this.pendingEventPredictionContext;
    if (!ctx || state.state_type !== 'card_select'
      || state.run_session_id !== ctx.runSessionId
      || this.getEventFollowUpGameId(state) !== ctx.gameId
      || getSts2Act(state) !== ctx.act
      || getSts2Floor(state) !== ctx.floor) {
      return state;
    }
    return {
      ...state,
      event_prediction_context: {
        event_id: ctx.eventId,
        event_name: ctx.eventName,
        option_text: ctx.optionText,
        predictions: ctx.predictions,
      },
    };
  }

  private computeFingerprint(state: Sts2GameState): string {
    const st = state.state_type;
    const p = state.player;
    const hp = getSts2PlayerHp(p);
    const round = state.battle?.round ?? 0;
    const floor = getSts2Floor(state);
    const cardIds = st === 'card_reward' ? this.cardRewardIdentity(state) : '';
    const eventPage = st === 'event'
      ? JSON.stringify([
        state.event?.event_id,
        state.event?.event_name,
        state.event?.is_ancient,
        state.event?.page_token,
        state.event?.in_dialogue,
        state.event?.dialogue,
        (state.event?.options ?? []).map(option => [
          option.index, option.option_id, option.text_key, option.text, option.title,
          option.description, option.enabled, option.is_locked, option.was_chosen,
        ]),
      ])
      : '';
    const cardSelectionPage = st === 'card_select'
      ? JSON.stringify([
        state.card_select?.screen_type,
        state.card_select?.selection_screen_identity,
        state.card_select?.selection_page_stamp,
        state.card_select?.preview_showing,
        state.card_select?.preview_cards?.map(card => card.id),
        state.card_select?.can_confirm,
        getSts2SelectedCardIndexes(state.card_select),
        state.card_select?.min_cards,
        state.card_select?.max_cards,
        state.card_select?.transform_selection?.RequiredCount,
        state.card_select?.transform_selection?.SelectedCount,
        state.card_select?.enchant_selection?.MinSelect,
        state.card_select?.enchant_selection?.MaxSelect,
        state.card_select?.enchant_selection?.SelectedCount,
        (state.card_select?.cards ?? []).map(card => [
          card.index, card.id, card.card_instance_id, card.is_selected, card.selected,
          card.is_upgraded, card.is_upgradable, card.upgrades,
        ]),
      ])
      : '';
    const rewardsPage = st === 'rewards'
      ? JSON.stringify([
        state.rewards?.can_proceed,
        (state.rewards?.items ?? []).map(item => [
          item.reward_id, item.index, item.type, item.description, item.gold_amount, item.potion_id, item.potion_name,
        ]),
      ])
      : '';
    const treasurePage = st === 'treasure'
      ? JSON.stringify([
        state.treasure?.can_proceed,
        (state.treasure?.relics ?? []).map(relic => [relic.index, relic.id, relic.name]),
      ])
      : '';
    const shop = st === 'fake_merchant' ? state.fake_merchant?.shop : state.shop;
    const shopPage = st === 'shop' || st === 'fake_merchant'
      ? JSON.stringify([
        p?.gold,
        (p?.potions ?? []).map(potion => [potion.slot, potion.id, potion.name]),
        state.fake_merchant?.started_fight,
        shop?.inventory_open,
        shop?.merchant_potion_in_progress,
        shop?.can_proceed,
        shop?.card_removal_cost,
        shop?.items?.map(item => [
          item.index, item.category, item.price, item.is_stocked, item.can_afford, item.on_sale,
          item.card_id, item.card_name, item.relic_id, item.relic_name, item.potion_id, item.potion_name,
          item.card_description,
        ]),
        shop?.cards?.map(item => [item.index, item.type, item.cost, item.enabled, item.card?.id, item.card?.name, item.card?.description]),
        shop?.relics?.map(item => [item.index, item.type, item.cost, item.enabled, item.relic?.id, item.relic?.name]),
        shop?.potions?.map(item => [item.index, item.type, item.cost, item.enabled, item.potion?.id, item.potion?.name]),
      ])
      : '';
    const restSitePage = st === 'rest_site'
      ? JSON.stringify([
        state.rest_site?.can_proceed,
        (state.rest_site?.options ?? []).map(option => [option.index, option.id, option.name, option.enabled]),
      ])
      : '';
    const bundleSelectPage = st === 'bundle_select'
      ? JSON.stringify([
        state.bundle_select?.preview_showing,
        state.bundle_select?.can_confirm,
        state.bundle_select?.bundles?.map(bundle => [bundle.index, bundle.cards?.map(card => card.id)]),
        state.bundle_select?.preview_cards?.map(card => card.id),
      ])
      : '';
    const crystalSpherePage = st === 'crystal_sphere'
      ? JSON.stringify([
        state.crystal_sphere?.tool,
        state.crystal_sphere?.can_use_big_tool,
        state.crystal_sphere?.can_use_small_tool,
        state.crystal_sphere?.divinations_left,
        state.crystal_sphere?.can_proceed,
        state.crystal_sphere?.sequence_prediction?.state_key,
        state.crystal_sphere?.sequence_prediction?.status,
        state.crystal_sphere?.clickable_cells?.map(cell => [cell.x, cell.y, cell.click_preview]),
      ])
      : '';
    const mapPage = st === 'map'
      ? `${state.map?.current_x},${state.map?.current_y}:${state.map?.current_position?.col},${state.map?.current_position?.row}:${(state.map?.next_options ?? []).map(o => `${o.x ?? o.col},${o.y ?? o.row}`).join('|')}`
      : '';
    return `${st}:${floor}:${hp}:${round}:${cardIds}:${eventPage}:${cardSelectionPage}:${rewardsPage}:${treasurePage}:${shopPage}:${restSitePage}:${bundleSelectPage}:${crystalSpherePage}:${mapPage}`;
  }

  private async handleOutOfCombatPotionUse(state: Sts2GameState): Promise<boolean> {
    if (state.combat_in_progress === true) return false;
    if (!['rewards', 'card_reward', 'map', 'rest_site', 'shop', 'fake_merchant', 'treasure', 'event'].includes(state.state_type)) return false;
    const session = state.run_session_id ?? state.run?.seed ?? '';
    const pending = this.pendingPotionUse;
    if (pending?.session === session
      && (state.player?.potions ?? []).filter(potion => potion.id === pending.potionId).length >= pending.countBefore
      && (state.player?.potions ?? []).some((potion, index) =>
      (potion.slot ?? index) === pending.slot && potion.id === pending.potionId)) {
      if (Date.now() - pending.startedAt > 15_000) throw new Error('药水已提交使用，但栏位未更新；停止重复使用，等待核查。');
      return true;
    }
    this.pendingPotionUse = null;
    const usable = (state.player?.potions ?? [])
      .map((potion, index) => ({ potion, slot: potion.slot ?? index }))
      // FRUIT_JUICE 是旧 Mod 已支持的局外合法动作适配，不据此决定是否使用。
      .filter(({ potion }) => potion.can_use_outside_combat !== false && normalizePotionId(potion.id, potion.name) === 'fruit_juice');
    if (!usable.length) return false;
    const item = usable[0];
    this.lastFingerprint = '';
    const result = await this.client.postAction({ action: 'use_potion', slot: item.slot });
    if (!isSts2ActionSuccessful(result)) throw new Error('果汁使用未成功：' + (result.error || result.status));
    this.pendingPotionUse = { slot: item.slot, session, potionId: item.potion.id,
      countBefore: (state.player?.potions ?? []).filter(potion => potion.id === item.potion.id).length, startedAt: Date.now() };
    this.brainLogger?.logBrain('SYSTEM', getSts2Floor(state), 'ACTION', '按实际栏位使用果汁，等待药水栏回执。');

    return true;
  }

  private getTerminalFingerprint(state: Sts2GameState): string {
    return JSON.stringify([
      state.state_type, state.run?.seed, state.run?.character,
      getSts2RunAscension(state.run), getSts2Act(state), getSts2Floor(state),
      state.player?.deck?.map((card) => [card.id, card.upgrades]),
      state.player?.relics?.map((relic) => relic.id),
    ]);
  }

  private restoreRunIdentity(): void {
    try {
      if (!existsSync(this.runIdentityFile)) return;
      const saved = JSON.parse(readTextFile(this.runIdentityFile)) as {
        runId?: number; completed?: boolean; terminalFingerprint?: string; character?: string;
        ownedRun?: { seed?: string; runSessionId?: string; character?: string; requestedSeed?: string; runMode?: 'standard'|'custom'|'daily'|'blitz'|'dread' };
      };
      if (!Number.isSafeInteger(saved.runId) || (saved.runId ?? 0) <= 0) return;
      this.runId = saved.runId!;
      this.completedRun = saved.completed === true;
      this.terminalFingerprint = typeof saved.terminalFingerprint === 'string' ? saved.terminalFingerprint : '';
      this.runCharacter = typeof saved.character === 'string' ? saved.character : undefined;
      if (saved.ownedRun && typeof saved.ownedRun === 'object') this.ownedRun = saved.ownedRun;
    } catch {
      return;
    }
  }

  private saveRunIdentity(): void {
    writeFileSync(this.runIdentityFile, JSON.stringify({
      runId: this.runId,
      completed: this.completedRun,
      terminalFingerprint: this.terminalFingerprint,
      character: this.runCharacter,
      ownedRun: this.ownedRun,
    }), 'utf-8');
  }

  private isDifferentRun(state: Sts2GameState): boolean {
    const observed = { seed:state.run?.seed, runSessionId:state.run_session_id, character:getSts2Character(state) };
    return !!this.ownedRun && (['seed','runSessionId','character'] as const).some(key =>
      this.ownedRun?.[key] && observed[key] && observed[key] !== '未知角色'
      && !(key === 'runSessionId' && this.ownedRun.seed && observed.seed === this.ownedRun.seed)
      && this.ownedRun[key] !== observed[key]);
  }

  /** 归属随对局持久化；暂停不取消已经接过这局的事实，换局必须重新授权。 */
  private claimRun(state: Sts2GameState): void {
    if (this.completedRun && ['game_over','victory','win'].includes(state.state_type)
      && this.terminalFingerprint === this.getTerminalFingerprint(state)) {
      this.ownershipPending = false;
      return;
    }
    const history=this.chronicle.getRunEvents(this.runId);
    const legacyAgentRun=history.some(event=>event.type==='decision' && event.details?.executed===true
      || event.type==='route_plan' && isSts2StoredDecisionSource(event.details?.source));
    if (this.completedRun || this.isDifferentRun(state) || !this.ownedRun && history.length && !legacyAgentRun) {
      this.runId = Math.max(Date.now(), this.runId + 1);
      this.completedRun = false;
      this.terminalFingerprint = '';
      this.runCharacter = undefined;
      this.inCombat = false;
      this.lastFingerprint = '';
      this.currentRoutePlan = null;
      this.pendingMapMove = null;
      this.pendingEventFollowUp = null;
      this.pendingPotionUse = null;
      this.pendingRewardPotions = null;
      this.pendingRewardPotionPlan = null;
      this.settledRestEntryHealKey = '';
    }
    const character = getSts2Character(state);
    const requestedSeed = state.run_session_id && this.ownedRun?.runSessionId === state.run_session_id
      && this.ownedRun.seed === state.run?.seed ? this.ownedRun.requestedSeed : undefined;
    const runMode=state.run?.game_mode ?? (state.run_session_id && state.run_session_id===this.ownedRun?.runSessionId
      && state.run?.seed===this.ownedRun.seed ? this.ownedRun.runMode : undefined);
    this.ownedRun = { seed:state.run?.seed, runSessionId:state.run_session_id,
      character:character && character !== '未知角色' ? character : undefined, ...(requestedSeed ? { requestedSeed } : {}),...(runMode?{runMode}:{}) };
    this.ownershipPending = false;
    this.saveRunIdentity();
    this.brainLogger?.logRunOwnership?.({runId:this.runId,act:getSts2Act(state),character:this.ownedRun.character});
  }

  private async dispatchScreen(state: Sts2GameState): Promise<void> {
    const st = state.state_type;
    if (st !== 'event') {
      this.lastFixedEventFingerprint = '';
    }

    if (st === 'menu') {
      await this.handleMenu();
    } else if (st === 'monster' || st === 'elite' || st === 'boss' || st === 'combat') {
      await this.handleCombat(state);
    } else if (st === 'crystal_sphere') {
      await this.handleCrystalSphere(state);
    } else if (st === 'card_reward') {
      await this.handleCardReward(state);
    } else if (st === 'bundle_select') {
      await this.handleBundleSelect(state);
    } else if (st === 'rewards') {
      await this.handleRewards(state);
    } else if (st === 'map') {
      await this.handleMap(state);
    } else if (st === 'rest_site') {
      await this.handleRestSite(state);
    } else if (st === 'shop') {
      await this.handleShop(state);
    } else if (st === 'fake_merchant') {
      await this.handleShop(state);
    } else if (st === 'treasure') {
      await this.handleTreasure(state);
    } else if (st === 'card_select') {
      await this.handleCardSelect(state);
    } else if (st === 'relic_select') {
      await this.handleRelicSelect(state);
    } else if (st === 'event') {
      await this.handleEvent(state);
    } else if (st === 'overlay') {
      await this.handleOverlay(state);
    } else if (st === 'game_over' || st === 'victory' || st === 'win') {
      await this.handleGameOver(state);
    }
  }

  private async handleMenu(): Promise<void> {
    if (!this.autoPlay) return;
    this.saveRunIdentity();
    this.brainLogger?.logBrain('SYSTEM', 0, 'SYSTEM', '发送开局指令');
    await this.client.postAction({ action: 'menu_select', option: 'standard' });
  }

  /** 关闭结果预览类叠层（如潘多拉魔盒变化结果预览），并在关闭前通知直播流截图；过场动画类只读叠层则静默等待自然结束。 */
  private async handleOverlay(state: Sts2GameState): Promise<void> {
    const overlay = state.overlay;
    const isTransientVfx = typeof overlay?.screen_type === 'string' && /Vfx$/i.test(overlay.screen_type);
    const hasInteractiveButton = overlay?.can_confirm !== undefined || overlay?.can_proceed !== undefined;
    if (isTransientVfx || !hasInteractiveButton) {
      // 进化过场等纯动画叠层没有确认/继续按钮，强行发指令只会失败并误暂停自主游玩，直接重置指纹等动画结束即可。
      this.lastFingerprint = '';
      return;
    }

    const label = overlay?.title || '确认预览';
    const request: Sts2DecisionRequest = {
      type: 'event',
      question: '',
      candidates: [{ index: 0, label }],
      recommendedIndex: 0,
      reason: '确认并关闭预览叠层。',
      fixedFlow: true,
      state,
    };
    await this.onDecisionNeeded?.(request);
    const primaryAction = overlay?.can_confirm === false && overlay?.can_proceed
      ? 'proceed'
      : 'confirm_selection';
    let result = await this.client.postAction({ action: primaryAction });
    if (!isSts2ActionSuccessful(result) && primaryAction === 'confirm_selection') {
      result = await this.client.postAction({ action: 'proceed' });
    }
    this.lastFingerprint = '';
    if (!isSts2ActionSuccessful(result)) {
      this.setAutoPlay(false);
    }
  }

  private async handleCrystalSphere(state: Sts2GameState): Promise<void> {
    const sphere = state.crystal_sphere;
    if (!sphere) return;

    if (sphere.can_proceed) {
      await this.recordChoiceAction(state, 'crystal_sphere', [{ index: 0, label: '继续前进' }], 0,
        '水晶球的占卜次数已用完，点击游戏提供的继续按钮。',
        { action: 'crystal_sphere_proceed' }, '完成水晶球占卜', 'deterministic', undefined, true);
      return;
    }
    if (sphere.divinations_left !== undefined && sphere.divinations_left <= 0) return;

    const prediction = sphere.sequence_prediction;
    const context = JSON.stringify([this.actionEpoch, this.runId, state.run_session_id, state.run?.seed, getSts2Act(state), getSts2Floor(state)]);
    const saved = this.spherePlan;
    if (saved && (saved.context !== context || saved.steps[0]?.expected_state !== prediction?.state_key)) this.spherePlan = null;
    if (this.spherePlan) {
      const plan = this.spherePlan;
      const step = plan.steps[0];
      const candidate = this.sphereStepCandidate(sphere.tool, step, 0, '按已选占卜方案继续');
      const done = await this.recordChoiceAction(state, 'crystal_sphere', [candidate], 0, plan.reason,
        candidate.actions!.at(-1)!, candidate.label, plan.source, undefined, true);
      if (done) plan.steps.shift(); else this.spherePlan = null;
      return;
    }
    if (prediction?.status === 'pending') return;
    if (prediction?.status === 'ready' && prediction.plans?.length) {
      const plans = prediction.plans;
      const candidates = plans.map(plan => this.sphereStepCandidate(sphere.tool, plan.steps[0], plan.index,
        '占卜方案' + (plan.index + 1) + '：' + plan.rewards.map(ref => prediction.reward_sets?.[ref]?.label ?? ref).join('、')));
      const cognitive = candidates.length > 1 ? await this.chooseOption('crystal_sphere', state, candidates) : null;
      const selected = candidates.find(c => c.index === cognitive?.index) ?? candidates[0];
      const done = await this.recordChoiceAction(state, 'crystal_sphere', candidates, selected.index,
        cognitive?.reason ?? '唯一整组占卜结果', selected.actions!.at(-1)!, selected.label,
        cognitive ? 'local_model' : 'deterministic');
      const chosen = plans.find(plan => plan.index === done?.index);
      this.spherePlan = done && chosen && chosen.steps.length > 1 ? { context, steps: chosen.steps.slice(1), reason: done.reason, source: done.decisionSource } : null;
      return;
    }

    const cells = (sphere.clickable_cells ?? []).filter(cell => cell.is_clickable !== false);
    const candidates: Sts2ActionCandidate[] = cells.map((cell, index) => ({ index,
      label: '揭开位置 (' + cell.x + ', ' + cell.y + ')，对应 crystal_sphere.clickable_cells 中的完整预览',
      actions: [{ action: 'crystal_sphere_click_cell', x: cell.x, y: cell.y }],
    }));
    for (const tool of ['big', 'small'] as const) {
      const available = tool === 'big' ? sphere.can_use_big_tool : sphere.can_use_small_tool;
      if (available && sphere.tool !== tool) candidates.push({ index: candidates.length, label: '切换到' + tool + '工具后重新读取可点位置',
        actions: [{ action: 'crystal_sphere_set_tool', tool }] });
    }
    if (!candidates.length) return;
    const cognitive = candidates.length > 1 ? await this.chooseOption('crystal_sphere', state, candidates) : null;
    const selected = candidates.find(candidate => candidate.index === cognitive?.index) || candidates[0];
    await this.recordChoiceAction(state, 'crystal_sphere', candidates, selected.index, cognitive?.reason || '唯一合法水晶球动作',
      selected.actions![0], selected.label, cognitive ? 'local_model' : 'deterministic');
  }

  private spherePlan: { context: string; steps: import('./types.ts').Sts2SpherePlanStep[]; reason: string;
    source: Sts2DecisionSource } | null = null;

  private sphereStepCandidate(currentTool: string | undefined, step: import('./types.ts').Sts2SpherePlanStep, index: number, label: string): Sts2ActionCandidate {
    return { index, label, actions: [
      ...(currentTool !== step.tool ? [{ action: 'crystal_sphere_set_tool', tool: step.tool }] : []),
      { action: 'crystal_sphere_click_cell', x: step.x, y: step.y, expected_sphere_state: step.expected_state, expected_tool: step.tool },
    ] };
  }

  private async handleCombat(state: Sts2GameState): Promise<void> {
    if (this.combatMode === 'native') return;

    // 启发式出牌备用
    const battle = state.battle;
    const player = state.player;
    if (battle && player && battle.is_play_phase) {
      const plan = planCombatHeuristic(battle, player);
      for (const play of plan.plays) {
        await this.client.postAction({
          action: 'play_card',
          card_index: play.cardIndex,
          target_index: play.targetIndex,
        });
      }
      if (plan.shouldEndTurn) {
        await this.client.postAction({ action: 'end_turn' });
      }
    }
  }

  private async handleCardReward(state: Sts2GameState): Promise<void> {
    const cards = state.card_reward?.cards ?? [];
    if (cards.length === 0) return;

    const guard = { identity: this.cardRewardIdentity(state), epoch: this.actionEpoch };
    const floor = getSts2Floor(state);
    const candidates: Sts2ChoiceCandidate[] = cards.map((card, index) => ({
      index: card.index ?? index,
      label: formatRewardCardLabel(card),
      ...(card.description ? { description: card.description } : {}),
      ...(card.id ? { cardIds: [card.id] } : {}),
    }));
    if (state.card_reward?.can_skip !== false) candidates.push({ index: -1, label: '跳过卡牌' });
    // 遗物替代动作（佩尔之翼献祭、浮木重掷）：Mod 枚举的合法项，协议见 README。
    // -1 已给「跳过卡牌」，替代动作从 -2 往下排，避免与卡牌序号相撞。
    const relicAlternatives = (state.card_reward?.relic_generated_actions ?? [])
      .filter(action => action.Legal === true
        && typeof action.ActionType === 'string' && action.ActionType.trim().length > 0
        && typeof action.NodePath === 'string' && action.NodePath.trim().length > 0);
    relicAlternatives.forEach((action, position) => {
      const relicName = (state.player?.relics ?? []).find(relic => relic.id === action.SourceId)?.name;
      candidates.push({
        index: RELIC_ACTION_BASE - position,
        label: `${action.Label || action.ActionType}${relicName ? `（${relicName}）` : ''}`,
      });
    });

    let simulation: Sts2Simulation | null = null;
    const cachedSimulation = this.rewardSimulation?.identity === guard.identity;
    if (this.simulation.enabled) {
      if (this.rewardSimulation?.identity === guard.identity) {
        simulation = this.rewardSimulation.data;
      } else {
        simulation = await evaluateSts2Choices({ ...this.simulation, state, candidates });
        this.rewardSimulation = { identity: guard.identity, data: simulation };
      }
    }
    if (!await this.isCurrentCardReward(guard)) return;
    if (!cachedSimulation && this.simulation.enabled) {
      if (simulation) {
        const comparison = simulation.options.map(option => {
          const label = candidates.find(candidate => candidate.index === option.index)!.label;
          const delta = option.dpt_delta === null ? '基线为零' : `${option.dpt_delta >= 0 ? '+' : ''}${option.dpt_delta.toFixed(1)}%`;
          return `${label}：DPT ${option.dpt.toFixed(2)}（${delta}），停滞 ${(option.hand_clog_rate * 100).toFixed(1)}%，稀释 ${option.dilution_risk ?? '无法评级'}`;
        }).join('；');
        this.brainLogger?.logBrain('SYSTEM', floor, 'SIMULATION',
          `${simulation.seeds}种子 · ${simulation.elapsed_ms}ms · 基线DPT ${simulation.baseline_dpt.toFixed(2)}；${comparison}。仅评估单靶输出。`,
          { details: { simulation } });
      } else {
        this.brainLogger?.logBrain('SYSTEM', floor, 'SIMULATION',
          '推演未取得有效结果，按当前局面继续决策。',
          { details: { status: 'unavailable' } });
      }
    }
    const pendingRewardPotions = this.pendingRewardPotions?.length
      && this.pendingRewardPotions.every(potion => potion.runId === this.runId
        && potion.act === getSts2Act(state) && potion.floor === getSts2Floor(state))
      ? this.pendingRewardPotions
      : null;
    if (!pendingRewardPotions) this.pendingRewardPotions = null;
    const pendingPotionInfos: Sts2PendingPotionReward[] | undefined = pendingRewardPotions?.map(potion => ({
      index: potion.index,
      ...(potion.potion_id ? { potion_id: potion.potion_id } : {}),
      name: potion.name,
      ...(potion.description ? { description: potion.description } : {}),
    }));
    const cognitive = await this.chooseOption('card_reward', state, candidates, simulation ?? undefined,
      undefined, undefined, false,
      pendingPotionInfos?.length ? { pendingPotions: pendingPotionInfos } : undefined);
    const proposedIndex = cognitive?.index ?? 0;
    const pickIndex = candidates.some(candidate => candidate.index === proposedIndex)
      ? proposedIndex : candidates[0].index;
    const chosenCard = cards.find((card, index) => (card.index ?? index) === pickIndex);
    const relicChoice = relicAlternatives.find((_, position) => RELIC_ACTION_BASE - position === pickIndex);
    const reason = cognitive?.reason ?? '唯一合法卡牌';

    this.brainLogger?.logBrain(
      'GAME',
      floor,
      'CARD_REWARD',
      '候选=[' + cards.map((c) => c.name).join('；') + ']; 建议='
        + (relicChoice ? (relicChoice.Label || relicChoice.ActionType) : pickIndex >= 0 ? chosenCard?.name : '跳过'),
    );

    // 单机模式直接执行
    let cardExecuted = false;
    if (relicChoice) {
      const executed = await this.recordChoiceAction(state, 'card_reward', candidates, pickIndex, reason,
        { action: 'card_reward_relic_action', action_type: relicChoice.ActionType, node_path: relicChoice.NodePath },
        `卡牌奖励遗物动作 ${relicChoice.Label || relicChoice.ActionType}`,
        cognitive ? 'local_model' : 'deterministic', guard);
      if (executed) { this.markCardRewardHandled(state); cardExecuted = true; }
    } else if (pickIndex < 0) {
      const executed = await this.recordChoiceAction(state, 'card_reward', candidates, -1, reason,
        { action: 'skip_card_reward' }, '跳过卡牌奖励', cognitive ? 'local_model' : 'deterministic', guard);
      if (executed) { this.markCardRewardHandled(state); cardExecuted = true; }
    } else {
      const chosen = chosenCard!;
      const executed = await this.recordChoiceAction(state, 'card_reward', candidates, pickIndex, reason,
        { action: 'select_card_reward', card_index: pickIndex }, '选择卡牌 ' + chosen.name,
        cognitive ? 'local_model' : 'deterministic', guard);
      if (executed) { this.markCardRewardHandled(state); cardExecuted = true; }
    }
    if (cardExecuted && pendingRewardPotions) {
      this.applyPendingPotionDecision(cognitive, pendingRewardPotions);
    }
  }

  private cardRewardIdentity(state: Sts2GameState): string {
    const character = state.player?.character_id
      ?? state.run?.character_id
      ?? state.run?.character
      ?? state.player?.character;
    const cards = (state.card_reward?.cards ?? []).map(c => [
      c.id,
      c.index,
      c.upgrades ?? (c.is_upgraded ? 1 : 0),
    ]);
    const deck = (state.player?.deck ?? []).map(c => [
      c.id,
      c.upgrades ?? (c.is_upgraded ? 1 : 0),
    ]);
    const relics = (state.player?.relics ?? []).map(r => r.id);
    // 替代动作只取稳定字段：NodePath 每次重绘都变，进了身份会让守卫每帧都判定页面已改变。
    const alternatives = (state.card_reward?.relic_generated_actions ?? [])
      .map(action => [action.ActionType, action.SourceId, action.Legal === true]);
    return JSON.stringify([
      state.state_type,
      state.run?.seed,
      character,
      getSts2Act(state),
      getSts2Floor(state),
      cards,
      state.card_reward?.can_skip,
      alternatives,
      deck,
      relics,
    ]);
  }

  private async isCurrentCardReward(guard: { identity: string; epoch: number }): Promise<boolean> {
    if (!this.autoPlay || !this.runAuthorized || this.actionEpoch !== guard.epoch) {
      this.lastFingerprint = '';
      return false;
    }
    const current = await this.client.getState();
    const valid = this.autoPlay && this.runAuthorized && this.actionEpoch === guard.epoch
      && current !== null && this.cardRewardIdentity(current) === guard.identity;
    if (!valid) this.lastFingerprint = '';
    return valid;
  }

  private async handleBundleSelect(state: Sts2GameState): Promise<void> {
    const selection = state.bundle_select;
    if (!selection) return;

    if (selection.preview_showing) {
      if (!selection.can_confirm) return;
      const result = await this.client.postAction({ action: 'confirm_bundle_selection' });
      if (!isSts2ActionSuccessful(result)) { this.lastFingerprint = ''; this.setAutoPlay(false); }
      return;
    }

    const bundles = selection.bundles ?? [];
    const candidates = bundles.map((bundle, position) => ({
      index: bundle.index ?? position,
      label: `卡牌套组 ${bundle.index + 1}: ${(bundle.cards ?? []).map(card => card.name).join('、')}`,
      cardIds: (bundle.cards ?? []).map(card => card.id).filter(Boolean),
    }));
    if (candidates.length === 0) return;

    const cognitive = await this.chooseOption('bundle_select', state, candidates);
    const cognitiveCandidate = candidates.find(candidate => candidate.index === cognitive?.index);
    const selectedCandidate = cognitiveCandidate ?? candidates[0];
    const reason = cognitiveCandidate ? cognitive!.reason : '选择第一个可用套组。';
    const decisionSource: Sts2DecisionSource = cognitiveCandidate
      ? 'local_model'
      : 'deterministic';

    await this.recordChoiceAction(
      state,
      'bundle_select',
      candidates,
      selectedCandidate.index,
      reason,
      { action: 'select_bundle', index: selectedCandidate.index },
      `预览卡牌套组「${selectedCandidate.label}」`,
      decisionSource,
    );
  }

  private async handleRewards(state: Sts2GameState): Promise<void> {
    const rewards = state.rewards?.items ?? [];
    if (rewards.length === 0) {
      if (state.rewards?.can_proceed) {
        await this.postRewardAction({ action: 'proceed' });
      }
      return;
    }

    const goldIndex = rewards.findIndex(reward => reward.type === 'gold');
    if (goldIndex >= 0) {
      await this.postRewardAction({ action: 'claim_reward', index: rewards[goldIndex].index ?? goldIndex });
      return;
    }
    const relics = rewards.flatMap((reward, position) => reward.type === 'relic'
      ? [{ reward, index: reward.index ?? position }] : []);
    if (relics.length) {
      const orderedWax = relics.length > 1 && state.player?.relics?.some(relic => relic.id === 'TOY_BOX');
      const candidates = relics.map(({ reward, index }) => ({ index,
        label: `${orderedWax ? '先拾取' : '领取'}${reward.relic?.name ?? reward.description ?? '遗物'}${orderedWax ? '，其余遗物仍可领取' : ''}`,
        actions: [{ action: 'claim_reward', index }] as Sts2ActionPayload[] }));
      const choice = orderedWax ? await this.chooseOption('treasure_relic', state, candidates) : null;
      if (orderedWax && !choice) throw new Error('遗物拾取顺序未得到有效选择，自主游玩已暂停。');
      const selected = candidates.find(candidate => candidate.index === choice?.index) ?? candidates[0];
      await this.recordChoiceAction(state, 'treasure_relic', candidates, selected.index,
        choice?.reason ?? '领取掉落遗物，记录实际取得内容。',
        { action: 'claim_reward', index: selected.index }, selected.label,
        choice ? 'local_model' : 'deterministic', undefined, !orderedWax);
      return;
    }

    const maxSlots = state.player?.max_potion_slots;
    const currentPotions = state.player?.potions;
    const potionRewards: Array<{
      reward: Sts2RewardItem;
      position: number;
      potionIndex: number;
      potionKey: string;
      normalized: NonNullable<ReturnType<typeof normalizeSts2RewardPotion>>;
    }> = [];
    for (const [position, reward] of rewards.entries()) {
      if (reward.type !== 'potion') continue;
      const potionIndex = reward.index ?? position;
      const rewardIdentity = (reward as { reward_id?: unknown }).reward_id ?? potionIndex;
      const potionKey = JSON.stringify([this.runId, getSts2Act(state), getSts2Floor(state), rewardIdentity, reward.potion_id, reward.potion_name, reward.description]);
      if (this.skippedPotionRewards.has(potionKey)) continue;
      const normalized = normalizeSts2RewardPotion(reward);
      if (!normalized) {
        this.lastFingerprint = '';
        this.brainLogger?.logBrain('SYSTEM', getSts2Floor(state), 'REWARD', '药水奖励缺失可识别字段，保留奖励页等待回执', {
          details: { rewardIndex: potionIndex, reward },
        });
        return;
      }
      potionRewards.push({ reward, position, potionIndex, potionKey, normalized });
    }

    const cardIndex = rewards.findIndex((r) => r.type === 'card');
    const scope = this.cardRewardScope(state);
    const handledItems = this.handledCardRewardItems.get(scope) ?? new Set<string>();
    const fallbackCount = this.unattachedCardRewardDecisions.get(scope) ?? 0;
    if (fallbackCount > 0 && cardIndex >= 0) {
      handledItems.add(this.cardRewardItemKey(rewards[cardIndex], cardIndex));
      this.handledCardRewardItems.set(scope, handledItems);
      if (fallbackCount === 1) this.unattachedCardRewardDecisions.delete(scope);
      else this.unattachedCardRewardDecisions.set(scope, fallbackCount - 1);
    }

    const nextCardIndex = rewards.findIndex((reward, index) =>
      reward.type === 'card' && !handledItems.has(this.cardRewardItemKey(reward, index)));

    if (potionRewards.length > 0) {
      if (!Number.isSafeInteger(maxSlots) || maxSlots! < 0 || !Array.isArray(currentPotions)) {
        throw new Error('药水槽容量或实际药水列表缺失，无法生成可靠的合法领取动作');
      }
      // 先落实上一次 card_reward 决策中一并确定的药水替换（幂等：按 potionKey 匹配当前奖励页）。
      if (this.pendingRewardPotionPlan) {
        const plan = this.pendingRewardPotionPlan;
        const byKey = new Map(potionRewards.map(item => [item.potionKey, item]));
        const remaining = plan.replacements.filter(item => byKey.has(item.potionKey));
        if (remaining.length === 0) {
          this.pendingRewardPotionPlan = null;
        } else {
          const next = remaining[0]!;
          const target = byKey.get(next.potionKey)!;
          const slotPotion = currentPotions.find((potion, index) => (potion.slot ?? index) === next.discardSlot);
          if (!slotPotion || slotPotion.can_discard === false) {
            // 槽位已变化：放弃全部待决药水，避免误丢其他药水。
            for (const item of potionRewards) this.skippedPotionRewards.add(item.potionKey);
            this.pendingRewardPotionPlan = null;
            return;
          }
          await this.postRewardAction({ action: 'discard_potion', slot: next.discardSlot });
          await this.postRewardAction({ action: 'claim_reward', index: target.potionIndex });
          this.skippedPotionRewards.add(target.potionKey);
          plan.replacements = remaining.slice(1);
          for (const item of potionRewards) {
            if (plan.replacements.some(replacement => replacement.potionKey === item.potionKey)) continue;
            this.skippedPotionRewards.add(item.potionKey);
          }
          if (plan.replacements.length === 0) this.pendingRewardPotionPlan = null;
          return;
        }
      }
      // 空槽仍免费直接领取。
      if (currentPotions.length < maxSlots!) {
        await this.postRewardAction({ action: 'claim_reward', index: potionRewards[0]!.potionIndex });
        return;
      }
      if (nextCardIndex >= 0) {
        // 满槽且同时有卡牌奖励：待决药水并入本次 card_reward 决策，不再逐瓶发起模型调用。
        this.pendingRewardPotions = potionRewards.map((item, index) => ({
          index,
          rewardIndex: item.potionIndex,
          potionKey: item.potionKey,
          ...(item.normalized.id ? { potion_id: item.normalized.id } : {}),
          name: item.normalized.name,
          ...(item.normalized.description ? { description: item.normalized.description } : {}),
          runId: this.runId,
          act: getSts2Act(state),
          floor: getSts2Floor(state),
        }));
        const itemKey = this.cardRewardItemKey(rewards[nextCardIndex], nextCardIndex);
        const executed = await this.postRewardAction({ action: 'claim_reward', index: nextCardIndex });
        this.pendingCardRewardClaim = executed ? { scope, itemKey } : null;
        if (!executed) this.pendingRewardPotions = null;
        return;
      }
      // 只有满槽药水、没有卡牌奖励：整页药水只做一次打包决定（保留全部或替换一瓶）。
      await this.handleBundledPotionRewards(state, potionRewards, currentPotions, maxSlots!);
      return;
    }

    if (nextCardIndex >= 0) {
      const itemKey = this.cardRewardItemKey(rewards[nextCardIndex], nextCardIndex);
      const executed = await this.postRewardAction({ action: 'claim_reward', index: nextCardIndex });
      this.pendingCardRewardClaim = executed ? { scope, itemKey } : null;
      return;
    }

    if (rewards.some(reward => reward.type === 'special_card')) {
      await this.handleSpecialCardRewards(state);
      return;
    }

    if (state.rewards?.can_proceed) {
      const executed = await this.postRewardAction({ action: 'proceed' });
      if (executed) this.clearCardRewardTracking(scope);
    }
  }

  /** 只有满槽药水、没有卡牌奖励时：整页只发起一次模型决策（保留全部或替换一瓶）。 */
  private async handleBundledPotionRewards(
    state: Sts2GameState,
    potionRewards: Array<{
      reward: Sts2RewardItem;
      position: number;
      potionIndex: number;
      potionKey: string;
      normalized: NonNullable<ReturnType<typeof normalizeSts2RewardPotion>>;
    }>,
    currentPotions: Array<{ slot?: number; can_discard?: boolean; name?: string; id?: string }>,
    maxSlots: number,
  ): Promise<void> {
    const floor = getSts2Floor(state);
    const slotCount = currentPotions.length;
    const choices: Sts2ActionCandidate[] = [];
    // 沿用旧单瓶决策的编号口径：替换项按槽位下标编号，保留项为「待决数 × 槽位数 + 1」，
    // 保证直播投票与历史记录对 skip 索引的约定不变；多瓶待决时按药水奖励顺序分段。
    for (const [rewardOrdinal, item] of potionRewards.entries()) {
      for (const [potionIndex, potion] of currentPotions.entries()) {
        if (potion.can_discard === false) continue;
        choices.push({
          index: rewardOrdinal * slotCount + potionIndex,
          label: `丢掉${potion.name}，拿${item.normalized.name}`,
          actions: [{ action: 'discard_potion', slot: potion.slot ?? potionIndex }, { action: 'claim_reward', index: item.potionIndex }],
        });
      }
    }
    const keepIndex = potionRewards.length * slotCount + 1;
    choices.push({
      index: keepIndex,
      label: `保留现有药水，放弃全部待决药水（${potionRewards.map(item => item.normalized.name).join('、')}）`,
      actions: [],
    });
    this.brainLogger?.logBrain('SYSTEM', floor, 'POTION',
      `药水比较 (${currentPotions.length}/${maxSlots})：持有 ${currentPotions.map(potion => potion.name).join('、') || '无'}；待决 ${potionRewards.map(item => item.normalized.name).join('、')}。`,
      { details: { currentPotions, pendingPotions: potionRewards.map(item => item.normalized) } });
    if (choices.length <= 1) {
      for (const item of potionRewards) this.skippedPotionRewards.add(item.potionKey);
      await this.recordChoiceAction(
        state, 'potion_reward', choices, keepIndex,
        '现有药水均不可丢弃，保留现有药水并放弃全部待决药水。',
        { action: 'proceed' }, '跳过全部待决药水', 'deterministic', undefined, true,
      );
      if (state.rewards?.can_proceed) await this.postRewardAction({ action: 'proceed' });
      return;
    }
    const pendingInfo: Sts2PendingPotionReward[] = potionRewards.map((item, index) => ({
      index,
      ...(item.normalized.id ? { potion_id: item.normalized.id } : {}),
      name: item.normalized.name,
      ...(item.normalized.description ? { description: item.normalized.description } : {}),
    }));
    const cognitive = await this.chooseOption('potion_reward', state, choices,
      undefined, undefined, undefined, false, { pendingPotions: pendingInfo });
    const selectedIndex = cognitive && choices.some(choice => choice.index === cognitive.index)
      ? cognitive.index
      : keepIndex;
    const selectedChoice = choices.find(choice => choice.index === selectedIndex) ?? choices[choices.length - 1]!;
    const isKeepAll = selectedIndex === keepIndex;
    const actionPayload = isKeepAll
      ? { action: 'proceed' }
      : (selectedChoice.actions?.[0] ?? { action: 'claim_reward', index: potionRewards[0]!.potionIndex });
    const result = await this.recordChoiceAction(state, 'potion_reward', choices, selectedIndex,
      cognitive?.reason ?? '保留现有药水',
      actionPayload,
      `比较待决药水${potionRewards.map(item => item.normalized.name).join('、')}`,
      cognitive ? 'local_model' : 'deterministic');
    if (result) {
      // 单次打包决定后，其余未替换的待决药水按幂等跳过处理，避免下一轮再次调用模型。
      for (const item of potionRewards) this.skippedPotionRewards.add(item.potionKey);
      if (isKeepAll && state.rewards?.can_proceed) {
        await this.postRewardAction({ action: 'proceed' });
      }
    }
  }

  /** 落实 card_reward 决策里一并给出的药水决定：keep_potions 直接跳过；替换写入奖励页待执行计划。 */
  private applyPendingPotionDecision(
    cognitive: Sts2CognitiveChoice | null,
    pending: Sts2PendingRewardPotion[],
  ): void {
    this.pendingRewardPotions = null;
    if (!cognitive) return;
    if (cognitive.keep_potions === true) {
      for (const potion of pending) this.skippedPotionRewards.add(potion.potionKey);
      return;
    }
    const replacements = cognitive.potion_replacements;
    if (!Array.isArray(replacements)) return;
    const byIndex = new Map(pending.map(item => [item.index, item]));
    const planReplacements: Array<{ potionKey: string; rewardIndex: number; discardSlot: number; potionName: string }> = [];
    for (const replacement of replacements) {
      const target = byIndex.get(replacement.potion_index);
      if (!target) continue;
      planReplacements.push({
        potionKey: target.potionKey,
        rewardIndex: target.rewardIndex,
        discardSlot: replacement.discard_slot,
        potionName: target.name,
      });
    }
    for (const potion of pending) {
      if (planReplacements.some(item => item.potionKey === potion.potionKey)) continue;
      this.skippedPotionRewards.add(potion.potionKey);
    }
    if (planReplacements.length > 0) {
      this.pendingRewardPotionPlan = { replacements: planReplacements };
    }
  }

  private specialCardRewardIdentity(state: Sts2GameState): string {
    return JSON.stringify([this.runId, state.state_type, state.run?.seed, getSts2Act(state), getSts2Floor(state),
      getSts2PlayerHp(state.player), state.player?.gold, state.player?.deck, state.player?.relics, state.rewards],
    (key, value) => key === 'state_revision' ? undefined : value);
  }

  private async handleSpecialCardRewards(state: Sts2GameState): Promise<void> {
    if (!state.rewards?.can_proceed) return;
    const key = state.rewards.items?.find(reward => reward.type === 'special_card' && reward.card?.id === 'LANTERN_KEY');
    if (key) {
      const index = key.index ?? state.rewards.items!.indexOf(key);
      await this.recordChoiceAction(state, 'card_reward', [{ index, label: '领取灯火钥匙', cardIds: ['LANTERN_KEY'] }],
        index, '按约定直接领取灯火钥匙。', { action: 'claim_reward', index }, '领取灯火钥匙',
        'deterministic', undefined, true);
      return;
    }
    const candidates = (state.rewards.items ?? []).flatMap((reward, index) => reward.type === 'special_card'
      ? [{ index: reward.index ?? index, label: [reward.description || '领取特殊卡牌', reward.card?.name, reward.card?.description]
        .filter(Boolean).join('：').slice(0, 300) }] : []);
    candidates.push({ index: -1, label: '放弃剩余特殊卡牌，继续前进' });
    const identity = this.specialCardRewardIdentity(state);
    const epoch = this.actionEpoch;
    let choice: Sts2CognitiveChoice | null | undefined;
    try {
      choice = await this.chooseOption('card_reward', state, candidates);
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') throw error;
      if (!this.onDecisionNeeded) throw error;
      choice = null;
    }
    let selected = choice && candidates.find(candidate => candidate.index === choice!.index);
    if (!selected && this.onDecisionNeeded) {
      choice = { index: candidates[0].index, reason: '评估被偷走的牌是否仍适合当前卡组。' };
      selected = candidates[0];
    }
    if (!selected || !choice?.reason.trim()) {
      throw new Error('特殊卡牌尚未取得有效判断，自主游玩已暂停。');
    }
    if (!this.autoPlay || !this.runAuthorized || this.actionEpoch !== epoch) {
      this.lastFingerprint = '';
      return;
    }
    const current = await this.client.getState();
    if (!this.autoPlay || !this.runAuthorized || this.actionEpoch !== epoch
      || !current || this.specialCardRewardIdentity(current) !== identity) {
      this.lastFingerprint = '';
      return;
    }
    const executed = await this.recordChoiceAction(state, 'card_reward', candidates, selected.index, choice.reason,
      selected.index === -1 ? { action: 'proceed' } : { action: 'claim_reward', index: selected.index },
      selected.index === -1 ? '放弃剩余特殊卡牌' : `领取特殊卡牌：${selected.label}`, 'local_model');
    if (executed) {
      const scope = this.cardRewardScope(state);
      if (executed.index === -1) this.clearCardRewardTracking(scope);
      else this.shiftHandledCardRewards(state, executed.index, scope);
    }
  }

  private shiftHandledCardRewards(state: Sts2GameState, claimedIndex: number, scope: string): void {
    const handled = this.handledCardRewardItems.get(scope);
    if (!handled) return;
    const moves = (state.rewards?.items ?? []).flatMap((reward, position) => {
      const oldIndex = reward.index ?? position;
      const oldKey = this.cardRewardItemKey(reward, position);
      if (reward.reward_id || reward.type !== 'card' || oldIndex <= claimedIndex || !handled.has(oldKey)) return [];
      return [{ oldKey, newKey: this.cardRewardItemKey({ ...reward, index: oldIndex - 1 }, position - 1) }];
    });
    for (const move of moves) handled.delete(move.oldKey);
    for (const move of moves) handled.add(move.newKey);
  }

  private cardRewardScope(state: Sts2GameState): string {
    return JSON.stringify([this.runId, getSts2Act(state), getSts2Floor(state)]);
  }

  private cardRewardItemKey(reward: Sts2RewardItem, index: number): string {
    if (reward.reward_id) return JSON.stringify(['reward_id', reward.reward_id]);
    return JSON.stringify([
      reward.index ?? index,
      reward.type,
      reward.description ?? '',
      reward.amount ?? null,
      reward.potion_id ?? null,
      reward.potion_name ?? null,
      reward.relic?.id ?? null,
    ]);
  }

  private markCardRewardHandled(state: Sts2GameState): void {
    const scope = this.cardRewardScope(state);
    if (this.pendingCardRewardClaim?.scope === scope) {
      const handledItems = this.handledCardRewardItems.get(scope) ?? new Set<string>();
      handledItems.add(this.pendingCardRewardClaim.itemKey);
      this.handledCardRewardItems.set(scope, handledItems);
      this.pendingCardRewardClaim = null;
      return;
    }

    if (this.pendingCardRewardClaim) this.pendingCardRewardClaim = null;
    this.unattachedCardRewardDecisions.set(scope, (this.unattachedCardRewardDecisions.get(scope) ?? 0) + 1);
  }

  private clearCardRewardTracking(scope: string): void {
    this.handledCardRewardItems.delete(scope);
    this.unattachedCardRewardDecisions.delete(scope);
    if (this.pendingCardRewardClaim?.scope === scope) this.pendingCardRewardClaim = null;
  }

  private async postRewardAction(payload: Sts2ActionPayload): Promise<boolean> {
    const result = await this.client.postAction(payload);
    const executed = isSts2ActionSuccessful(result);
    if (!executed) this.lastFingerprint = '';
    return executed;
  }

  private async handleMap(state: Sts2GameState): Promise<void> {
    if (this.onMapEntered) await this.awaitPageDecision(state, signal => this.onMapEntered!(state, signal));
    const map = state.map;
    if (!map) return;

    const floor = getSts2Floor(state);
    const hp = getSts2PlayerHp(state.player, 80);
    const maxHp = state.player?.max_hp ?? 80;
    const hpRatio = maxHp > 0 ? hp / maxHp : 1;
    const currentGold = state.player?.gold ?? 150;
    const currentRunId = this.getRunId();
    const currentAct = getSts2Act(state);
    const reviewEpoch = this.routeReviewEpoch;
    const routeReview = this.getRouteReview(state);
    const pendingReview = routeReview?.status === 'queued' ? routeReview : null;

    const usesPageOptions = (map.next_options?.length ?? 0) > 0;
    const rawNodes = map.nodes ?? [];
    const allNodes = Array.isArray(rawNodes[0])
      ? (rawNodes as Sts2MapNode[][]).flat()
      : rawNodes as Sts2MapNode[];
    const nodes = usesPageOptions ? map.next_options! : allNodes.filter(node => node.is_available);
    if (nodes.length === 0) return;

    const currX = map.current_x ?? map.current_position?.col;
    const currY = map.current_y ?? map.current_position?.row;
    const currentFingerprint = getSts2RouteMapFingerprint(map);
    const traversalAtPlan = { identity: traversalIdentity(map), remainingUses: freeTravelBudget(map) };
    let topologyRoutes: ReturnType<typeof buildSts2TopologyRoutes> | undefined;
    const routes = () => topologyRoutes ??= buildSts2TopologyRoutes(map, {
      act: currentAct,
      gold: state.player?.gold,
      dread: isSts2DreadMode(state),
    });
    let combatCount: number | undefined;
    const observedCombats = () => combatCount ??= this.chronicle?.getRunEvents(currentRunId)
      .filter(event => event.type === 'combat_end').length ?? 0;
    const mapAction = (node: Sts2MapNode, position: number): Sts2ActionPayload => usesPageOptions
      ? { action: 'choose_map_node', index: node.index ?? position,
        ...(map.traversal ? { expected_col: node.x ?? node.col ?? 0, expected_row: node.y ?? node.row ?? 0 } : {}) }
      : { action: 'choose_map_node', node_x: node.x ?? node.col ?? 0, node_y: node.y ?? node.row ?? 0 };

    if (this.pendingMapMove) {
      const pending = this.pendingMapMove;
      const locationChanged = (currX !== undefined && pending.origin.x !== undefined && currX !== pending.origin.x) ||
        (currY !== undefined && pending.origin.y !== undefined && currY !== pending.origin.y);
      const reachedTarget = currX === pending.target.x && currY === pending.target.y;
      const runAdvanced = pending.runId !== currentRunId || pending.act !== currentAct || pending.floor !== floor;
      if (!locationChanged && !reachedTarget && !runAdvanced) return;
      this.pendingMapMove = null;
    }

    // 唯一先古入口尚未结算奖励与生命变化；进房后用真实状态规划后续分支。
    if (nodes.length === 1 && nodes[0].type === 'Ancient') {
      const target = nodes[0], position = 0;
      const action: Sts2ActionPayload = usesPageOptions
        ? { action: 'choose_map_node', index: target.index ?? position }
        : { action: 'choose_map_node', node_x: target.x ?? target.col ?? 0, node_y: target.y ?? target.row ?? 0 };
      const reason = '先进入唯一可达的先古之民；完成当前流程后，再按实际生命、牌组与遗物规划路线。';
      const executed = await this.recordChoiceAction(state, 'map_route', [{ index:0,label:'进入先古之民',actions:[action] }],
        0,reason,action,'进入先古之民，整幕路线待结算后规划','deterministic',undefined,true);
      if (!executed) return;
      this.currentRoutePlan = null;
      this.pendingMapMove = { runId:currentRunId,act:currentAct,floor,origin:{x:currX,y:currY},
        target:{x:target.x ?? target.col ?? 0,y:target.y ?? target.row ?? 0} };
      return;
    }

    // 尝试从内存或流水中恢复当前计划
    let plan = this.currentRoutePlan;
    if (plan && (plan.runId !== currentRunId || plan.act !== currentAct)) {
      plan = null;
      this.currentRoutePlan = null;
    }

    let shouldReplan = pendingReview !== null;
    let replanReason = pendingReview ? '聊天中已请求重新比较本幕路线' : '';
    let previousRouteNodes = plan?.nodes;

    if (!plan && this.chronicle) {
      const pastEvents = this.chronicle.getRunEvents(currentRunId);
      const planEvent = pastEvents.slice().reverse().find(
        (e) => (e.type === 'route_plan' || e.type === 'route_replan') && e.act === currentAct
      );
      if (planEvent && planEvent.details) {
        const d = planEvent.details as any;
        if (Array.isArray(d.nodes)) previousRouteNodes = d.nodes;
        if (d.mapFingerprint === currentFingerprint && Array.isArray(d.nodes) && d.nodes.length > 0) {
          if (d.plannerVersion === STS2_UNDERSTOOD_ROUTE_VERSION) {
            let restoredCursor = 0;
            if (currX !== undefined && currY !== undefined) {
              const stepIdx = d.nodes.findIndex((n: Sts2RoutePlanStep) => n.x === currX && n.y === currY);
              if (stepIdx >= 0) {
                restoredCursor = stepIdx + 1;
              }
            }
            const nextStep = d.nodes[restoredCursor];
            const isStepAvailable = nextStep && nodes.some(
              (an) => (an.x ?? an.col ?? 0) === nextStep.x && (an.y ?? an.row ?? 0) === nextStep.y
            );
            if (isStepAvailable) {
              this.currentRoutePlan = {
                runId: currentRunId,
                act: currentAct,
                origin: { x: currX ?? 0, y: currY ?? 0 },
                mapFingerprint: currentFingerprint,
                nodes: d.nodes,
                cursor: restoredCursor,
                hpAtPlan: d.hpAtPlan ?? hpRatio,
                goldAtPlan: d.goldAtPlan ?? currentGold,
                relicCurseAtPlan: d.relicCurseAtPlan,
                inventoryAtPlan: d.inventoryAtPlan,
                readinessAtPlan: d.readinessAtPlan,
                combatCountAtPlan: d.combatCountAtPlan,
                traversalAtPlan: d.traversalAtPlan,
                source: d.source ?? 'route_plan',
                reason: d.reason ?? '从记录恢复整幕路线计划',
              };
              plan = this.currentRoutePlan;
            }
          } else {
            shouldReplan = true;
            replanReason = '路线规划版本已更新';
          }
        }
      }
    }

    // 已有计划或复核目标遇到唯一出口时，先走到真正有选择的岔路；不更新规划时的资源基线。
    if (nodes.length === 1 && (plan || pendingReview || previousRouteNodes?.length)) {
      if (plan) {
        const reached = plan.nodes.findIndex(node => node.x === currX && node.y === currY);
        if (reached >= plan.cursor) plan.cursor = reached + 1;
      }
      const target = nodes[0], action = mapAction(target, 0);
      const executed = await this.recordChoiceAction(state, 'map_route', [{ index: 0,
        label: localizeSts2Node(target.type ?? target.symbol ?? '路线'), actions: [action] }], 0,
        '唯一合法出口，直接前进；路线复核保留到岔路口。', action, '沿唯一出口前进',
        plan ? 'route_plan' : 'deterministic', undefined, true);
      if (executed) this.pendingMapMove = { runId: currentRunId, act: currentAct, floor,
        origin: { x: currX, y: currY }, target: { x: target.x ?? target.col ?? 0, y: target.y ?? target.row ?? 0 } };
      return;
    }

    // 检查路线有效性与重规划触发条件
    if (plan) {
      if (plan.mapFingerprint !== currentFingerprint) {
        shouldReplan = true;
        replanReason = '地图拓扑结构变化';
      } else {
        const currentTarget = plan.nodes[plan.cursor];
        if (currentTarget && currX !== undefined && currY !== undefined &&
            currentTarget.x === currX && currentTarget.y === currY) {
          plan.cursor++;
        }

        const nextStep = plan.nodes[plan.cursor];
        if (!nextStep) {
          shouldReplan = true;
          replanReason = '预定路线计划已执行完毕';
        } else {
          const isAvailable = nodes.some(
            (n) => (n.x ?? n.col ?? 0) === nextStep.x && (n.y ?? n.row ?? 0) === nextStep.y
          );
          if (!isAvailable) {
            shouldReplan = true;
            replanReason = '下一计划节点不可达或偏离预定路线';
          } else {
            // 路线仍可执行；资源变化只在会改变精英/恢复机会的岔路交给模型复核。
            const remaining = plan.nodes.slice(plan.cursor);
            const spent = plan.nodes.slice(0, plan.cursor).reduce((sum, node) => sum + (node.free_travel_cost ?? 0), 0);
            const expectedUses = plan.traversalAtPlan?.remainingUses;
            const routeCost = map.traversal ? remainingRouteCost(map, remaining) : 0;
            const budget = freeTravelBudget(map);
            if ((plan.traversalAtPlan && plan.traversalAtPlan.identity !== traversalAtPlan.identity)
              || (plan.traversalAtPlan && (expectedUses === null ? budget !== null : budget !== expectedUses! - spent))
              || routeCost === null || (budget !== null && routeCost > budget)
              || (budget === null && routeCost > 1)) {
              shouldReplan = true;
              replanReason = '地图通行能力或剩余次数与计划不符，重新比较合法路线';
            } else if (nodes.length > 1) {
              const isDread = isSts2DreadMode(state);
              const safetyThreshold = isDread ? 0.55 : 0.4;
              const hasThreat = remaining.some(node => node.type === 'Elite' || node.type === 'Boss');
              const crossedThreshold = plan.hpAtPlan >= safetyThreshold && hpRatio < safetyThreshold;
              const droppedFurther = hpRatio < safetyThreshold && hpRatio <= plan.hpAtPlan - 0.15;
              if (hasThreat && (crossedThreshold || droppedFurther)) {
                shouldReplan = true;
                replanReason = crossedThreshold
                  ? `真实生命降至 ${hp}/${maxHp} (${Math.round(hpRatio * 100)}%)，结合后续节点与近期战损评估是否需要调整路线`
                  : `真实生命较上次规划继续大幅下跌(${Math.round(plan.hpAtPlan * 100)}%→${Math.round(hpRatio * 100)}%)，结合后续节点与近期战损评估是否需要调整路线`;
              }
              if (!shouldReplan && hasDivergentKeyRouteFork(nodes, routes())) {
                const candidateRoutes = routes();
                const remainingShops = remaining.filter(n => n.type === 'Shop').length;
                const remainingFirstShopIdx = remaining.findIndex(n => n.type === 'Shop');
                const goldDelta = currentGold - plan.goldAtPlan;
                const canPivotToBetterShop = candidateRoutes.some(r => {
                  if (r.shopCount > remainingShops) return true;
                  if (r.shopCount > 0) {
                    const candFirstShopIdx = r.nodes.findIndex(n => n.type === 'Shop');
                    return candFirstShopIdx >= 0 && (remainingFirstShopIdx < 0 || candFirstShopIdx < remainingFirstShopIdx);
                  }
                  return false;
                });
                if (goldDelta >= 100 && currentGold >= 150 && canPivotToBetterShop) {
                  shouldReplan = true;
                  replanReason = `金币增至 ${currentGold}（较规划时 +${goldDelta}），评估是否改道前往商店`;
                } else if (plan.relicCurseAtPlan) {
                  const curSnap = routeRelicAndCurseSnapshot(state);
                  if (curSnap.relicSignature !== plan.relicCurseAtPlan.relicSignature) {
                    shouldReplan = true;
                    replanReason = '遗物发生变化，在关键分叉评估是否调整路线';
                  } else if (curSnap.curseCount > plan.relicCurseAtPlan.curseCount) {
                    shouldReplan = true;
                    replanReason = '新增诅咒牌，在关键分叉评估是否调整路线';
                  }
                }
                if (!shouldReplan
                  && remaining[0]?.type === 'Elite'
                  && nodes.some(n => (n.type ?? '').toLowerCase() === 'elite')
                  && nodes.some(n => (n.type ?? '').toLowerCase() !== 'elite')
                  && plan.goldAtPlan - currentGold >= 80) {
                  shouldReplan = true;
                  replanReason = `消费后（金币 ${plan.goldAtPlan}→${currentGold}）面临精英与非精英分叉，重新核对是否接战精英`;
                }
              }
            }
          }
        }
      }
    }

    // 需要规划或重规划整幕路线
    if (!plan || shouldReplan) {
      const candidates = routes();


      if (candidates.length > 0) {
        const isReplan = plan !== null || shouldReplan;
        const previousPosition = previousRouteNodes?.findIndex(node => node.x === currX && node.y === currY) ?? -1;
        const oldRemaining = previousRouteNodes?.slice(previousPosition >= 0 ? previousPosition + 1 : plan?.cursor ?? 0);
        const cognitiveCandidates = candidates.map((c) => {
          const relation = isReplan && oldRemaining?.length ? classifySts2RouteChange(oldRemaining, c.nodes) : null;
          const marker = relation === 'identical'
            ? ' [当前原路线：与原剩余路线完全一致]'
            : relation === 'equivalent_key_nodes'
              ? ' [与原路线等价：下一步及精英/营地/商店关键节点完全一致，仅普通或未知格顺序微调]'
              : '';
          return {
            index: c.index,
            label: `${c.summary}${marker}`,
            route_nodes: c.nodes,
            ...(c.nodes[0] ? { route_start: { x: c.nodes[0].x, y: c.nodes[0].y, type: c.nodes[0].type } } : {}),
          };
        });

        const routeContext: Sts2RouteDecisionContext | undefined = pendingReview || plan ? {
          remainingNodeTypes: plan?.nodes.slice(plan.cursor).map(node => node.type) ?? [],
          ...(pendingReview ? { review: { id: pendingReview.id, goal: pendingReview.goal, source: 'chat' as const, scope: 'current_act' as const } } : {}),
          ...(plan ? { reassessment: { reason: `${replanReason}（仅在关键精英/营地/商店无实质更优方案时保持[当前原路线]，勿切换等价微调路线；若跨线或改道能明显增火堆/提上限/提容错则果断改线）`, hp_ratio_at_plan: plan.hpAtPlan,
            inventory_changed: plan.readinessAtPlan === undefined ? null : plan.readinessAtPlan !== routeReadiness(state),
            ...(plan.combatCountAtPlan !== undefined ? {new_combat_observations: observedCombats() > plan.combatCountAtPlan} : {}) } } : {}),
        } : undefined;
        const cognitive = cognitiveCandidates.length > 1 ? await this.chooseOption('map_route_plan', state, cognitiveCandidates, undefined, undefined, routeContext, isReplan) : null;
        if (reviewEpoch !== this.routeReviewEpoch) { this.lastFingerprint = ''; return; }
        const validCandidate = candidates.find((c) => c.index === cognitive?.index);
        let chosenCandidate = validCandidate ?? candidates[0];
        let source: Sts2RoutePlan['source'] = validCandidate
          ? 'local_model'
          : 'deterministic';
        let reason = validCandidate
          ? (cognitive?.reason || chosenCandidate.summary)
          : pendingReview ? `当前只有一条可达路线，按实际连通性继续；请求的目标为：${pendingReview.goal}`
          : `全图路径规划首选: ${chosenCandidate.summary}`;

        // 整幕路线与首个节点共用一次直播选择；后续沿已确定路线推进。
        const routeActions = candidates.map(candidate => {
          const first = candidate.nodes[0];
          const position = nodes.findIndex(node => (node.x ?? node.col ?? 0) === first?.x && (node.y ?? node.row ?? 0) === first?.y);
          if (position < 0) return null;
          const target = nodes[position];
          const action = mapAction(target, position);
          return { index: candidate.index, label: candidate.overview, actions: [action], routeNodes: candidate.nodes };
        }).filter((candidate): candidate is NonNullable<typeof candidate> => candidate !== null);
        const initial = routeActions.find(candidate => candidate.index === chosenCandidate.index);
        if (!initial) { this.lastFingerprint = ''; return; }
        const changed = isReplan && Boolean(oldRemaining?.length)
          && classifySts2RouteChange(oldRemaining, chosenCandidate.nodes) === 'substantive_change';
        const executed = await this.recordChoiceAction(state, 'map_route_plan', routeActions, chosenCandidate.index,
          reason, initial.actions[0], `确定整幕路线并进入首个节点：${chosenCandidate.summary}`, source, undefined, isReplan, undefined,
          changed ? { trigger: replanReason } : undefined);
        if (!executed) return;
        chosenCandidate = candidates.find(candidate => candidate.index === executed.index)!;
        reason = executed.reason;
        source = executed.decisionSource;
        const actualRouteChanged = oldRemaining?.length
          ? classifySts2RouteChange(oldRemaining, chosenCandidate.nodes) === 'substantive_change'
          : null;

        this.currentRoutePlan = {
          runId: currentRunId,
          act: currentAct,
          origin: { x: currX ?? 0, y: currY ?? 0 },
          mapFingerprint: currentFingerprint,
          nodes: chosenCandidate.nodes,
          cursor: 0,
          hpAtPlan: hpRatio,
          goldAtPlan: currentGold,
          relicCurseAtPlan: routeRelicAndCurseSnapshot(state),
          inventoryAtPlan: strategicInventory(state),
          readinessAtPlan: routeReadiness(state),
          combatCountAtPlan: observedCombats(),
          traversalAtPlan,
          source,
          reason,
        };
        plan = this.currentRoutePlan;

        this.chronicle?.recordEvent({
          runId: currentRunId,
          timestamp: Date.now(),
          floor,
          act: currentAct,
          type: isReplan ? 'route_replan' : 'route_plan',
          summary: `${isReplan ? '重构' : '生成'}整幕路线计划: ${chosenCandidate.nodes.length}节点`,
          details: {
            mapFingerprint: currentFingerprint,
            plannerVersion: STS2_UNDERSTOOD_ROUTE_VERSION,
            traversalAtPlan,
            nodes: chosenCandidate.nodes,
            source,
            reason,
            hpAtPlan: hpRatio,
            goldAtPlan: currentGold,
            relicCurseAtPlan: routeRelicAndCurseSnapshot(state),
            inventoryAtPlan: strategicInventory(state),
            readinessAtPlan: routeReadiness(state),
            combatCountAtPlan: observedCombats(),
            routeSummary: cognitiveCandidates.find(candidate => candidate.index === chosenCandidate.index)!.label,
            candidateSummaries: candidates.map(candidate => ({
              index: candidate.index,
              score: candidate.score,
              summary: candidate.summary,
              shopCount: candidate.shopCount,
              goldAtShop: candidate.goldAtShop,
              projectedHp: candidate.projectedHp,
              projectedMinHp: candidate.projectedMinHp,
            })),
            planningContext: {
              currentHp: hp,
              maxHp,
              gold: currentGold,
              hasUpgradeableCard: state.player?.deck?.some(card => !card.is_upgraded) ?? false,
            },
            candidateSource: 'map_topology',
            replanReason: isReplan ? replanReason : undefined,
            ...(pendingReview ? { reviewId: pendingReview.id, reviewGoal: pendingReview.goal, routeChanged: actualRouteChanged } : {}),
          },
        });
        this.pendingMapMove = { runId: currentRunId, act: currentAct, floor,
          origin: { x: currX, y: currY }, target: { x: chosenCandidate.nodes[0].x, y: chosenCandidate.nodes[0].y } };
        return;
      }
    }

    // 沿计划执行下一节点
    if (plan && plan.cursor < plan.nodes.length) {
      const targetStep = plan.nodes[plan.cursor];
      const matchIndex = nodes.findIndex((n) => {
        const nx = n.x ?? n.col ?? 0;
        const ny = n.y ?? n.row ?? 0;
        return nx === targetStep.x && ny === targetStep.y;
      });

      if (matchIndex >= 0) {
        if (reviewEpoch !== this.routeReviewEpoch) { this.lastFingerprint = ''; return; }
        const targetNode = nodes[matchIndex];
        const chosenIndex = usesPageOptions ? (targetNode.index ?? matchIndex) : matchIndex;
        const x = targetNode.x ?? targetNode.col ?? 0;
        const y = targetNode.y ?? targetNode.row ?? 0;

        const executed = await this.recordChoiceAction(
          state,
          'map_route',
          nodes.map((node, pos) => ({
            index: usesPageOptions ? (node.index ?? pos) : pos,
            label: localizeSts2Node(node.type ?? node.symbol ?? '路线'),
            actions: [mapAction(node, pos)],
          })),
          chosenIndex,
          `依据路线计划[${plan.cursor + 1}/${plan.nodes.length}]前往 (${x}, ${y}) ${localizeSts2Node(targetStep.type)}。`,
          mapAction(targetNode, matchIndex),
          `前往地图节点 (${x}, ${y})`,
          plan.source,
        );
        if (executed) {
          const actual = nodes.find((node, pos) => (usesPageOptions ? node.index ?? pos : pos) === executed.index)!;
          if (executed.index !== chosenIndex) this.currentRoutePlan = null;
          this.pendingMapMove = {
            runId: currentRunId,
            act: currentAct,
            floor,
            origin: { x: currX, y: currY },
            target: { x: actual.x ?? actual.col ?? 0, y: actual.y ?? actual.row ?? 0 },
          };
        }
        return;
      }
    }

    // 兜底：无法生成完整计划或无法匹配时的逐节点选择
    const candidates = nodes.map((node, position) => ({
      index: usesPageOptions ? (node.index ?? position) : position,
      label: `(${node.col ?? node.x ?? '?'}, ${node.row ?? node.y ?? '?'}) ${localizeSts2Node(node.type ?? node.symbol ?? '路线')}`,
      route_start: {
        x: node.x ?? node.col ?? 0,
        y: node.y ?? node.row ?? 0,
        type: node.type ?? node.symbol ?? 'Unknown',
      },
      actions: [usesPageOptions ? { action: 'choose_map_node', index: node.index ?? position }
        : { action: 'choose_map_node', node_x: node.x ?? node.col ?? 0, node_y: node.y ?? node.row ?? 0 }] as Sts2ActionPayload[],
    }));
    const cognitive = nodes.length === 1 ? null : await this.chooseOption('map_route', state, candidates);
    const cognitiveCandidate = candidates.find(candidate => candidate.index === cognitive?.index);
    const chosenIndex = nodes.length === 1 ? candidates[0].index : cognitiveCandidate?.index ?? candidates[0].index;
    const chosenPosition = candidates.findIndex(candidate => candidate.index === chosenIndex);
    const chosenNode = nodes[chosenPosition];
    if (!chosenNode) return;
    const reason = nodes.length === 1
      ? '唯一合法可达节点，直接进入'
      : cognitiveCandidate ? cognitive!.reason : '唯一合法可达节点';

    const x = chosenNode.x ?? chosenNode.col ?? 0;
    const y = chosenNode.y ?? chosenNode.row ?? 0;
    const executed = await this.recordChoiceAction(state, 'map_route', candidates, chosenIndex, reason,
      usesPageOptions
        ? { action: 'choose_map_node', index: chosenIndex }
        : { action: 'choose_map_node', node_x: x, node_y: y },
      `前往地图节点 (${x}, ${y})`, nodes.length === 1 ? 'deterministic' : cognitiveCandidate ? 'local_model' : 'route_plan');
    if (executed) {
      const actual = nodes[candidates.findIndex(candidate => candidate.index === executed.index)];
      this.pendingMapMove = {
        runId: currentRunId,
        act: currentAct,
        floor,
        origin: { x: currX, y: currY },
        target: { x: actual.x ?? actual.col ?? 0, y: actual.y ?? actual.row ?? 0 },
      };
    }
  }

  private async waitForRestSiteEntryHeal(state: Sts2GameState): Promise<Sts2GameState | null> {
    if (!hasSts2RestEntryHealRelic(state.player?.relics)) return state;
    const initialHp = getSts2PlayerHp(state.player, -1);
    const maxHp = state.player?.max_hp;
    if (initialHp < 0 || typeof maxHp !== 'number' || maxHp <= 0 || initialHp >= maxHp) return state;
    const deck = state.player?.deck;
    if (Array.isArray(deck) && deck.length < 5) return state;

    const healKey = `${state.run_session_id ?? this.runId}:${getSts2Act(state)}:${getSts2Floor(state)}`;
    if (this.settledRestEntryHealKey === healKey) return state;
    this.settledRestEntryHealKey = healKey;

    if (this.restEntryHealTimeoutMs <= 0) return state;
    const deadline = Date.now() + this.restEntryHealTimeoutMs;
    let latest = state;
    while (Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, this.restEntryHealPollMs));
      if (this.tickEpoch !== this.actionEpoch || !this.autoPlay || !this.runAuthorized) return null;
      const refreshed = await this.client.getState();
      if (!refreshed || refreshed.state_type !== 'rest_site') {
        this.lastFingerprint = '';
        return null;
      }
      latest = refreshed;
      if (getSts2PlayerHp(refreshed.player, -1) > initialHp) {
        this.lastFingerprint = this.computeFingerprint(refreshed);
        this.onStateObserved?.(refreshed);
        return refreshed;
      }
    }
    this.lastFingerprint = this.computeFingerprint(latest);
    return latest;
  }

  private async handleRestSite(state: Sts2GameState): Promise<void> {
    const restSite = state.rest_site;
    const options = restSite?.options ?? [];
    if (options.length === 0) {
      if (restSite?.can_proceed) {
        const result = await this.client.postAction({ action: 'proceed' });
        if (!isSts2ActionSuccessful(result)) this.lastFingerprint = '';
      }
      return;
    }

    const settled = await this.waitForRestSiteEntryHeal(state);
    if (!settled) return;
    state = settled;

    const hasTent = hasSts2MiniatureTent(state.player?.relics);
    // 迷你帐篷会保留其余选项，选完一个还要继续做剩下的，直到选项清空再离开。
    let current = state;
    let lastSelected: { index?: number; id: string } | null = null;
    // 帐篷最多把所有营地选项做一遍；上限只用于防止页面不刷新时的死循环。
    const maxTentRounds = hasTent ? 10 : 1;
    for (let round = 0; round < maxTentRounds; round++) {
      if (round > 0) {
        if (this.tickEpoch !== this.actionEpoch || !this.autoPlay || !this.runAuthorized) return;
        const refreshed = await this.client.getState();
        if (!refreshed || refreshed.state_type !== 'rest_site') return;
        const remaining = refreshed.rest_site?.options ?? [];
        if (remaining.length === 0) return;
        // 上一次选择还没从列表里消失，说明服务端尚未刷新；重置指纹留给下一次轮询继续，避免防抖拦截卡死。
        if (lastSelected && remaining.some(option => option.id === lastSelected!.id
          && (option.index ?? null) === (lastSelected!.index ?? null))) {
          this.lastFingerprint = '';
          return;
        }
        current = refreshed;
      }
      const roundState = current;
      const roundOptions = roundState.rest_site?.options ?? [];
      if (roundOptions.length === 0) return;

      const floor = getSts2Floor(roundState);
      const routeContext = this.getRemainingPlannedRoute(roundState);
      // 不裁剪营地候选：回血是否值得由模型按遗物、药水与后续路线判断；可随时离开时提供 -1 离开选项。
      const enabledOptions = roundOptions.filter(isRestOptionEnabled);
      if (enabledOptions.length === 0) return;
      const canLeaveRest = roundState.rest_site?.can_proceed === true;
      const candidates: Sts2ChoiceCandidate[] = enabledOptions.map(option => ({
        index: roundOptions.indexOf(option),
        label: option.name || option.id,
      }));
      if (canLeaveRest) {
        candidates.push({ index: -1, label: '离开营地（跳过剩余营地行动）' });
      }

      // 仅在不可跳过且只有唯一可用选项时直接执行；若已可随时离开，始终交由模型决定做还是直接离开。
      if (!canLeaveRest && candidates.length === 1) {
        const only = roundOptions[candidates[0].index];
        const done = await this.recordChoiceAction(roundState, 'rest_site', candidates, candidates[0].index, '营地唯一可用选项',
          { action: 'choose_rest_option', index: only.index ?? candidates[0].index },
          '营地选择 ' + (only.name || only.id), 'deterministic');
        if (!done) return;
        lastSelected = { index: only.index, id: only.id };
        if (!hasTent) return;
        continue;
      }

      // 多选项或可随时离开的营地一律交给模型：回血、强化、克隆与直接离开的机会成本由模型判断。
      const cognitive = await this.chooseOption('rest_site', roundState, candidates, undefined, undefined, routeContext);
      const cognitiveCandidate = candidates.find(candidate => candidate.index === cognitive?.index);
      if (cognitiveCandidate?.index === -1) {
        await this.recordChoiceAction(roundState, 'rest_site', candidates, -1,
          cognitive!.reason || '放弃剩余营地行动，直接离开营地。',
          { action: 'proceed' }, '离开营地', 'local_model');
        return;
      }
      const isRiskyRestOption = (opt: { id: string; name?: string }) =>
        /^(CLONE|COOK)$/iu.test(opt.id) || /克隆|烹饪/u.test(opt.name ?? '');
      if (!cognitiveCandidate && canLeaveRest && enabledOptions.every(isRiskyRestOption)) {
        await this.recordChoiceAction(roundState, 'rest_site', candidates, -1,
          '剩余营地行动具潜在副作用，安全离开营地。',
          { action: 'proceed' }, '离开营地', 'deterministic');
        return;
      }
      const selected = cognitiveCandidate
        ? roundOptions[cognitiveCandidate.index]
        : enabledOptions[0];
      if (!selected || !isRestOptionEnabled(selected)) return;
      const reason = cognitiveCandidate ? cognitive!.reason : '唯一合法营地选项';
      const executed = await this.recordChoiceAction(roundState, 'rest_site', candidates, roundOptions.indexOf(selected), reason,
        { action: 'choose_rest_option', index: selected.index ?? roundOptions.indexOf(selected) }, '营地选择 ' + (selected.name || selected.id),
        cognitiveCandidate ? 'local_model' : 'deterministic');
      if (!executed) return;
      const restFollowUp = cognitiveCandidate ? cognitive?.followUp : undefined;
      const runSessionId = roundState.run_session_id;
      const targetExists = Boolean(restFollowUp?.kind === 'card_upgrade'
        && roundState.player?.deck?.some(card => card.card_instance_id === restFollowUp.target_card_instance_id));
      if (restFollowUp && targetExists && runSessionId && !isSts2RestHealLabel(selected.name || selected.id)
        && restFollowUp.reason.trim() && restFollowUp.reason.length <= 160) {
        this.pendingEventFollowUp = {
          source: 'rest_site',
          runSessionId,
          gameId: this.getEventFollowUpGameId(roundState),
          act: getSts2Act(roundState),
          floor,
          kind: restFollowUp.kind,
          targetCardInstanceId: restFollowUp.target_card_instance_id,
          reason: restFollowUp.reason.trim(),
        };
      }
      lastSelected = { index: selected.index, id: selected.id };
      if (!hasTent) return;
    }
  }
  private async handleShop(state: Sts2GameState): Promise<void> {
    const routeContext = this.getRemainingPlannedRoute(state);
    const remainingShops = routeContext?.remainingNodeTypes.filter(type => type.toLowerCase() === 'shop').length ?? null;
    state = { ...state, shop_spending: { is_last_shop: getSts2Act(state) >= 3 && remainingShops === 0,
      remaining_planned_shops: remainingShops } };
    const shop = state.state_type === 'fake_merchant' ? state.fake_merchant?.shop : state.shop;
    if (!shop) return;
    if (shop.inventory_open === null || shop.merchant_potion_in_progress || shop.purchase_in_progress) {
      this.lastFingerprint = '';
      return;
    }
    // A real merchant exchange has a known positive gold result and no fight.
    // Process the whole available batch mechanically, one acknowledged bottle per fresh state.
    const exchanges = state.state_type === 'shop' && getSts2GameMode(state) !== 'blitz' && state.combat_in_progress !== true
      ? (state.player?.potions ?? []).filter(potion => {
        const use = potion.out_of_combat_use;
        return use?.action === 'use_polluted_potion_on_merchant' && use.kind === 'merchant_exchange'
          && Number.isSafeInteger(use.slot) && use.slot === potion.slot
          && Number.isFinite(use.gold_gain) && (use.gold_gain ?? 0) > 0;
      }) : [];
    if (exchanges.length) {
      const potion=exchanges[0],use=potion.out_of_combat_use!;
      const candidate={index:0,label:`向商人投掷${potion.name}，获得${use.gold_gain}金币`,actions:[{action:use.action,slot:use.slot}]};
      const executed=await this.recordChoiceAction(state,'shop',[candidate],0,
        `先将本店可兑换的${exchanges.length}瓶污浊药水整批换成金币；逐瓶确认到账后再比较商品。`,
        candidate.actions[0],'使用药水换取金币','deterministic');
      if(executed)this.pendingPotionUse={slot:potion.slot!,potionId:potion.id,
        countBefore:(state.player?.potions ?? []).filter(item=>item.id===potion.id).length,
        session:state.run_session_id ?? state.run?.seed ?? '',startedAt:Date.now()};
      this.lastFingerprint='';
      return;
    }
    if (shop.inventory_open === false) {
      const boughtCount = (shop.items ?? []).filter(item => item.category === 'blitz' && item.is_stocked === false).length;
      const choicesRemaining = shop.blitz_choices_remaining ?? Math.max(0, 3 - boughtCount);
      if (getSts2GameMode(state) === 'blitz' && (choicesRemaining <= 0 || (shop.items && shop.items.length > 0 && shop.items.every(i => i.is_stocked === false)))) {
        const proceedRes = await this.client.postAction({ action: 'proceed' });
        if (!isSts2ActionSuccessful(proceedRes)) throw new Error('离开商店失败：' + (proceedRes.error || proceedRes.status));
        this.lastFingerprint = '';
        return;
      }
      const result = await this.client.postAction({ action: 'open_shop' });
      if (!isSts2ActionSuccessful(result)) throw new Error('打开商店货架失败：' + (result.error || result.status));
      this.lastFingerprint = '';
      return;
    }
    if (this.shopEntryIdentity !== this.shopVisitIdentity(state) && this.onShopEntered) {
      this.shopEntryIdentity = this.shopVisitIdentity(state);
      await this.awaitPageDecision(state, signal => this.onShopEntered!(state, signal));
    }

    if (getSts2GameMode(state) === 'blitz') {
      const boughtCount = (shop.items ?? []).filter(item => item.category === 'blitz' && item.is_stocked === false).length;
      const choicesRemaining = shop.blitz_choices_remaining ?? Math.max(0, 3 - boughtCount);
      const hasPredictions = (shop.items ?? []).some(item => item.category === 'blitz' && item.is_stocked !== false && Array.isArray(item.predicted) && item.predicted.length > 0);
      const blitzRuleHint = `极速模式商店规则：全场商品标价均为0金币，但本商店总计限选3件！当前剩余可挑选次数：${choicesRemaining}次。选满3件后必须离开商店。请珍惜挑选次数，优先挑选对当前卡组提升最大的卡牌、遗物或药水！${hasPredictions ? '各选项附带的【预测结果】为“立即作为下一项购买”时的确定性预览，可直接据此比较真实收益；每次购买会推进商店随机数，剩余商品预测将在下一次挑选自动刷新。' : ''}`;
      const blitzState: Sts2GameState = {
        ...state,
        shop: {
          ...shop,
          blitz_choices_remaining: choicesRemaining,
          blitz_rule_hint: blitzRuleHint,
        },
      };

      const choices: Array<{ index: number; label: string; actions: Sts2ActionPayload[] }> = [];

      if (choicesRemaining > 0) {
        for (const item of (shop.items ?? [])) {
          if (item.category === 'blitz' && item.is_stocked !== false && item.can_afford !== false) {
            const predSummary = Array.isArray(item.predicted) && item.predicted.length > 0
              ? ` 【预测结果：${item.predicted.join('；')}】`
              : '';
            choices.push({
              index: choices.length,
              label: `${item.name ?? '商店选项'}：${item.description ?? ''}${predSummary}`,
              actions: [{ action: 'shop_purchase', index: item.index }],
            });
          }
        }
      }

      choices.push({
        index: choices.length,
        label: '离开商店',
        actions: [{ action: 'proceed' }],
      });

      if (choices.length === 1) {
        const selected = choices[0];
        const reason = choicesRemaining <= 0
          ? '极速模式商店3次挑选已全部完成，离开商店。'
          : '商店已无可挑选商品，离开商店。';
        await this.recordChoiceAction(state, 'shop', choices, selected.index, reason,
          selected.actions[0], selected.label, 'deterministic');
        return;
      }

      const cognitive = choices.length > 1 ? await this.chooseOption('shop', blitzState, choices) : null;
      if (choices.length > 1 && !cognitive) return;
      const selected = choices[cognitive?.index ?? 0];
      if (!selected) return;
      await this.recordChoiceAction(state, 'shop', choices, selected.index, cognitive?.reason ?? '挑选极速模式商店商品',
        selected.actions[0], selected.label, cognitive ? 'local_model' : 'deterministic');
      return;
    }
    const gold = state.player?.gold ?? 0;
    const deck = state.player?.deck ?? [];
    const mcpItems = shop.items;
    const removalItem = mcpItems?.find(item => item.category === 'card_removal');
    const hasRemovalService = mcpItems ? Boolean(removalItem) : state.state_type !== 'fake_merchant';
    const normalizeItem = (item: NonNullable<typeof mcpItems>[number], type: string) => ({
      name: item.card_name ?? item.relic_name ?? item.potion_name ?? type,
      cost: item.price,
      type,
      index: item.index,
      enabled: item.is_stocked !== false && item.can_afford !== false,
      ...(item.card_id ? { card: {
        id: item.card_id,
        name: item.card_name ?? item.card_id,
        type: item.card_type,
        cost: item.card_cost !== undefined ? Number(item.card_cost) : undefined,
        rarity: item.card_rarity,
        description: item.card_description,
        // 卡池决定这张牌是不是无色/跨职业牌：丢掉它评分器就没法判断「适不适合本局卡组」。
        ...(item.card_pool ? { card_pool: item.card_pool } : {}),
      } } : {}),
      ...(item.relic_id ? { relic: { id: item.relic_id, name: item.relic_name ?? item.relic_id } } : {}),
      ...(item.potion_id ? { potion: { id: item.potion_id, name: item.potion_name ?? item.potion_id } } : {}),
    });
    const normalizedShop = mcpItems ? {
      ...shop,
      card_removal_cost: hasRemovalService ? shop.card_removal_cost ?? removalItem?.price : undefined,
      cards: shop.cards ?? mcpItems.filter(item => item.category === 'card').map(item => normalizeItem(item, 'card')),
      relics: shop.relics ?? mcpItems.filter(item => item.category === 'relic').map(item => normalizeItem(item, 'relic')),
      potions: shop.potions ?? mcpItems.filter(item => item.category === 'potion').map(item => normalizeItem(item, 'potion')),
    } : { ...shop, card_removal_cost: hasRemovalService ? shop.card_removal_cost : undefined };
    const choices: ShopChoice[] = [];
    const hasRemovable = deck.some(card => card.is_removable !== false && !isSts2EternalCard(card));
    if (hasRemovalService && hasRemovable && normalizedShop.card_removal_cost === undefined) {
      throw new Error('商店移除服务缺少真实价格，自主游玩已暂停。');
    }
    const removalCost = normalizedShop.card_removal_cost ?? Number.POSITIVE_INFINITY;
    if (hasRemovalService && hasRemovable && gold >= removalCost && (!removalItem || (removalItem.is_stocked !== false && removalItem.can_afford !== false))) {
      choices.push({
        index: choices.length,
        label: '移除一张卡牌（' + removalCost + ' 金币）',
        action: mcpItems && removalItem
          ? { action: 'shop_purchase', index: removalItem.index }
          : { action: 'shop_purchase', item_type: 'card_removal' },
        summary: '购买卡牌移除服务',
        purchaseType: 'removal',
        purchaseIndex: 0,
        cost: removalCost,
      });
    }
    for (const type of ['relic', 'card', 'potion'] as const) {
      if (type === 'potion') {
        if (normalizedShop.potions?.some(item => item.enabled !== false && gold >= item.cost)
          && (!Number.isSafeInteger(state.player?.max_potion_slots) || !Array.isArray(state.player?.potions))) {
          throw new Error('商店药水缺少真实容量或栏位，自主游玩已暂停。');
        }
        const heldPotions = state.player?.potions ?? [];
        const maxPotionSlots = state.player?.max_potion_slots ?? 3;
        if (heldPotions.length >= maxPotionSlots) {
          const affordablePotions = (normalizedShop.potions ?? []).filter(item => item.enabled !== false && gold >= item.cost);
          const discardablePotions = heldPotions
            .map((potion, idx) => ({ potion, slot: potion.slot ?? idx }))
            .filter(({ potion }) => potion.can_discard !== false);
          if (!affordablePotions.length || !discardablePotions.length) continue;
          for (const { potion, slot } of discardablePotions) {
            choices.push({
              index: choices.length,
              label: `丢掉现有药水「${potion.name}」（腾出药水栏位以便换购商店药水）`,
              action: { action: 'discard_potion', slot },
              summary: `丢掉${potion.name}`,
              cost: 0,
            });
          }
        }
      }
      const availableItems = type === 'relic' ? normalizedShop.relics : type === 'card' ? normalizedShop.cards : normalizedShop.potions;
      for (const [itemIndex, item] of (availableItems ?? []).entries()) {
        if (item.enabled === false || gold < item.cost) continue;
        const mcpItem = mcpItems?.find(candidate => candidate.index === item.index);
        choices.push({
          index: choices.length,
          label: item.name + '（' + type + '，' + item.cost + ' 金币）',
          action: mcpItems && mcpItem
            ? { action: 'shop_purchase', index: mcpItem.index }
            : { action: 'shop_purchase', item_type: type, item_index: itemIndex },
          summary: '购买' + item.name,
          purchaseType: type,
          purchaseIndex: itemIndex,
          cost: item.cost,
        });
      }
    }
    for (const potion of state.player?.potions ?? []) {
      const use = potion.out_of_combat_use;
      if (!use || use.action !== 'use_polluted_potion_on_merchant' || !Number.isSafeInteger(use.slot)
        || use.slot !== potion.slot || state.combat_in_progress === true) continue;
      const exchange = use.kind === 'merchant_exchange' && Number.isFinite(use.gold_gain) && (use.gold_gain ?? 0) > 0;
      const combat = use.kind === 'merchant_combat' && state.state_type === 'fake_merchant' && !state.fake_merchant?.started_fight;
      if (!exchange && !combat) continue;
      choices.push({index:choices.length,
        label:exchange ? `向商人投掷${potion.name}，获得${use.gold_gain}金币（消耗本瓶，实际到账后重新比较商品）`
          : `向商人投掷${potion.name}并触发战斗（消耗本瓶，获胜后获得${use.victory_relic?.name || '事件专属遗物'}和货架上所有尚未购买的遗物；不兑换金币，需比较战斗代价）`,
        action:{action:use.action,slot:use.slot},summary:exchange?'使用药水换取金币':'使用药水挑战假商人'});
    }
    const canLeave = (shop.inventory_open === true && choices.length > 0)
      || shop.can_proceed !== false
      || (choices.length === 0 && this.shopStallTicks >= 2);
    if (canLeave) {
      choices.push({ index: choices.length, label: '不购买，离开商店', action: { action: 'proceed' }, summary: '离开商店' });
    }
    if (choices.length === 0) {
      this.shopStallTicks++;
      this.lastFingerprint = '';
      return;
    }
    this.shopStallTicks = 0;
    const candidates = choices.map(({ index, label, action }) => ({ index, label, actions: [action] }));
    if (choices.length === 1) {
      const selected = choices[0];
      await this.recordChoiceAction(state, 'shop', choices.map(choice => ({ ...choice, actions: [choice.action] })), selected.index, `商店唯一合法操作：${selected.summary}`,
        selected.action, selected.summary, 'deterministic');
      return;
    }
    const cognitive = await this.chooseOption('shop', state, candidates);
    const selectedIndex = cognitive?.index ?? (choices.length - 1);
    const selected = choices[selectedIndex] ?? choices[choices.length - 1];
    const reason = cognitive?.reason ?? '当前金币不足或没有合适的购买项目';
    const executed = await this.recordChoiceAction(state, 'shop', choices.map(choice => ({ ...choice, actions: [choice.action] })), selected.index, reason, selected.action, selected.summary,
      cognitive ? 'local_model' : 'deterministic');
    const shopFollowUp = cognitive?.followUp;
    const shopTargetExists = Boolean(shopFollowUp?.kind === 'card_removal'
      && state.player?.deck?.some(card =>
        card.card_instance_id === shopFollowUp.target_card_instance_id
        && card.is_removable !== false
        && !isSts2EternalCard(card)));
    if (executed && selected.purchaseType === 'removal' && shopFollowUp && shopTargetExists
      && state.run_session_id && shopFollowUp.reason.trim() && shopFollowUp.reason.length <= 160) {
      this.pendingEventFollowUp = {
        source: 'shop',
        runSessionId: state.run_session_id,
        gameId: this.getEventFollowUpGameId(state),
        act: getSts2Act(state),
        floor: getSts2Floor(state),
        kind: shopFollowUp.kind,
        targetCardInstanceId: shopFollowUp.target_card_instance_id,
        reason: shopFollowUp.reason.trim(),
      };
    }
    if (executed && selected.action.action === 'use_polluted_potion_on_merchant') {
      const potion = state.player?.potions?.find(p => p.slot === selected.action.slot);
      if (potion) this.pendingPotionUse = {slot:potion.slot!,potionId:potion.id,
        countBefore:(state.player?.potions ?? []).filter(item=>item.id===potion.id).length,
        session:state.run_session_id ?? state.run?.seed ?? '',startedAt:Date.now()};
      this.lastFingerprint = '';
    }
  }

  private shopVisitIdentity(state: Sts2GameState): string {
    return JSON.stringify([this.runId, state.run_session_id, getSts2Act(state), getSts2Floor(state)]);
  }

  private async handleCardSelect(state: Sts2GameState): Promise<void> {
    if (this.combatMode === 'native' && (state.combat_in_progress === true
      || state.card_select?.screen_type === 'NCombatPileCardSelectScreen')) return;
    if (state.card_select?.preview_showing || (state.card_select?.can_confirm && !this.canContinueCardSelection(state.card_select))) {
      this.pendingEventFollowUp = null;
      await this.confirmCardSelectionIfReady(state);
      return;
    }
    const cards = state.card_select?.cards ?? [];
    if (cards.length === 0) {
      this.pendingEventFollowUp = null;
      return;
    }

    const screenType = state.card_select?.screen_type ?? '';
    const selectionPrompt = state.card_select?.prompt ?? '';
    const isUpgrade = screenType.includes('upgrade') || screenType.includes('smith');
    const isEnchant = screenType === 'enchant';
    const isTransform = screenType.includes('transform') || /变化|变换|转化|\btransform\b/i.test(selectionPrompt);
    const isRemoval = ['select', 'simple_select', 'remove', 'card_removal'].includes(screenType)
      && /移除|删除|\bremove\b/i.test(selectionPrompt)
      && !isTransform;
    const selectedIndexes = new Set(getSts2SelectedCardIndexes(state.card_select));
    const candidateIndexes = cards.flatMap((card, index) => {
      if (selectedIndexes.has(index)) return [];
      if (isRemoval && (card.is_removable === false || isSts2EternalCard(card))) return [];
      if (isTransform && (card.is_transformable === false || isSts2EternalCard(card))) return [];
      const targetAction = state.card_select?.selection_actions?.find(action =>
        action.TargetIndex === (card.index ?? index)
        && action.CardInstanceId === card.card_instance_id);
      if (targetAction?.Legal === false) return [];
      if (isUpgrade && !isSts2CardUpgradable(card)) return [];
      if (isEnchant) {
        if (!card.card_instance_id || (card.enchantments?.length ?? 0) > 0) return [];
        const targetIndex = card.index ?? index;
        const hasLegalEnchantAction = state.card_select?.selection_actions?.some(action =>
          action.ActionId?.startsWith('EnchantCard:')
          && action.TargetIndex === targetIndex
          && action.CardInstanceId === card.card_instance_id
          && action.Legal !== false);
        if (!hasLegalEnchantAction) return [];
      }
      return [index];
    });
    const candidates: Sts2ActionCandidate[] = candidateIndexes.map(index => ({
      index,
      label: getSts2CardDisplayName(cards[index]),
      ...(cards[index]?.id ? { cardIds: [cards[index].id] } : {}),
    }));
    const canFinish = state.card_select?.can_confirm === true && this.canContinueCardSelection(state.card_select);
    if (canFinish) candidates.push({ index: -1, label: `完成选择，确认当前${selectedIndexes.size}张牌`, actions: [{ action: 'confirm_selection' }] });
    let singleChoice: Sts2CognitiveChoice | null = null;
    const selectionMax = state.card_select?.enchant_selection?.MaxSelect ?? state.card_select?.max_cards ?? state.card_select?.transform_selection?.RequiredCount;
    const selectionMin = state.card_select?.enchant_selection?.MinSelect ?? state.card_select?.min_cards ?? state.card_select?.transform_selection?.RequiredCount;
    state = this.withEventPredictionContext(state);
    const areHomogeneousCandidates = (): boolean => {
      if (candidateIndexes.length === 0) return false;
      const firstIdx = candidateIndexes[0]!;
      const firstCard = cards[firstIdx]!;
      const baseId = normalizeSts2CardId(firstCard.id ?? firstCard.name ?? '');
      const baseUpgraded = Boolean(firstCard.is_upgraded || (firstCard.upgrades ?? 0) > 0);
      const baseEnchant = (firstCard.enchantments ?? [])
        .map(e => `${String(e?.id ?? e?.localized_name ?? '')}:${String(e?.amount ?? '')}`)
        .sort()
        .join(',');
      const baseTransform = isTransform
        ? (this.resolveLiveCardTransformTarget(state, firstCard, firstIdx)?.name ?? '')
        : '';
      return candidateIndexes.every(idx => {
        const card = cards[idx]!;
        const cid = normalizeSts2CardId(card.id ?? card.name ?? '');
        const upgraded = Boolean(card.is_upgraded || (card.upgrades ?? 0) > 0);
        const enchant = (card.enchantments ?? [])
          .map(e => `${String(e?.id ?? e?.localized_name ?? '')}:${String(e?.amount ?? '')}`)
          .sort()
          .join(',');
        if (cid !== baseId || upgraded !== baseUpgraded || enchant !== baseEnchant) return false;
        if (isTransform && (this.resolveLiveCardTransformTarget(state, card, idx)?.name ?? '') !== baseTransform) {
          return false;
        }
        return true;
      });
    };
    const isHomogeneous = areHomogeneousCandidates();
    if (Number.isSafeInteger(selectionMax) && selectionMax! > 1 && Number.isSafeInteger(selectionMin) && this.onChooseOption) {
      const decision = isUpgrade ? 'card_upgrade' : isEnchant ? 'card_enchant' : isTransform ? 'card_transform' : isRemoval ? 'card_removal' : 'card_select';
      const needed = selectionMin! - selectedIndexes.size;
      if (!canFinish && selectionMin === selectionMax && needed > 0 && needed <= candidateIndexes.length
        && (candidateIndexes.length === needed || isHomogeneous)) {
        this.pendingEventFollowUp = null;
        const indexes = candidateIndexes.slice(0, needed);
        const firstAction = await this.createCardSelectionAction(state, cards[indexes[0]!], indexes[0]!);
        if (!firstAction) { this.lastFingerprint = ''; return; }
        const labels = indexes.map(index => cards[index]!.name).join('、');
        const reason = candidateIndexes.length === needed
          ? `仅有 ${needed} 张合法候选卡牌且必须全选，直接选中 ${labels}。`
          : `候选卡牌（${cards[indexes[0]!]!.name}）完全同质且必选 ${needed} 张，直接选中前 ${needed} 张。`;
        await this.recordChoiceAction(state, decision, candidates, indexes[0]!, reason, firstAction,
          `整组选择 ${labels}`, 'deterministic', undefined, false, indexes);
        return;
      }
      const cognitive = await this.chooseOption(decision, state, candidates);
      // 旧调用方与直播单目标投票仍走原流程；新版接口返回本页完整目标。
      if (cognitive?.indices) {
        this.pendingEventFollowUp = null;
        const indexes = cognitive.indices;
        const finish = indexes.length === 1 && indexes[0] === -1 && canFinish;
        if (!indexes.length || new Set(indexes).size !== indexes.length || indexes[0] !== cognitive.index
          || indexes.some(index => !candidates.some(candidate => candidate.index === index))
          || (!finish && (indexes.some(index => index < 0) || selectedIndexes.size + indexes.length < selectionMin!
            || selectedIndexes.size + indexes.length > selectionMax!))) throw new Error('多选目标数量或身份无效，未执行。');
        const firstAction = finish ? { action: 'confirm_selection' } : await this.createCardSelectionAction(state, cards[indexes[0]], indexes[0]);
        if (!firstAction) { this.lastFingerprint = ''; return; }
        const labels = indexes.filter(index => index >= 0).map(index => cards[index].name).join('、');
        await this.recordChoiceAction(state, decision, candidates, cognitive.index, cognitive.reason, firstAction,
          finish ? '完成卡牌选择' : `整组选择 ${labels}`, cognitive.decisionSource ?? 'local_model', undefined, false, finish ? undefined : indexes);
        return;
      }
      // 不再请求第二次模型：兼容单目标答案交给原分支使用。
      singleChoice = cognitive;
    }
    const pendingFollowUp = this.takePendingEventFollowUp(state, screenType, cards, candidateIndexes, {
      isUpgrade, isEnchant, isRemoval, isTransform,
    });
    if (pendingFollowUp) {
      const card = cards[pendingFollowUp.index];
      const liveTransform = pendingFollowUp.plan.kind === 'card_transform'
        ? this.resolveLiveCardTransformTarget(state, card, pendingFollowUp.index)
        : null;
      const staleTransformFollowUp = Boolean(liveTransform?.name
        && !pendingFollowUp.plan.reason.includes(liveTransform.name));
      if (staleTransformFollowUp) {
        this.pendingEventFollowUp = null;
      } else {
        const action = await this.createCardSelectionAction(state, card, pendingFollowUp.index);
        if (action) {
          const selected = await this.recordChoiceAction(state, pendingFollowUp.plan.kind, candidates,
            pendingFollowUp.index, pendingFollowUp.plan.reason, action,
            `按事件预案选择${card.name}`, 'local_model', undefined, pendingFollowUp.plan.source === 'event');
          if (selected) {
            this.pendingEventFollowUp = null;
            await this.confirmCardSelectionIfReady(state);
          }
          return;
        }
      }
    }
    if (candidates.length === 0) {
      return;
    }
    if (candidateIndexes.length === 0 && canFinish) {
      await this.recordChoiceAction(state, 'card_selection_finish', candidates, -1, '没有更多可选卡牌，完成当前选择。',
        { action: 'confirm_selection' }, '完成卡牌选择', 'deterministic');
      return;
    }

    const allowBypass = !canFinish && (candidates.length === 1 || isHomogeneous);

    if (isUpgrade) {
      const fallbackIndex = candidateIndexes[0];
      const cognitive = singleChoice ?? (allowBypass ? null : await this.chooseOption('card_upgrade', state, candidates));
      const cognitiveCandidate = candidates.find(candidate => candidate.index === cognitive?.index);
      if (cognitiveCandidate?.index === -1) {
        await this.recordChoiceAction(state, 'card_selection_finish', candidates, -1, cognitive!.reason,
          { action: 'confirm_selection' }, '完成卡牌选择', cognitive!.decisionSource ?? 'local_model');
        return;
      }
      const index = cognitiveCandidate?.index ?? fallbackIndex;
      const reason = cognitiveCandidate ? cognitive!.reason : `强化唯一合法目标「${cards[index].name}」`;
      const action = await this.createCardSelectionAction(state, cards[index], index);
      if (!action) {
        this.lastFingerprint = '';
        return;
      }
      const selected = await this.recordChoiceAction(state, 'card_upgrade', candidates, index, reason,
        action, '强化卡牌 ' + cards[index]?.name,
        cognitiveCandidate ? cognitive!.decisionSource ?? 'local_model' : 'deterministic');
      if (selected) await this.confirmCardSelectionIfReady(state);
    } else if (isEnchant) {
      const fallbackIndex = candidateIndexes[0];
      const cognitive = singleChoice ?? (allowBypass ? null : await this.chooseOption('card_enchant', state, candidates));
      const cognitiveCandidate = candidates.find(candidate => candidate.index === cognitive?.index);
      if (cognitiveCandidate?.index === -1) {
        await this.recordChoiceAction(state, 'card_selection_finish', candidates, -1, cognitive!.reason,
          { action: 'confirm_selection' }, '完成卡牌选择', cognitive!.decisionSource ?? 'local_model'); return;
      }
      const index = cognitiveCandidate?.index ?? fallbackIndex;
      const reason = cognitiveCandidate
        ? cognitive!.reason
        : `在合法且未附魔的候选中，优先将附魔用于价值较高的卡牌「${cards[index].name}」`;
      const action = await this.createCardSelectionAction(state, cards[index], index);
      if (!action) {
        this.lastFingerprint = '';
        return;
      }
      const selected = await this.recordChoiceAction(state, 'card_enchant', candidates, index, reason,
        action, '附魔卡牌 ' + cards[index]?.name,
        cognitiveCandidate ? 'local_model' : 'deterministic');
      if (selected) await this.confirmCardSelectionIfReady(state);
    } else if (isTransform) {
      const transformFallback = candidateIndexes[0];
      const cognitive = singleChoice ?? (allowBypass ? null : await this.chooseOption('card_transform', state, candidates));
      const cognitiveCandidate = candidates.find(candidate => candidate.index === cognitive?.index);
      if (cognitiveCandidate?.index === -1) {
        await this.recordChoiceAction(state, 'card_selection_finish', candidates, -1, cognitive!.reason,
          { action: 'confirm_selection' }, '完成卡牌选择', cognitive!.decisionSource ?? 'local_model'); return;
      }
      const index = cognitiveCandidate?.index ?? transformFallback;
      const action = await this.createCardSelectionAction(state, cards[index], index);
      if (!action) {
        this.lastFingerprint = '';
        return;
      }
      const liveTarget = this.resolveLiveCardTransformTarget(state, cards[index], index);
      const fallbackReason = liveTarget?.name
        ? `从当前合法可变换候选中选择「${cards[index].name}」，确定变化为「${liveTarget.name}」`
        : `从当前合法可变换候选中选择「${cards[index].name}」`;
      const reason = cognitiveCandidate ? cognitive!.reason : fallbackReason;
      const selected = await this.recordChoiceAction(state, 'card_transform', candidates, index, reason,
        action, '变换卡牌 ' + cards[index]?.name,
        cognitiveCandidate ? 'local_model' : 'deterministic');
      if (selected) await this.confirmCardSelectionIfReady(state);
    } else if (isRemoval) {
      const cognitive = singleChoice ?? (allowBypass ? null : await this.chooseOption('card_removal', state, candidates));
      const cognitiveCandidate = candidates.find(candidate => candidate.index === cognitive?.index);
      if (cognitiveCandidate?.index === -1 && canFinish) {
        await this.recordChoiceAction(state, 'card_removal', candidates, -1, cognitive!.reason,
          { action: 'confirm_selection' }, '完成卡牌选择', cognitive!.decisionSource ?? 'local_model');
        return;
      }
      const index = cognitiveCandidate?.index ?? candidates[0].index;
      const reason = cognitiveCandidate ? cognitive!.reason : '唯一合法移除目标';
      const action = await this.createCardSelectionAction(state, cards[index], index);
      if (!action) {
        this.lastFingerprint = '';
        return;
      }
      const selected = await this.recordChoiceAction(state, 'card_removal', candidates, index, reason,
        action, '移除卡牌 ' + cards[index]?.name,
        cognitiveCandidate ? (cognitive!.decisionSource ?? 'local_model') : 'deterministic');
      if (selected) await this.confirmCardSelectionIfReady(state);
    } else {
      this.pendingEventFollowUp = null;
      const cognitive = singleChoice ?? (allowBypass ? null : await this.chooseOption('card_select', state, candidates));
      const cognitiveCandidate = candidates.find(candidate => candidate.index === cognitive?.index);
      if (cognitiveCandidate?.index === -1) {
        await this.recordChoiceAction(state, 'card_selection_finish', candidates, -1, cognitive!.reason,
          { action: 'confirm_selection' }, '完成卡牌选择', cognitive!.decisionSource ?? 'local_model');
        return;
      }
      const index = cognitiveCandidate?.index ?? candidateIndexes[0];
      const reason = cognitiveCandidate ? cognitive!.reason : `从当前候选中选择「${cards[index].name}」`;
      const action = await this.createCardSelectionAction(state, cards[index], index);
      if (!action) {
        this.lastFingerprint = '';
        return;
      }
      const selected = await this.recordChoiceAction(state, 'card_select', candidates, index, reason,
        action, '选择卡牌 ' + cards[index]?.name,
        cognitiveCandidate ? 'local_model' : 'deterministic');
      if (selected) await this.confirmCardSelectionIfReady(state);
    }
  }

  private resolveLiveCardTransformTarget(
    state: Sts2GameState,
    card: Sts2CardState,
    index: number,
  ): { id?: string; name: string } | null {
    const selectionAction = state.card_select?.selection_actions?.find(item =>
      item.TargetIndex === (card.index ?? index)
      && (!card.card_instance_id || item.CardInstanceId === card.card_instance_id));
    if (selectionAction?.PredictionResolved === true && selectionAction.PredictedReplacementCardName) {
      return {
        id: selectionAction.PredictedReplacementCardId,
        name: selectionAction.PredictedReplacementCardName,
      };
    }
    const seq = state.card_select?.transform_sequence_prediction;
    if (seq?.status === 'ready' && seq.result_cards?.length && seq.outcome_groups?.length) {
      const targetPos = card.index ?? index;
      const matched = seq.outcome_groups.find(group =>
        group.orders?.some(order => order.length === 1 && order[0] === targetPos));
      const refId = matched?.result_refs?.[0];
      const resultCard = refId === undefined ? undefined : seq.result_cards.find(rc => rc.prediction_ref === refId);
      if (resultCard?.name) return { id: resultCard.id, name: resultCard.name };
    }
    return null;
  }

  private takePendingEventFollowUp(
    state: Sts2GameState,
    screenType: string,
    cards: Sts2CardState[],
    candidateIndexes: number[],
    screen: { isUpgrade: boolean; isEnchant: boolean; isRemoval: boolean; isTransform: boolean },
  ): { plan: Sts2PendingEventFollowUp; index: number } | null {
    const plan = this.pendingEventFollowUp;
    if (!plan) return null;
    if (state.state_type !== 'card_select' || state.run_session_id !== plan.runSessionId
      || this.getEventFollowUpGameId(state) !== plan.gameId
      || getSts2Act(state) !== plan.act || getSts2Floor(state) !== plan.floor) {
      this.pendingEventFollowUp = null;
      return null;
    }
    const matchingScreen = plan.kind === 'card_upgrade' ? screen.isUpgrade
      : plan.kind === 'card_enchant' ? screen.isEnchant
        : plan.kind === 'card_removal' ? screen.isRemoval
          : plan.kind === 'card_transform' ? screen.isTransform : false;
    if (!matchingScreen) return null;
    const index = cards.findIndex(card => card.card_instance_id === plan.targetCardInstanceId);
    if (index < 0 || !candidateIndexes.includes(index)
      || !state.player?.deck?.some(card => card.card_instance_id === plan.targetCardInstanceId)) return null;
    const target = cards[index];
    const action = state.card_select?.selection_actions?.find(item =>
      item.TargetIndex === (target.index ?? index) && item.CardInstanceId === plan.targetCardInstanceId);
    const expectedPrefix = plan.kind === 'card_upgrade' ? 'UpgradeCard:'
      : plan.kind === 'card_enchant' ? 'EnchantCard:'
        : plan.kind === 'card_removal' ? 'RemoveCard:' : 'TransformCard:';
    const allowChooseCard = (screenType === 'select' || screenType === 'simple_select')
      && (plan.kind === 'card_removal' || plan.kind === 'card_transform');
    const actionId = action?.ActionId ?? '';
    if (!action || action.Legal !== true
      || (!actionId.startsWith(expectedPrefix) && !(allowChooseCard && actionId.startsWith('ChooseCard:')))) {
      return null;
    }
    return { plan, index };
  }

  private async createCardSelectionAction(
    state: Sts2GameState,
    card: NonNullable<NonNullable<Sts2GameState['card_select']>['cards']>[number],
    index: number,
  ): Promise<Sts2ActionPayload | null> {
    if (!card) return null;
    const screenType = state.card_select?.screen_type ?? '';
    const liveState = await this.client.getState();
    const liveSelection = liveState?.state_type === 'card_select' ? liveState.card_select : null;
    const expectedScreenId = state.card_select?.selection_screen_identity;
    const expectedPageStamp = state.card_select?.selection_page_stamp;
    if (!liveSelection || liveState?.run_session_id !== state.run_session_id || liveSelection.screen_type !== screenType
      || (expectedScreenId && liveSelection.selection_screen_identity !== expectedScreenId)
      || (expectedPageStamp && liveSelection.selection_page_stamp !== expectedPageStamp)
      || liveSelection.preview_showing || (liveSelection.can_confirm && !this.canContinueCardSelection(liveSelection))) return null;

    if (getSts2SelectedCardIndexes(liveSelection).some(position => {
      const target = liveSelection.cards![position];
      return card.card_instance_id
        ? target.card_instance_id === card.card_instance_id
        : (target.index ?? position) === (card.index ?? index);
    })) return null;

    if (!['transform', 'upgrade', 'enchant', 'select'].includes(screenType)) {
      const targetIndex = card.index ?? index;
      const liveCard = liveSelection.cards?.find((candidate, position) =>
        (candidate.index ?? position) === targetIndex
        && candidate.id === card.id
        && (!card.card_instance_id || candidate.card_instance_id === card.card_instance_id));
      if (!liveCard) return null;
      return { action: 'select_card', index: liveCard.index ?? targetIndex };
    }

    if (!card.card_instance_id) return null;

    const liveCard = liveSelection.cards?.find(candidate => candidate.card_instance_id === card.card_instance_id);
    if (!liveCard) return null;
    const targetIndex = liveCard.index ?? index;
    const selectionAction = liveSelection.selection_actions?.find(action =>
      action.TargetIndex === targetIndex && action.CardInstanceId === card.card_instance_id);
    const cardInstanceId = selectionAction?.CardInstanceId ?? liveCard.card_instance_id;
    const runSessionId = selectionAction?.RunSessionId ?? liveCard.run_session_id;
    const stateRevision = selectionAction?.StateRevision ?? liveCard.state_revision;
    const actionId = selectionAction?.ActionId ?? (screenType === 'select' && cardInstanceId
      ? `RemoveCard:${cardInstanceId}` : undefined);
    if (selectionAction?.Legal === false || !actionId || !cardInstanceId || !runSessionId
      || !Number.isSafeInteger(stateRevision)) return null;

    return {
      action: 'select_card',
      index: targetIndex,
      card_instance_id: cardInstanceId,
      run_session_id: runSessionId,
      expected_state_revision: stateRevision,
      action_id: actionId,
    };
  }

  private async handleTreasure(state: Sts2GameState): Promise<void> {
    const relics = state.treasure?.relics ?? [];
    if (relics.length === 0) {
      if (state.treasure?.can_proceed) {
        const result = await this.client.postAction({ action: 'proceed' });
        if (!isSts2ActionSuccessful(result)) this.lastFingerprint = '';
      }
      return;
    }

    // 宝箱遗物为纯正向收益（极速模式下多轮全拿），无需额外大模型决策，默认直接依次拾取即可。
    const candidates = relics.map((relic, position) => ({
      index: relic.index ?? position,
      label: relic.name,
    }));
    const selected = relics[0];
    const selectedIndex = selected.index ?? 0;
    const reason = relics.length > 1
      ? `宝箱内共 ${relics.length} 件遗物均可全部拾取，按序拾取 ${selected.name}`
      : `拾取宝箱遗物 ${selected.name}`;
    await this.recordChoiceAction(state, 'treasure_relic', candidates, selectedIndex, reason,
      { action: 'claim_treasure_relic', index: selectedIndex }, `从宝箱获得遗物 ${selected.name}`,
      'deterministic');
    this.lastFingerprint = '';
  }

  private async confirmCardSelectionIfReady(expectedState: Sts2GameState): Promise<void> {
    const epoch = this.tickEpoch ?? this.actionEpoch;
    if (epoch !== this.actionEpoch || !this.autoPlay || !this.runAuthorized) return;
    const state = await this.client.getState();
    if (epoch !== this.actionEpoch || !this.autoPlay || !this.runAuthorized
      || state?.state_type !== 'card_select' || this.cardSelectionScreenIdentity(state) !== this.cardSelectionScreenIdentity(expectedState)
      || state.card_select?.can_confirm !== true
      || this.canContinueCardSelection(state.card_select)) return;
    const result = await this.client.postAction({ action: 'confirm_selection' });
    await this.onDecisionCompleted?.({ type: 'card_selection_finish', question: '', candidates: [{ index: 0, label: '确认选择' }],
      recommendedIndex: 0, reason: '', fixedFlow: true, state: expectedState },
      { selectedIndex: 0, reason: result.error ?? '', executed: isSts2ActionSuccessful(result), action: 'confirm_selection', selectionStage: 'confirmed' });
    if (!isSts2ActionSuccessful(result)) {
      const latestState = await this.client.getState();
      if (latestState?.state_type !== 'card_select') {
        this.lastFingerprint = '';
        return;
      }
      this.lastFingerprint = '';
      this.setAutoPlay(false);
    }

  }

  private cardSelectionScreenIdentity(state: Sts2GameState): string {
    const selection = state.card_select;
    return JSON.stringify([state.run_session_id, selection?.selection_screen_identity,
      selection?.selection_page_stamp, selection?.screen_type, selection?.prompt]);
  }

  private canContinueCardSelection(selection: NonNullable<Sts2GameState['card_select']>): boolean {
    const max = selection.enchant_selection?.MaxSelect ?? selection.max_cards ?? selection.transform_selection?.RequiredCount;
    return !selection.preview_showing && Number.isSafeInteger(max) && max! > getSts2SelectedCardIndexes(selection).length;
  }

  getPlannedMapRoute(state: Sts2GameState): Array<{ x: number; y: number }> | undefined {
    const plan = this.currentRoutePlan;
    if (plan?.runId !== this.getRunId() || plan.act !== getSts2Act(state)
      || !state.map || plan.mapFingerprint !== getSts2RouteMapFingerprint(state.map)) return undefined;
    return mapRouteFromCurrent(state.map, plan.nodes.map(({ x, y }) => ({ x, y })));
  }

  private getRemainingPlannedRoute(state: Sts2GameState): Sts2RouteDecisionContext | undefined {
    const map = state.map;
    const plan = this.currentRoutePlan;
    if (!map && ['shop', 'fake_merchant', 'event'].includes(state.state_type)
      && plan?.runId === this.getRunId() && plan.act === getSts2Act(state)) {
      const targetTypes = state.state_type === 'shop' ? new Set(['Shop']) : new Set(['Unknown', 'Event']);
      const atNode = targetTypes.has(plan.nodes[plan.cursor]?.type ?? '');
      const pastNode = plan.cursor > 0 && targetTypes.has(plan.nodes[plan.cursor - 1]?.type ?? '');
      if (atNode || pastNode) {
        const idx = atNode ? plan.cursor : plan.cursor - 1;
        return { remainingNodeTypes: plan.nodes.slice(idx + 1).map(node => node.type) };
      }
    }
    // 营地页面不带地图；路线计划仍可还原本幕剩余节点，供人格在添火事实未知时兜底判断。
    // 光标可能仍指向脚下营地（刚落到该节点），也可能已前进一格（到达后自增或从流水恢复）。
    if (!map && state.state_type === 'rest_site' && plan?.runId === this.getRunId()
      && plan.act === getSts2Act(state)) {
      const atCamp = plan.nodes[plan.cursor]?.type === 'RestSite';
      const pastCamp = plan.cursor > 0 && plan.nodes[plan.cursor - 1]?.type === 'RestSite';
      if (atCamp || pastCamp) {
        const restIndex = atCamp ? plan.cursor : plan.cursor - 1;
        return { remainingNodeTypes: plan.nodes.slice(restIndex + 1).map(node => node.type) };
      }
    }
    if (!map) return undefined;
    const fingerprint = getSts2RouteMapFingerprint(map);
    const runId = this.getRunId();
    const act = getSts2Act(state);
    let routeNodes = this.currentRoutePlan?.runId === runId
      && this.currentRoutePlan.act === act
      && this.currentRoutePlan.mapFingerprint === fingerprint
      ? this.currentRoutePlan.nodes
      : undefined;

    if (!routeNodes && this.chronicle) {
      const planEvent = this.chronicle.getRunEvents(runId).slice().reverse().find(event => {
        if ((event.type !== 'route_plan' && event.type !== 'route_replan') || event.act !== act) return false;
        return event.details?.plannerVersion === STS2_UNDERSTOOD_ROUTE_VERSION;
      });
      const details = planEvent?.details as {
        mapFingerprint?: string;
        plannerVersion?: number;
        nodes?: Sts2RoutePlanStep[];
      } | undefined;
      if (details?.plannerVersion === STS2_UNDERSTOOD_ROUTE_VERSION
        && details.mapFingerprint === fingerprint && Array.isArray(details.nodes)) {
        routeNodes = details.nodes;
      }
    }

    if (!routeNodes) return undefined;
    const currentX = map.current_x ?? map.current_position?.col;
    const currentY = map.current_y ?? map.current_position?.row;
    if (currentX === undefined || currentY === undefined) return undefined;
    const currentIndex = routeNodes.findIndex(node => node.x === currentX && node.y === currentY);
    if (currentIndex < 0) return undefined;
    return { remainingNodeTypes: routeNodes.slice(currentIndex + 1).map(node => node.type) };
  }

  private async handleRelicSelect(state: Sts2GameState): Promise<void> {
    const relics = (state.relic_select as any)?.relics ?? [];
    if (relics.length === 0) return;

    const floor = getSts2Floor(state);
    const canSkip = Boolean((state.relic_select as any)?.can_skip || (state as any)?.can_skip);
    const candidates: Sts2DecisionCandidate[] = relics.map((relic: any, index: number) => ({
      index,
      label: relic.name,
      actions: [{ action: 'select_relic', relic_index: relic.index ?? index }],
    }));
    const hasSkipCandidate = candidates.some(c => c.index === -1 || /跳过|skip/i.test(c.label ?? ''));
    if (canSkip && !hasSkipCandidate) {
      candidates.push({ index: -1, label: '跳过遗物', actions: [{ action: 'skip_relic' }] });
    }
    const allowsSkip = canSkip || hasSkipCandidate;
    if (!allowsSkip && candidates.length === 1) {
      await this.recordChoiceAction(state, 'boss_relic', candidates, 0, '唯一可选遗物',
        { action: 'select_relic', relic_index: relics[0]?.index ?? 0 }, '选择遗物 ' + (relics[0]?.name || 0),
        'deterministic');
      return;
    }
    const cognitive = await this.chooseOption('boss_relic', state, candidates);
    const choiceIndex = cognitive?.index ?? 0;
    const reason = cognitive?.reason ?? '唯一合法遗物';

    this.brainLogger?.logBrain('GAME', floor, 'RELIC', `首领遗物选择：候选=[${relics.map((r: any) => r.name).join('；')}]; 建议=${reason}`);

    const isSkip = choiceIndex === -1 || relics[choiceIndex]?.id?.toLowerCase() === 'skip' || /跳过|skip/i.test(candidates.find(c => c.index === choiceIndex)?.label ?? '');
    const selectedRelic = choiceIndex >= 0 ? relics[choiceIndex] : undefined;
    const action = isSkip
      ? { action: 'skip_relic' }
      : (candidates.find(candidate => candidate.index === choiceIndex)?.actions?.[0]
        ?? { action: 'select_relic', relic_index: selectedRelic?.index ?? choiceIndex });
    const label = isSkip ? '跳过遗物' : '选择遗物 ' + (selectedRelic?.name || choiceIndex);

    await this.recordChoiceAction(state, 'boss_relic', candidates, choiceIndex, reason,
      action, label,
      cognitive ? 'local_model' : 'deterministic');
  }

  private getFixedEventFingerprint(state: Sts2GameState, optionIndex: number): string {
    return `${state.run_session_id ?? ''}:${state.event?.event_id ?? ''}:${state.event?.page_token ?? ''}:${optionIndex}`;
  }

  private async handleEvent(state: Sts2GameState): Promise<void> {
    const currentEventPrefix = `${state.run_session_id ?? ''}:${state.event?.event_id ?? ''}:${state.event?.page_token ?? ''}:`;
    if (this.lastFixedEventFingerprint && !this.lastFixedEventFingerprint.startsWith(currentEventPrefix)) {
      this.lastFixedEventFingerprint = '';
    }

    if (state.event?.in_dialogue) {
      await this.client.postAction({ action: 'advance_dialogue' });
      return;
    }

    const options = state.event?.options ?? [];
    if (options.length === 0) return;

    const removalPlans=getSts2EventRemovalPlans(state);
    if(removalPlans?.length){
      const plannedState={...structuredClone(state),event:{...state.event,removal_sequence:{coverage:'previewed_prefix',
        scope:'候选是完整删牌方案；hp_cost为按当前面板与生效遗物减伤（每次递增1）计算的实际累计生命代价，不是逐次随机抓取。',
        plans:removalPlans.map(({index,rerolls,hp_cost,target})=>({index,rerolls,hp_cost,target}))}}};
      const candidates=removalPlans.map(plan=>({index:plan.index,
        label:`${plan.rerolls ? `坚持${plan.rerolls}次，累计生命代价${plan.hp_cost}，然后` : '立即'}移除${plan.target.name}：${plan.target.description}`,
        actions:[getSts2EventRemovalAction(state,plan,0)!]}));
      const cognitive=candidates.length>1 ? await this.chooseOption('event',plannedState,candidates,undefined,undefined,this.getRemainingPlannedRoute(state)) : null;
      const choice=removalPlans.find(plan=>plan.index===cognitive?.index) ?? removalPlans[0];
      await this.recordChoiceAction(plannedState,'event',candidates,choice.index,cognitive?.reason ?? '执行唯一可达删牌方案',
        getSts2EventRemovalAction(state,choice,0)!,`按预测移除${choice.target.name}`,cognitive ? 'local_model' : 'deterministic',
        undefined,false,undefined,undefined,removalPlans);
      return;
    }

    const floor = getSts2Floor(state);
    const routeContext = this.getRemainingPlannedRoute(state);
    let extraIndex = Math.max(...options.map((option, position) => option.index ?? position)) + 1;
    const isBasicStrikeOrDefend = (card: Sts2CardState) => {
      const id = normalizeSts2CardId(card.id).replace(/_(IRONCLAD|SILENT|DEFECT|NECROBINDER|REGENT|FOOL|DEPRIVED|WATCHER)$/u, '');
      const name = String(card.name ?? '').replace(/\++$/u, '').trim();
      return id === 'STRIKE' || id === 'DEFEND' || name === '打击' || name === '防御';
    };
    const candidates: Sts2ActionCandidate[] = options.flatMap((option, position): Sts2ActionCandidate[] => {
      if (option.enabled === false || option.is_locked === true || option.was_chosen === true) return [];
      const index = option.index ?? position;
      const label = formatEventOptionLabel(option, index);
      const optionText = `${option.title ?? ''} ${option.description ?? ''} ${option.text ?? ''}`;
      if (/附魔/u.test(optionText) && /打击/u.test(optionText) && /防御/u.test(optionText)) {
        const targets = (state.player?.deck ?? []).filter(card => card.card_instance_id
          && isBasicStrikeOrDefend(card)
          && !card.enchantments?.length);
        const unique = targets.filter((card, pos) => targets.findIndex(other => other.id === card.id
          && other.name === card.name && Boolean(other.is_upgraded) === Boolean(card.is_upgraded)) === pos);
        if (unique.length) return unique.map((card, pos) => ({ index: pos === 0 ? index : extraIndex++,
          label: `${option.title || '观察'}：附魔${card.name}`, actions: [{ action: 'choose_event_option', index,
            ...(state.event?.event_id ? { expected_event_id: state.event.event_id } : {}),
            ...(state.event?.page_token ? { expected_page_token: state.event.page_token } : {}),
            ...((option.text_key ?? option.option_id) ? { expected_option_text_key: option.text_key ?? option.option_id } : {}) }],
          followUp: { kind: 'card_enchant' as const, target_card_instance_id: card.card_instance_id!, reason: `按事件投票附魔${card.name}。` } }));
      }
      return [{
        index,
        label,
        ...(option.description || option.text ? { description: option.description || option.text } : {}),
      }];
    });
    if (candidates.length === 0) return;
    const hasChosenOption = options.some(o => o.was_chosen === true);
    if (!hasChosenOption && candidates.length === 1) {
      const optionIndex = candidates[0].index;
      const fingerprint = this.getFixedEventFingerprint(state, optionIndex);
      if (this.lastFixedEventFingerprint === fingerprint) {
        return;
      }
      this.lastFixedEventFingerprint = fingerprint;
      const selectedOption = options.find((option, position) => (option.index ?? position) === optionIndex);
      const optionTextKey = selectedOption?.text_key ?? selectedOption?.option_id;
      await this.recordChoiceAction(state, 'event', candidates, optionIndex, '固定事件流程',
        {
          action: 'choose_event_option',
          index: optionIndex,
          ...(state.event?.event_id ? { expected_event_id: state.event.event_id } : {}),
          ...(optionTextKey ? { expected_option_text_key: optionTextKey } : {}),
          ...(state.event?.page_token ? { expected_page_token: state.event.page_token } : {}),
        }, formatSts2EventChoiceTitle(selectedOption, optionIndex),
        'deterministic');
      return;
    }
    // 已选过的选项还留在页面上、只剩另一个可点选项：这是选择已提交、页面尚未换页的瞬间。
    // 点下去会替她改成另一条分支（「休息」会强制开战），等下一次轮询看新页面。
    if (hasChosenOption && candidates.length === 1) return;
    const mandatoryOption = !hasChosenOption ? findMandatorySts2EventOption(state, options, candidates) : null;
    if (mandatoryOption) {
      const fingerprint = this.getFixedEventFingerprint(state, mandatoryOption.index);
      if (this.lastFixedEventFingerprint === fingerprint) {
        return;
      }
      this.lastFixedEventFingerprint = fingerprint;
      const selectedOption = options.find((option, position) => (option.index ?? position) === mandatoryOption.index);
      const optionTextKey = selectedOption?.text_key ?? selectedOption?.option_id;
      await this.recordChoiceAction(state, 'event', candidates, mandatoryOption.index, mandatoryOption.reason,
        {
          action: 'choose_event_option',
          index: mandatoryOption.index,
          ...(state.event?.event_id ? { expected_event_id: state.event.event_id } : {}),
          ...(optionTextKey ? { expected_option_text_key: optionTextKey } : {}),
          ...(state.event?.page_token ? { expected_page_token: state.event.page_token } : {}),
        }, formatSts2EventChoiceTitle(selectedOption, mandatoryOption.index),
        'deterministic');
      return;
    }
    const cognitive = await this.chooseOption('event', state, candidates, undefined, undefined, routeContext);
    const cognitiveCandidate = candidates.find(candidate => candidate.index === cognitive?.index);
    const fallbackIndex = candidates[0].index;
    const optionIndex = cognitiveCandidate?.index ?? fallbackIndex;
    const selectedOption = options.find((option, position) => (option.index ?? position) === optionIndex);
    const optionTextKey = selectedOption?.text_key ?? selectedOption?.option_id;
    const reason = cognitiveCandidate ? cognitive!.reason : '唯一合法事件选项';

    const completed = await this.recordChoiceAction(state, 'event', candidates, optionIndex, reason,
      candidates.find(candidate => candidate.index === optionIndex)?.actions?.[0] ?? {
        action: 'choose_event_option',
        index: optionIndex,
        ...(state.event?.event_id ? { expected_event_id: state.event.event_id } : {}),
        ...(optionTextKey ? { expected_option_text_key: optionTextKey } : {}),
        ...(state.event?.page_token ? { expected_page_token: state.event.page_token } : {}),
      }, formatSts2EventChoiceTitle(selectedOption, optionIndex),
      cognitiveCandidate ? 'local_model' : 'deterministic');
    this.pendingEventFollowUp = null;
    this.pendingEventPredictionContext = null;
    const selectedCandidate = candidates.find(candidate => candidate.index === completed?.index);
    const followUp = selectedCandidate?.followUp ?? (cognitiveCandidate?.index === completed?.index ? cognitive?.followUp : undefined);
    const eventId = state.event?.event_id;
    const pageToken = state.event?.page_token;
    const actualOptionIndex = selectedCandidate?.actions?.[0]?.index ?? completed?.index;
    const actualOption = options.find((option, position) => (option.index ?? position) === actualOptionIndex);
    const optionIdentity = actualOption?.text_key ?? actualOption?.option_id;
    const runSessionId = state.run_session_id;
    const optionPredictions = this.extractEventOptionPredictions(actualOption);
    if (completed && optionPredictions.length && runSessionId && eventId) {
      this.pendingEventPredictionContext = {
        runSessionId,
        gameId: this.getEventFollowUpGameId(state),
        act: getSts2Act(state),
        floor,
        eventId,
        eventName: state.event?.event_name ?? state.event?.name ?? eventId,
        optionText: actualOption?.title || actualOption?.text || actualOption?.description || '',
        predictions: optionPredictions,
      };
    }
    const targetExists = Boolean(followUp && state.player?.deck?.some(card =>
      card.card_instance_id === followUp.target_card_instance_id));
    if (completed && followUp && targetExists && runSessionId && eventId && pageToken && optionIdentity
      && followUp.reason.trim() && followUp.reason.length <= 160) {
      this.pendingEventFollowUp = {
        source: 'event',
        runSessionId,
        gameId: this.getEventFollowUpGameId(state),
        act: getSts2Act(state),
        floor,
        eventId,
        pageToken,
        optionIdentity,
        kind: followUp.kind,
        targetCardInstanceId: followUp.target_card_instance_id,
        reason: followUp.reason.trim(),
      };
    }
  }

  private async recordChoiceAction(
    state: Sts2GameState,
    decision: string,
    candidates: Sts2ActionCandidate[],
    selectedIndex: number,
    reason: string,
    action: Sts2ActionPayload,
    summary: string,
    decisionSource: Sts2DecisionSource,
    rewardGuard?: { identity: string; epoch: number },
    silent = false,
    selectionIndexes?: number[],
    routeChange?: Sts2DecisionRequest['routeChange'],
    eventRemovalPlans?: Sts2EventRemovalPlan[],
  ): Promise<{ index: number; reason: string; decisionSource: Sts2DecisionSource } | null> {
    const epoch = this.tickEpoch ?? this.actionEpoch;
    const routeEpoch = this.routeReviewEpoch;
    if (epoch !== this.actionEpoch || !this.autoPlay || !this.runAuthorized) {
      this.lastFingerprint = '';
      return null;
    }
    if (rewardGuard && !await this.isCurrentCardReward(rewardGuard)) return null;
    if (epoch !== this.actionEpoch || !this.autoPlay || !this.runAuthorized) return null;
    const remembered = this.understoodChoice;
    const matchesUnderstanding = remembered?.decision === decision && remembered.fingerprint === this.computeFingerprint(state);
    const rememberedBroadcast = matchesUnderstanding ? remembered?.broadcast : undefined;
    const rememberedPlaybook = matchesUnderstanding ? remembered?.playbook : undefined;
    const decisionId = matchesUnderstanding ? remembered!.id : randomUUID();
    if (matchesUnderstanding && remembered?.source === 'audience') decisionSource = 'audience';
    this.understoodChoice = null;
    const cleanCandidates = candidates.map(({ index, label, cardIds, routeNodes }) => ({ index, label,
      ...(cardIds ? { cardIds } : {}), ...(routeNodes ? { routeNodes } : {}) }));
    const request: Sts2DecisionRequest = { type: decision === 'boss_relic' ? 'relic_select' : decision,
      question: '这次怎么选？', candidates: cleanCandidates, recommendedIndex: selectedIndex, reason,
      decisionId, runId: this.runId, state,
      ...(routeChange ? { routeChange } : {}),
      ...(decision === 'card_reward' && this.rewardSimulation?.identity === this.cardRewardIdentity(state)
        && this.rewardSimulation.data ? { simulation: this.rewardSimulation.data } : {}),
      fixedFlow: decision === 'card_selection_finish' || (candidates.length === 1
        && ['event', 'map_route', 'rest_site', 'boss_relic'].includes(decision)),
      // 营地不是静默决策：休息/锻造/挖掘都要能播报；只有调用方显式 silent 才跳过。
      silent: silent || decision === 'map_route' };
    if (selectionIndexes) request.selectionIndexes = selectionIndexes;
    const paced = (decision === 'rest_site' || decision === 'card_upgrade') && this.actionDelayMs > 0;
    if (this.onDecisionNeeded || paced || remembered) {
      const identity = this.decisionPageIdentity(state);
      const advice = await this.awaitPageDecision(state, async signal => {
        if (paced) {
          await new Promise<void>((resolve, reject) => {
            const onAbort = () => { clearTimeout(timer); reject(signal.reason); };
            const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, this.actionDelayMs);
            signal.addEventListener('abort', onAbort, { once: true });
          });
          signal.throwIfAborted();
          const current = await this.client.getState();
          signal.throwIfAborted();
          if (epoch !== this.actionEpoch || !this.autoPlay || !this.runAuthorized
            || !current || this.decisionPageIdentity(current) !== identity) {
            this.lastFingerprint = '';
            throw new DOMException('操作间隔内页面已改变', 'AbortError');
          }
        }
        return silent ? null : this.onDecisionNeeded?.(request, signal) ?? null;
      });
      const current = await this.client.getState();
      if (epoch !== this.actionEpoch || !this.autoPlay || !this.runAuthorized
        || !current || this.decisionPageIdentity(current) !== identity) {
        const cancelReason = epoch !== this.actionEpoch
          ? 'epoch_changed'
          : (!this.autoPlay || !this.runAuthorized
            ? 'paused'
            : (!current ? 'no_state' : 'page_identity_changed'));
        this.brainLogger?.logBrain('SYSTEM', getSts2Floor(state), 'CANCEL', `决策取消(${decision}): ${cancelReason}`);
        this.lastFingerprint = '';
        await this.onDecisionCompleted?.(request, { selectedIndex, reason: '等待期间页面或游玩状态已改变，取消本次选择。', executed: false });
        return null;
      }
      const index = typeof advice === 'number' ? advice : advice?.index;
      if (index !== undefined && candidates.some(candidate => candidate.index === index)) {
        decisionSource = typeof advice === 'object' && advice?.decisionSource ? advice.decisionSource : 'audience';
        if (index !== selectedIndex) {
          // 直播改选后原整组意图失效，后续根据新状态重评。
          selectionIndexes = undefined;
          const resolved = await this.resolveDecisionAction(state, decision, candidates, index);
          if (!resolved) {
            this.lastFingerprint = '';
            await this.onDecisionCompleted?.(request, { selectedIndex: index, reason: '选项已不可执行，取消本次选择。', executed: false });
            return null;
          }
          action = (decision === 'crystal_sphere' ? resolved.find(item => item.action === 'crystal_sphere_click_cell') : null) ?? resolved[0] ?? action;
          summary = `选择${candidates.find(candidate => candidate.index === index)!.label}`;
          reason = typeof advice === 'object' && advice?.reason ? advice.reason : '按直播投票结果选择。';
        } else if (typeof advice === 'object' && advice?.reason) reason = advice.reason;
        selectedIndex = index;
      }
      // 选择卡牌的 revision 在等待期间可能推进，优先按实例 ID 重定位后再绑定动作。
      if (state.state_type === 'card_select' && !['confirm_selection', 'cancel_selection'].includes(action.action)) {
        const originalCard = state.card_select?.cards?.[selectedIndex];
        const currentCards = current.card_select?.cards ?? [];
        const position = originalCard?.card_instance_id
          ? currentCards.findIndex(card => card.card_instance_id === originalCard.card_instance_id)
          : selectedIndex;
        const targetCard = position >= 0 ? currentCards[position] : undefined;
        const refreshed = targetCard ? await this.createCardSelectionAction(current, targetCard, position) : null;
        if (!refreshed) {
          this.lastFingerprint = '';
          await this.onDecisionCompleted?.(request, { selectedIndex, reason: '卡牌选择页已改变，取消本次选择。', executed: false });
          return null;
        }
        action = refreshed;
      }
    }
    const chosen = candidates.find(candidate => candidate.index === selectedIndex);
    if (['map_route', 'map_route_plan'].includes(decision) && this.onBeforeMapMove) {
      await this.awaitPageDecision(state, signal => this.onBeforeMapMove!(state, signal));
      if (epoch !== this.actionEpoch || !this.autoPlay || !this.runAuthorized) return null;
    }
    const actions = chosen?.actions ?? [action];
    if (this.onBeforeDecisionAction) {
      await this.awaitPageDecision(state, signal => this.onBeforeDecisionAction!({ ...request, recommendedIndex: selectedIndex }, action, signal));
      if (epoch !== this.actionEpoch || !this.autoPlay || !this.runAuthorized) return null;
    }
    let recordedAction = actions.length === 0 ? null : action;
    let result: Sts2ActionResponse = { status: actions.length === 0 ? 'local_skip' : 'ok', success: true };
    let selectionConfirmed = false;
    const groupTargets = selectionIndexes?.map(index => state.card_select!.cards![index]);
    const transformPlan = decision === 'card_transform' && selectionIndexes ? getSts2TransformPlan(state, selectionIndexes) : undefined;
    const initialSelected = getSts2SelectedCardIndexes(state.card_select).map(index => state.card_select!.cards![index].card_instance_id ?? `index:${state.card_select!.cards![index].index ?? index}`).sort();
    const expectedSelected = [...initialSelected];
    const removalPlan=eventRemovalPlans?.find(plan=>plan.index===selectedIndex);
    const groupPayloads = selectionIndexes ? selectionIndexes.map(() => action) : removalPlan ? removalPlan.targets.map(()=>action) : actions;
    for (let step = 0; step < groupPayloads.length; step++) {
      let payload = groupPayloads[step];
      const expectedSelectedBefore = groupTargets ? [...expectedSelected] : undefined;
      if (['map_route', 'map_route_plan'].includes(decision) && routeEpoch !== this.routeReviewEpoch) {
        this.lastFingerprint = '';
        await this.onDecisionCompleted?.(request, { selectedIndex, reason: '收到新的路线复核目标，取消旧地图选择。', executed: false });
        return null;
      }
      if (epoch !== this.actionEpoch || !this.autoPlay || !this.runAuthorized) {
        this.lastFingerprint = '';
        await this.onDecisionCompleted?.(request, { selectedIndex, reason: '游玩已取消，未提交后续动作。', executed: false });
        return null;
      }
      if (groupTargets) {
        const readSelectedKey = (s: Sts2GameState | null | undefined) => JSON.stringify(
          getSts2SelectedCardIndexes(s?.card_select)
            .map(index => s!.card_select!.cards![index].card_instance_id ?? `index:${s!.card_select!.cards![index].index ?? index}`)
            .sort(),
        );
        const expectedKey = JSON.stringify([...expectedSelected].sort());
        let current = await this.client.getState();
        for (let attempt = 0; step > 0 && attempt < 20 && current
          && readSelectedKey(current) !== expectedKey
          && this.autoPlay && this.runAuthorized && epoch === this.actionEpoch; attempt++) {
          await new Promise<void>(resolve => setTimeout(resolve, 50));
          current = await this.client.getState();
        }
        if (epoch !== this.actionEpoch || !this.autoPlay || !this.runAuthorized || !current
          || this.cardSelectionScreenIdentity(current) !== this.cardSelectionScreenIdentity(state)
          || strategicInventory(current) !== strategicInventory(state)
          || readSelectedKey(current) !== expectedKey
          || current.card_select?.min_cards !== state.card_select?.min_cards || current.card_select?.max_cards !== state.card_select?.max_cards
          || current.card_select?.transform_selection?.RequiredCount !== state.card_select?.transform_selection?.RequiredCount
          || current.card_select?.enchant_selection?.MinSelect !== state.card_select?.enchant_selection?.MinSelect
          || current.card_select?.enchant_selection?.MaxSelect !== state.card_select?.enchant_selection?.MaxSelect) {
          result = { status:'error', success:false, error:'多选页面或已选目标发生变化，取消剩余动作。' }; break;
        }
        const target = groupTargets[step];
        if (transformPlan && !isSts2TransformResultCurrent(current,target.card_instance_id,transformPlan[step])) {
          result = {status:'error',success:false,error:'变牌整组预测发生变化，重新比较剩余选择。'};
          this.lastFingerprint = ''; break;
        }
        const position = current.card_select!.cards!.findIndex((card, index) => target.card_instance_id ? card.card_instance_id === target.card_instance_id : (card.index ?? index) === (target.index ?? selectionIndexes![step]) && card.id === target.id);
        const fresh = position >= 0 ? await this.createCardSelectionAction(current, current.card_select!.cards![position], position) : null;
        if (!fresh) { result={status:'error',success:false,error:'多选目标已不可执行，取消剩余动作。'}; break; }
        payload = fresh;
        expectedSelected.push(target.card_instance_id ?? `index:${target.index ?? selectionIndexes![step]}`);
      }
      if(removalPlan){
        let current=await this.client.getState();
        for(let attempt=0;step>0 && attempt<20 && current && !getSts2EventRemovalAction(current,removalPlan,step)
          && this.autoPlay && this.runAuthorized && epoch===this.actionEpoch;attempt++){
          await new Promise<void>(resolve=>setTimeout(resolve,50));current=await this.client.getState();
        }
        const spent = getSts2EventRemovalHpCost(removalPlan.firstHpLoss, step, state.player);
        const fresh=current && getSts2EventRemovalAction(current,removalPlan,step);
        if(!current || !fresh || current.run_session_id!==state.run_session_id || current.run?.seed!==state.run?.seed
          || getSts2Act(current)!==getSts2Act(state) || getSts2Floor(current)!==getSts2Floor(state)
          || strategicInventory(current,false)!==strategicInventory(state,false)
          || current.player?.gold!==state.player?.gold
          || getSts2PlayerHp(current.player,0)!==getSts2PlayerHp(state.player,0)-spent){
          result={status:'error',success:false,error:'删牌预测、页面或资源已改变，取消剩余事件动作。'};
          this.lastFingerprint='';break;
        }
        payload=fresh;
      }
      if (epoch !== this.actionEpoch || !this.autoPlay || !this.runAuthorized) {
        result = {status:'error',success:false,error:'游玩已取消，未提交后续动作。'}; break;
      }
      result = await this.client.postAction(payload);
      if (result.ActionRejected && result.RejectReason === 'StaleRevision') {
        const retried = await this.refreshStaleCardSelectionPayload(state, payload, epoch,
          expectedSelectedBefore ? { expectedSelectedBefore, transformTarget: transformPlan?.[step] } : undefined);
        if (retried) {
          payload = retried;
          if (!groupTargets && step === 0) recordedAction = retried;
          result = await this.client.postAction(payload);
        }
      }
      if (!isSts2ActionSuccessful(result)) break;
    }
    if (state.state_type === 'card_select' && action.action !== 'confirm_selection' && isSts2ActionSuccessful(result)) {
      await this.onCardSelectionReady?.(request);
    }
    if (groupTargets && isSts2ActionSuccessful(result)) {
      if (epoch !== this.actionEpoch || !this.autoPlay || !this.runAuthorized) {
        result = { status: 'error', success: false, error: '游玩已取消，未提交后续动作。' };
      } else {
        const current = await this.client.getState();
        if (!current) {
          result = { status: 'error', success: false, error: '获取游戏状态失败，未提交确认。' };
        } else if (current.state_type !== 'card_select' || this.cardSelectionScreenIdentity(current) !== this.cardSelectionScreenIdentity(state)) {
          // 游戏界面已经关闭或切换（如 Blitz 模式或选牌中 minCount=maxCount，选满时游戏自动 CompleteSelection 关闭了界面）
          // 由于所有卡牌点击均已执行成功，整组多选已被游戏自动提交生效
          selectionConfirmed = true;
        } else {
          const actual = getSts2SelectedCardIndexes(current.card_select)
            .map(index => current.card_select!.cards![index].card_instance_id ?? `index:${current.card_select!.cards![index].index ?? index}`)
            .sort();
          if (JSON.stringify(actual) !== JSON.stringify([...expectedSelected].sort()) || current.card_select?.can_confirm !== true) {
            result = { status: 'error', success: false, error: '整组目标尚未确认或页面已改变，未提交确认。' };
          } else {
            result = await this.client.postAction({ action: 'confirm_selection' });
            selectionConfirmed = isSts2ActionSuccessful(result);
          }
        }
      }
    }
    const executed = isSts2ActionSuccessful(result);
    if (['map_route', 'map_route_plan'].includes(decision) && result.ActionRejected && result.RejectReason === 'MapTargetChanged') {
      this.currentRoutePlan = null;
      this.pendingMapMove = null;
      this.lastFingerprint = '';
      await this.onDecisionCompleted?.(request, { selectedIndex, reason: '地图目标已变化，重新读取可达节点。', executed: false, action: 'map_replan' });
      return null;
    }
    if (decision === 'crystal_sphere' && result.ActionRejected && result.RejectReason === 'SphereStateChanged') {
      this.spherePlan = null;
      this.lastFingerprint = '';
      await this.onDecisionCompleted?.(request, { selectedIndex, reason: '球面已变化，重新规划。', executed: false, action: 'sphere_replan' });
      return null;
    }
    const timestamp = Date.now();
    // 确定性路径补一句来源注记；模型判断保留完整取舍，不再压到 160 字。
    const routinePath = !isSts2ModelDecisionSource(decisionSource);
    const recordedReason = routinePath
      ? `${clipReason(reason, STS2_DECISION_REASON_MAX_CHARS - ROUTINE_REASON_NOTE.length).trimEnd()}${ROUTINE_REASON_NOTE}`
      : clipReason(reason, STS2_DECISION_REASON_MAX_CHARS);
    const source = DECISION_SOURCE_LABELS[decisionSource];
    // 游戏脑日志展示完整结论，不按 180 字截断；比较段留在 recordedReason 里供入库与复盘。
    const displayReason = formatSts2DecisionDisplay(recordedReason, STS2_DECISION_REASON_MAX_CHARS);
    const rejection = { ...(result.ActionRejected !== undefined ? { ActionRejected: result.ActionRejected } : {}),
      ...(result.RejectReason ? { RejectReason: result.RejectReason } : {}) };
    this.brainLogger?.logBrain(executed ? (isSts2ModelDecisionSource(decisionSource) ? 'AGENT' : 'SYSTEM') : 'ERROR',
      getSts2Floor(state), 'DECISION', `${source} · ${summary} · ${executed ? '操作成功' : `操作失败：${result.error || result.status || '未确认成功'}`}。${displayReason}`,
      { details: { decisionId, decision, candidates: cleanCandidates, selectedIndex, reason: recordedReason, decisionSource, executed,
        ...(selectionIndexes ? { selectedIndexes:selectionIndexes } : {}),
        receipt: { status: result.status || (executed ? 'ok' : 'error'), success: executed, error: result.error, ...rejection, ...(selectionIndexes ? {selected_indexes:selectionIndexes,confirmed:selectionConfirmed} : {}) } } });
    this.chronicle.recordEvent({
      runId: this.runId,
      timestamp,
      act: getSts2Act(state),
      floor: getSts2Floor(state),
      type: 'decision',
      summary: summary + (executed ? '（操作成功）' : '（操作失败）'),
      details: {
        decisionId,
        decision,
        state: JSON.stringify(state),
        candidates: cleanCandidates,
        selectedIndex,
        ...(selectionIndexes ? { selectedIndexes:selectionIndexes } : {}),
        reason: recordedReason,
        decisionSource,
        action: recordedAction,
        executed,
        receipt: { status: result.status || (executed ? 'ok' : 'error'), success: executed, error: result.error, ...rejection, ...(selectionIndexes ? {selected_indexes:selectionIndexes,confirmed:selectionConfirmed} : {}) },
      },
    });
    if (executed && this.onDecisionRecorded) {
      const stored = await Promise.resolve(this.onDecisionRecorded({
        decisionId,
        runId: this.runId,
        decision,
        act: getSts2Act(state),
        floor: getSts2Floor(state),
        state,
        candidates: cleanCandidates,
        selectedIndex,
        reason: recordedReason,
        decisionSource,
        executed,
        receipt: { status: result.status || (executed ? 'ok' : 'error'), success: executed, ...(selectionIndexes ? { selected_indexes:selectionIndexes, confirmed:selectionConfirmed } : {}) },
        ...(rememberedPlaybook ? { playbook: rememberedPlaybook } : {}),
      })).catch((err) => {
        this.brainLogger?.logBrain('ERROR', getSts2Floor(state), 'DECISION', `回执同步异常：${err instanceof Error ? err.message : String(err)}`);
        return false;
      });
      if (stored === true) this.markDecisionMemorySynced(decisionId);
      else if (stored === false && matchesUnderstanding) {
        this.setAutoPlay(false);
        this.brainLogger?.logBrain('ERROR', getSts2Floor(state), 'DECISION', '动作已执行，但本局回执同步失败；已暂停以保留连续策略，待同步后显式恢复。');
      }
    }
    if (!executed) { this.lastFingerprint = ''; this.setAutoPlay(false); reason = (result.error || '动作未成功') + '；自主游玩已暂停，等待核实真实状态。'; }

    const outcomeBroadcast = (matchesUnderstanding && decisionSource !== 'audience' && rememberedBroadcast) ? rememberedBroadcast : undefined;
    const outcomeAppliedLearning = matchesUnderstanding ? remembered?.appliedLearning : undefined;
    await this.onDecisionCompleted?.(request, { selectedIndex, reason, executed, action: recordedAction?.action ?? 'skip',
      ...(selectionIndexes ? { selectedIndexes:selectionIndexes } : {}),
      ...(state.state_type === 'card_select' ? { selectionStage: selectionConfirmed || action.action === 'confirm_selection' ? 'confirmed' : 'selected' } : {}),
      ...(outcomeAppliedLearning ? { appliedLearning: outcomeAppliedLearning } : {}),
      ...(outcomeBroadcast ? { broadcast: outcomeBroadcast } : {}) });
    return executed ? { index: selectedIndex, reason, decisionSource } : null;
  }

  /**
   * 仅当选牌页、目标卡牌实例与变换预测未发生实质变化且服务端 state_revision 已推进时，
   * 同步一次最新 revision 后重试一次；页面变更或 revision 未推进时放弃重试。
   */
  private async refreshStaleCardSelectionPayload(
    state: Sts2GameState,
    payload: Sts2ActionPayload,
    epoch: number,
    options?: {
      expectedSelectedBefore?: string[];
      transformTarget?: Parameters<typeof isSts2TransformResultCurrent>[2];
    },
  ): Promise<Sts2ActionPayload | null> {
    if (state.state_type !== 'card_select' || payload.action !== 'select_card'
      || typeof payload.card_instance_id !== 'string' || !payload.card_instance_id
      || typeof payload.expected_state_revision !== 'number') return null;
    if (epoch !== this.actionEpoch || !this.autoPlay || !this.runAuthorized) return null;

    const latest = await this.client.getState();
    if (epoch !== this.actionEpoch || !this.autoPlay || !this.runAuthorized
      || !latest || latest.state_type !== 'card_select') return null;

    if (options?.expectedSelectedBefore) {
      const actualSelected = getSts2SelectedCardIndexes(latest.card_select)
        .map(index => latest.card_select!.cards![index].card_instance_id ?? `index:${latest.card_select!.cards![index].index ?? index}`)
        .sort();
      if (this.cardSelectionScreenIdentity(latest) !== this.cardSelectionScreenIdentity(state)
        || strategicInventory(latest) !== strategicInventory(state)
        || JSON.stringify(actualSelected) !== JSON.stringify([...options.expectedSelectedBefore].sort())) return null;
      if (options.transformTarget
        && !isSts2TransformResultCurrent(latest, payload.card_instance_id, options.transformTarget)) return null;
    } else if (this.decisionPageIdentity(latest) !== this.decisionPageIdentity(state)) {
      return null;
    }

    const cards = latest.card_select?.cards ?? [];
    const position = cards.findIndex(card => card.card_instance_id === payload.card_instance_id);
    if (position < 0) return null;
    const fresh = await this.createCardSelectionAction(latest, cards[position], position);
    if (!fresh || typeof fresh.expected_state_revision !== 'number'
      || fresh.expected_state_revision === payload.expected_state_revision) return null;
    return fresh;
  }

  private decisionPageIdentity(state: Sts2GameState): string {
    return JSON.stringify(state, (key, value) => key === 'sequence_prediction' && value?.state_key ? { state_key: value.state_key }
      : ['state_revision', 'StateRevision', 'shop_spending', 'shop_evaluation',
      'upgrade_evaluation', 'transform_evaluation', 'chat_upgrade_intent','removal_sequence', 'blitz_rule_hint', 'event_prediction_context'].includes(key) ? undefined : value);
  }

  private async resolveDecisionAction(state: Sts2GameState, decision: string, candidates: Sts2ActionCandidate[], index: number): Promise<Sts2ActionPayload[] | null> {
    const provided = candidates.find(candidate => candidate.index === index)?.actions;
    if (provided) return provided;
    if (decision === 'card_reward') return [state.state_type === 'rewards'
      ? index < 0 ? { action: 'proceed' } : { action: 'claim_reward', index }
      : index < 0 ? { action: 'skip_card_reward' } : { action: 'select_card_reward', card_index: index }];
    if (decision === 'bundle_select') return [{ action: 'select_bundle', index }];
    if (decision === 'boss_relic') return [{ action: 'select_relic', relic_index: (state.relic_select as any)?.relics?.[index]?.index ?? index }];
    if (decision === 'treasure_relic') return [{ action: 'claim_treasure_relic', index }];
    if (decision === 'rest_site') return [{ action: 'choose_rest_option', index: state.rest_site?.options?.[index]?.index ?? index }];
    if (state.state_type === 'card_select') {
      if (index === -1 && state.card_select?.can_confirm) return [{ action: 'confirm_selection' }];
      const payload = await this.createCardSelectionAction(state, state.card_select?.cards?.[index]!, index);
      return payload ? [payload] : null;
    }
    if (decision === 'event') {
      const option = state.event?.options?.find((option, position) => (option.index ?? position) === index);
      if (!option) return null;
      const textKey = option.text_key ?? option.option_id;
      return [{ action: 'choose_event_option', index,
        ...(state.event?.event_id ? { expected_event_id: state.event.event_id } : {}),
        ...(state.event?.page_token ? { expected_page_token: state.event.page_token } : {}),
        ...(textKey ? { expected_option_text_key: textKey } : {}) }];
    }
    return null;
  }

  private async handleGameOver(state: Sts2GameState): Promise<void> {
    if (!this.ownedRun || this.completedRun || this.isDifferentRun(state)) return;
    const shouldProceed = this.runAuthorized && this.autoPlay;
    const events = this.chronicle.getRunEvents(this.runId);
    const report = generateRunRecap(state, events, this.runId, this.runCharacter);
    // 结算卡片要完整牌组与遗物 id；终局状态是唯一还带着它们的地方，先落进报告再往下发。
    attachStructuredRunSnapshot(report, state);
    report.controlSource = 'agent';
    report.runMode ??= this.ownedRun.runMode ?? (this.ownedRun.requestedSeed ? 'custom' : undefined);

    this.chronicle.recordEvent({
      runId: this.runId,
      timestamp: Date.now(),
      type: 'run_end',
      summary: `对局结束 (${report.outcome === 'victory' ? '胜利' : '失败'})`,
    });

    this.brainLogger?.logRunSummary(report);
    this.brainLogger?.logBrain(
      'GAME',
      report.floor,
      report.outcome === 'victory' ? 'VICTORY' : 'GAME_OVER',
      `${resolveSts2CharacterTitle(report.character)} · ${report.outcome === 'victory' ? '通关' : '战败'} · 第${report.act}幕${report.floor}层 · ${report.deckSize}张牌${report.killer ? ` · 对手${report.killer}` : ''}`,
      { context: { runId: report.runId, act: report.act, character: report.character } },
    );

    await this.onRunEnded?.(report);
    this.completedRun = true;
    this.terminalFingerprint = this.getTerminalFingerprint(state);
    this.runAuthorized = false;
    this.autoPlay = false;
    this.saveRunIdentity();
    if (shouldProceed) await this.client.postAction({ action: 'menu_select', option: 'main_menu' });
  }
}
