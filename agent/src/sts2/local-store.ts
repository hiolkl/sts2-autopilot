/**
 * STS2 本地 SQLite 对局账本：在 `dataBackend = 'local'` 时接管决策记录、事实、出牌统计、
 * 终局战报、试行计划、学习问题及对局归属快照，保持与原 Neighbor HTTP 接口一致的语义。
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { initSts2LocalSchema, openSqliteDatabase, querySts2AgentRunIds, type DatabaseSync } from './local-schema.ts';
import { compactSts2StateForCognitive } from './cognitive-choice.ts';
import { isSts2UsageBattle, resolveBattleCardImpacts, type Sts2CardImpact, type Sts2UsageBattle, type Sts2UsageReceipt } from './card-usage-types.ts';
import { sts2CardNameList, sts2CardNameZh } from './card-name-index.ts';
import {
  extractSts2CombatPatternSummary,
  summarizeSts2CombatEnergyHealth,
  summarizeSts2CombatHandHealth,
} from './combat-pattern-summary.ts';
import { resolveSts2CharacterName, resolveSts2CharacterTitle } from './character-names.ts';
import { STS2_DECISION_REASON_MAX_CHARS } from './decision-scenes.ts';
import { extractSts2OptionPredictions } from './decision-predictions.ts';
import { isSts2StoredDecisionSource } from './decision-source.ts';
import { deriveSts2StrategyConditions, matchSts2StrategyConditions, sts2EntityKey, type Sts2StrategyCondition } from './experience-match.ts';
import { getSts2Act, getSts2GameMode } from './state-utils.ts';
import {
  isPlaybookRuleApplicableToState,
  isRunSnapshotSts2Rule,
  isShallowSts2Lesson,
  mapDecisionTypeToPlaybookScene,
  normalizePlaybookScopeKey,
  shouldAutoRetirePlaybookRule,
  shouldRetireZombiePlaybookRule,
  STS2_PLAYBOOK_ENTITY_CAP,
  STS2_PLAYBOOK_SCENE_CAP,
  type Sts2PlaybookEditOp,
  type Sts2PlaybookRule,
  type Sts2PlaybookScopeKind,
  type Sts2PlaybookSourceKind,
  type Sts2PlaybookVerdict,
} from './playbook.ts';
import type { Sts2HistoryEntry } from './history-share.ts';
import type { Sts2DecisionMemoryRecord } from './neighbor-decision-bridge.ts';
import type { Sts2RuntimeFact } from './neighbor-fact-bridge.ts';
import type { RunRecapReport } from './run-recap.ts';
import type { Sts2GameState } from './types.ts';

function normalizeSts2GameCharacter(raw: unknown): string | null {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return null;
  if (/^(?:all|通用|全职业)$/iu.test(s)) return 'ALL';
  const resolved = resolveSts2CharacterName(s);
  if (resolved) return resolved.id.toUpperCase();
  return s.toUpperCase();
}

function normalizeSts2RunMode(raw: unknown): string | null {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!s) return null;
  if (s === 'all' || s === '通用') return 'ALL';
  if (s.includes('dread') || s.includes('恐惧')) return 'dread';
  if (s.includes('blitz') || s.includes('极速')) return 'blitz';
  if (s.includes('custom') || s.includes('自定义')) return 'custom';
  if (s.includes('daily') || s.includes('每日')) return 'daily';
  if (s.includes('standard') || s.includes('标准')) return 'standard';
  return s;
}

function extractScopeFromState(state: Partial<Sts2GameState> | Record<string, any> | null | undefined): { gameCharacter: string | null; runMode: string | null } {
  if (!state) return { gameCharacter: null, runMode: null };
  const gameCharacter = normalizeSts2GameCharacter(state.player?.character ?? state.run?.character ?? state.player?.character_id);
  const rawMode = getSts2GameMode(state as Pick<Sts2GameState, 'run'>);
  return { gameCharacter, runMode: normalizeSts2RunMode(rawMode) };
}

const STRICT_CHARACTER_DECISIONS = new Set([
  'card_reward', 'reward', 'shop', 'card_upgrade', 'card_removal',
  'boss_relic', 'relic_select', 'neow', 'ancient',
]);

const EXPERIENCE_SCENE_FAMILIES: ReadonlyArray<ReadonlySet<string>> = [
  new Set(['card_reward', 'reward', 'bundle_select']),
  new Set(['shop', 'card_removal']),
  new Set(['card_upgrade', 'rest_site']),
  new Set(['event', 'neow', 'ancient']),
  new Set(['map_route', 'map_route_plan', 'route']),
  new Set(['boss_relic', 'relic_select', 'treasure_relic', 'relic_reward']),
  new Set(['card_enchant']),
  new Set(['card_transform']),
];

function isExperienceDecisionTypeCompatible(expType: string | null | undefined, currentType: string | undefined): boolean {
  const cur = String(currentType ?? '').trim();
  const exp = String(expType ?? '').trim();
  if (!cur || !exp || exp === 'strategy' || exp === 'general') return true;
  if (exp === cur) return true;
  return EXPERIENCE_SCENE_FAMILIES.some(group => group.has(cur) && group.has(exp));
}

export interface Sts2LocalStoreOptions {
  dataDir: string;
  dbPath?: string;
  ownershipSnapshotPath?: string;
  characterId?: number;
}

export interface Sts2CatalogCardRef {
  id: string;
  kind: string;
  title: string;
  aliases?: string[];
}

export interface Sts2PracticeScope {
  characterId: number;
  conversationId: string;
  participantId?: string;
  speaker?: string;
  sourceText?: string;
}

export interface Sts2StoredDecisionRecord {
  decision_id: string;
  run_id: number;
  decision_type: string;
  act: number;
  floor: number;
  state_json: string;
  candidates_json: string;
  selected_index: number;
  reason: string;
  decision_source: string;
  created_at: string;
}

export interface Sts2StoredPracticePlan {
  id: string;
  conversation_id: string;
  source_message_id: string;
  participant_id: string;
  speaker: string;
  intent_kind: string;
  card_id: string;
  card_name: string;
  goal: string;
  applicability: string;
  observation: string;
  status: string;
  adopted_run_id: number | null;
  acquired_run_id: number | null;
  acquired_decision_id: string | null;
  last_reason: string | null;
}

export interface Sts2StoredLearningIssue {
  issue_id: string;
  run_id: number;
  decision_id: string;
  conversation_id: string;
  source_kind: string;
  kind: string;
  question: string;
  association: string;
  context_json: string;
  status: string;
  hypothesis: string;
  next_check: string;
  experience_id: string | null;
  /** 归属职业与模式；写入经验时按它隔离，未记录时由调用方退回战报里的值。 */
  game_character?: string | null;
  run_mode?: string | null;
}

export interface Sts2WinningBuild {
  name: string;
  wins: number;
  core_cards: string[];
  /** 衔接/润滑件：仅作展示参考，永不触发唤醒（不参与拼图门槛）。 */
  glue_cards?: string[];
  /** 已成型（持 ≥2 张不同 core）却输在 Boss 的局数；未成型暴毙不计。 */
  losses?: number;
  /** 最近一次已成型败局的事实型败因（缺哪块拼图），不含指令文案。 */
  last_failure?: string;
  /** 最近一次败局所在幕（1-3），用于判断是否匹配当前幕。 */
  last_failure_act?: number;
  /** 最近一次败局的对手/Boss 名，用于判断是否匹配当前 Boss。 */
  last_failure_boss?: string;
  /** 最近一次计入 losses 的局号（幂等去重用）。 */
  last_loss_run_id?: number;
  card_counts?: Record<string, number>;
  engine: string;
  /** 由代码按 core_cards 自动拼接，禁止复盘模型自由编造。 */
  entry_signal: string;
  last_run_id?: number;
}

export const STS2_WINNING_BUILD_DECAY = 0.92;
export const STS2_WINNING_BUILD_MAX_CORE = 5;
export const STS2_WINNING_BUILD_MAX_GLUE = 3;
export const STS2_WINNING_BUILD_MAX_ENTRY = 3;
export const STS2_WINNING_BUILD_MIN_RATIO = 0.35;
export const STS2_WINNING_BUILD_MAX_FAILURE_TEXT = 120;

/**
 * 排除基础牌（打击/防御等 Starter）与诅咒/状态等垃圾牌。
 * 注意：不按稀有度排除 Common 白卡——「全身撞击」这类低稀有度正经核心牌必须能作为 core 保留，
 * 防噪音交给「本局实际打出（plays > 0）」与复盘 schema 禁填纯过牌/白板润滑件。
 */
export function isStarterOrJunkCardForPlaystyle(name: string): boolean {
  const cleaned = String(name ?? '').replace(/\++$/u, '').trim();
  if (!cleaned) return true;
  return /^(?:打击|防御|strike|defend|进阶之灾|呼唤|凋萎|悲伤|痛楚|伤痛|伤口|粘液|灼伤|晕眩|虚空|凡庸|笨拙|羞耻|疑虑|腐朽|悔恨|受伤|苦恼|愧疚|执迷|贪婪|霉运|愚行|疼痛|寄生|缠绕|羞愧)$/iu.test(cleaned);
}

/** 按 core_cards 自动拼接 entry_signal（代码生成，禁止模型自由编造）。 */
export function composeWinningBuildEntrySignal(coreCards: readonly string[]): string {
  const cores = coreCards.filter(Boolean);
  const raw = cores.length > 0
    ? `拿到${cores.slice(0, STS2_WINNING_BUILD_MAX_ENTRY).join('、')}等核心牌，按联动机制成型`
    : '';
  return raw ? clipPlaystyleText(raw, 100) : '';
}

/**
 * 以频次衰减 + 硬槽位封顶合并通关流派的核心卡与入口核：
 * - 旧数据若无 card_counts，按已有 core_cards 与 Math.min(wins, 5) 冷启动；
 * - 每次新胜局合并时，旧频次乘 0.92 衰减（低于 0.1 清除），本局核心牌 +1；
 * - 润滑件（glue_cards）只做并集去重展示，永不参与唤醒，也不进频次表；
 * - entry_signal 只由代码按 core_cards 自动拼接，不接受模型自由文本；
 * - 按频次降序重算：核心卡保留相对最高频 >= 35% 的前 5 张。
 */
export function mergeWinningBuildWithDecay(opts: {
  prev?: Pick<Sts2WinningBuild, 'wins' | 'core_cards' | 'card_counts' | 'entry_signal' | 'glue_cards'>;
  newCards: readonly string[];
  glues?: readonly string[];
  increment: boolean;
}): {
  core_cards: string[];
  glue_cards: string[];
  card_counts: Record<string, number>;
  entry_signal: string;
} {
  const cleanCard = (raw: unknown): string => {
    const clean = clipPlaystyleText(raw, 24).replace(/\++$/u, '').trim();
    return clean && !isStarterOrJunkCardForPlaystyle(clean) ? clean : '';
  };

  const glueCards: string[] = [];
  const pushGlue = (raw: unknown) => {
    const clean = cleanCard(raw);
    if (!clean || glueCards.includes(clean)) return;
    if (glueCards.length >= STS2_WINNING_BUILD_MAX_GLUE) return;
    glueCards.push(clean);
  };
  for (const raw of opts.prev?.glue_cards ?? []) pushGlue(raw);
  for (const raw of opts.glues ?? []) pushGlue(raw);

  const counts = new Map<string, number>();
  const prev = opts.prev;
  if (prev) {
    if (prev.card_counts && Object.keys(prev.card_counts).length > 0) {
      for (const [card, rawScore] of Object.entries(prev.card_counts)) {
        const clean = clipPlaystyleText(card, 24).replace(/\++$/u, '').trim();
        const score = Number(rawScore);
        if (!clean || isStarterOrJunkCardForPlaystyle(clean) || !Number.isFinite(score) || score <= 0) continue;
        counts.set(clean, score);
      }
    } else {
      const seedScore = Math.max(1, Math.min(prev.wins || 1, 5));
      for (const card of prev.core_cards ?? []) {
        const clean = clipPlaystyleText(card, 24).replace(/\++$/u, '').trim();
        if (!clean || isStarterOrJunkCardForPlaystyle(clean) || counts.has(clean)) continue;
        counts.set(clean, seedScore);
      }
    }
  }

  const incomingSet = new Set<string>();
  const incomingOrder: string[] = [];
  for (const raw of opts.newCards) {
    const clean = clipPlaystyleText(raw, 24).replace(/\++$/u, '').trim();
    if (!clean || isStarterOrJunkCardForPlaystyle(clean) || incomingSet.has(clean)) continue;
    incomingSet.add(clean);
    incomingOrder.push(clean);
  }

  if (!prev || opts.increment) {
    if (prev) {
      for (const [card, score] of Array.from(counts.entries())) {
        const decayed = Math.round(score * STS2_WINNING_BUILD_DECAY * 100) / 100;
        if (decayed < 0.1) counts.delete(card);
        else counts.set(card, decayed);
      }
    }
    for (const card of incomingOrder) {
      const next = Math.round(((counts.get(card) ?? 0) + 1) * 100) / 100;
      counts.set(card, next);
    }
  }
  const ranked = Array.from(counts.entries())
    .sort((a, b) => {
      if (b[1] !== a[1]) return b[1] - a[1];
      const aIn = incomingSet.has(a[0]) ? 1 : 0;
      const bIn = incomingSet.has(b[0]) ? 1 : 0;
      return bIn - aIn;
    });
  const maxScore = ranked[0]?.[1] ?? 0;
  const threshold = maxScore * STS2_WINNING_BUILD_MIN_RATIO;
  let coreCards = ranked
    .filter(([, score]) => score >= threshold)
    .slice(0, STS2_WINNING_BUILD_MAX_CORE)
    .map(([card]) => card);
  if (coreCards.length === 0 && ranked.length > 0) {
    coreCards = ranked.slice(0, STS2_WINNING_BUILD_MAX_CORE).map(([card]) => card);
  }

  const computedSignal = composeWinningBuildEntrySignal(coreCards);
  const entrySignal = computedSignal || clipPlaystyleText(prev?.entry_signal ?? '', 100);

  const cardCountsObj: Record<string, number> = {};
  const orderedCounts = Array.from(counts.entries()).sort((a, b) => {
    if (b[1] !== a[1]) return b[1] - a[1];
    const aIn = incomingSet.has(a[0]) ? 1 : 0;
    const bIn = incomingSet.has(b[0]) ? 1 : 0;
    return bIn - aIn;
  });
  for (const [card, score] of orderedCounts) {
    cardCountsObj[card] = score;
  }

  return {
    core_cards: coreCards,
    glue_cards: glueCards,
    card_counts: cardCountsObj,
    entry_signal: entrySignal,
  };
}

export interface Sts2BossFailureBuild {
  name: string;
  losses: number;
  core_cards: string[];
  fatal_gap: string;
  mitigation: string;
  last_run_id?: number;
}

export interface Sts2StapleCard {
  name: string;
  /** 胜局出场率（0-100 百分比）。 */
  win_appearance_rate: number;
  /** 窗口胜局中携带该卡的局数。 */
  win_appearances: number;
  /** 窗口胜局总数。 */
  win_runs: number;
  /** 窗口内携带该卡的总局数。 */
  runs: number;
  /** 窗口内携带该卡的胜局数。 */
  wins: number;
  /** 窗口内含该卡胜率（0-100）。 */
  win_rate: number;
  /** 含该卡胜率相对窗口基准胜率的差值（百分点）。 */
  wr_delta: number;
}

export interface Sts2StapleCardSnapshot {
  character: string;
  runMode: string;
  scope: 'mode' | 'all';
  mode_run_count: number;
  window_runs: number;
  wins: number;
  baseline_wr: number;
  cards: Sts2StapleCard[];
  /** 窗口胜局中出场率最高的非垃圾牌骨架（含未达基石门槛的牌）。 */
  win_deck_top_cards: Array<{
    name: string;
    win_appearance_rate: number;
    win_appearances: number;
    win_runs: number;
  }>;
}

export interface Sts2PlaystyleWindowRun {
  runId: number;
  outcome: 'victory' | 'loss';
  runMode: string;
  /** 去重后的基础牌名（已去掉升级 + 后缀）。 */
  cards: string[];
}

export interface Sts2PlaystyleWindow {
  character: string;
  runMode: string;
  scope: 'mode' | 'all';
  mode_run_count: number;
  total_run_count: number;
  runs: Sts2PlaystyleWindowRun[];
  cardCounts: Map<string, number>;
  cardRarities: Map<string, string>;
}

export interface Sts2PlaystyleContributionResult {
  card: string;
  role: 'exempt' | 'damage';
  passed: boolean;
  reason: string;
  plays: number;
  draws: number;
  play_rate: number | null;
  held_battles: number;
  played_battles: number;
  damage_contribution: number;
  damage_share: number;
  damage_rank: number | null;
  degraded?: boolean;
}

export interface Sts2PlaystyleContributionReport {
  runId: number;
  has_battle_detail: boolean;
  battles: number;
  total_damage: number;
  results: Sts2PlaystyleContributionResult[];
}

export interface Sts2CharacterPlaystyle {
  game_character: string;
  style_summary: string;
  favorites: string[];
  aversions: string[];
  preferred_archetypes: string[];
  draft_style: string;
  route_risk_style: string;
  recent_win_archetypes: string[];
  winning_builds: Sts2WinningBuild[];
  boss_failure_builds: Sts2BossFailureBuild[];
  staple_cards: Sts2StapleCard[];
  win_runs: number;
  loss_runs: number;
  source_run_ids: number[];
  revision: number;
  locked_by_operator: boolean;
  updated_at: string;
}

/**
 * 牌风构筑列表的槽位划分：验证池（≥2 胜/败）与观察池（1 胜/败）分开计量。
 * 分开计量的目的是让满槽时新构筑仍有观察位，能靠第二局复现升入验证池；
 * 池内淘汰先比场次、同场次比 `last_run_id`，避免早期旧套路永久占位。
 */
const PLAYSTYLE_BUILD_POOLS = {
  winning: { establishedMin: 2, maxEstablished: 6, maxObservation: 4 },
  bossFailure: { establishedMin: 2, maxEstablished: 3, maxObservation: 1 },
} as const;

/** 组合轴签名：按排序后的前 2 张核心牌区分，避免同轴变体占满槽位。 */
function winningBuildAxisKey(build: Pick<Sts2WinningBuild, 'core_cards'>): string {
  const norm = (s: string) => String(s ?? '').replace(/\++$/u, '').replace(/\s+/gu, '').toLowerCase();
  const cores = [...new Set((build.core_cards ?? []).map(norm).filter(Boolean))].slice(0, 2).sort();
  return cores.length > 0 ? `core:${cores.join('|')}` : '';
}

const PLAYSTYLE_SOURCE_RUN_IDS_LIMIT = 200;
const PLAYSTYLE_WINDOW_RUNS = 40;
const SOLVER_WR_FULL_WEIGHT_RECENT_RUNS = 20;
const SOLVER_WR_DECAY_HALF_LIFE_RUNS = 60;
const SOLVER_WR_MIN_WEIGHT = 0.25;

/** 自家求解器历史胜率时间衰减权重：最近 20 局权重 1，之后按半衰期 60 局指数衰减，下限 0.25。 */
export function sts2SolverRunRecencyWeight(rank: number): number {
  if (!Number.isFinite(rank) || rank <= SOLVER_WR_FULL_WEIGHT_RECENT_RUNS - 1) return 1;
  const weight = Math.pow(0.5, (rank - (SOLVER_WR_FULL_WEIGHT_RECENT_RUNS - 1)) / SOLVER_WR_DECAY_HALF_LIFE_RUNS);
  return Math.max(SOLVER_WR_MIN_WEIGHT, Math.round(weight * 10000) / 10000);
}

/** 个人牌风通关构筑的综合排序分：按拉普拉斯平滑胜率折算净胜分，无败局时精确等于 wins。 */
export function sts2WinningBuildRankScore(build: Pick<Sts2WinningBuild, 'wins' | 'losses'>): number {
  const wins = Math.max(0, Number(build.wins) || 0);
  const losses = Math.max(0, Number(build.losses) || 0);
  return Math.round(wins * ((wins + 2) / (wins + losses + 2)) * 1000) / 1000;
}
const PLAYSTYLE_MODE_ISOLATION_MIN_RUNS = 15;
const STAPLE_MIN_WIN_APPEARANCE_RATE = 0.35;
const STAPLE_MIN_WIN_APPEARANCES = 3;
const STAPLE_MAX_CARDS = 8;
const STAPLE_WIN_DECK_TOP_LIMIT = 12;
const STAPLE_CARDS_CACHE_TTL_MS = 60_000;
const PLAYSTYLE_CONTRIBUTION_CACHE_TTL_MS = 60_000;

export const PLAYSTYLE_EXEMPT_PLAY_RATE_MIN = 0.30;
export const PLAYSTYLE_EXEMPT_HELD_RATIO_MIN = 0.40;
export const PLAYSTYLE_DAMAGE_PLAY_RATE_MIN = 0.25;
export const PLAYSTYLE_DAMAGE_HELD_RATIO_MIN = 0.35;
export const PLAYSTYLE_DAMAGE_SHARE_MIN = 0.12;
export const PLAYSTYLE_DAMAGE_TOP_RANK = 3;

/**
 * 牌风构筑的近期活跃度权重：按 `last_run_id` 在最近对局列表中的距离衰减。
 * 最近 6 局内权重 1；30 局左右降到约 0.4；40 局以外衰减到 0.3。
 * 未提供对局列表或缺少 `last_run_id` 时不衰减（兼容旧数据）。
 */
export function sts2PlaystyleActivityWeight(
  lastRunId: number | undefined,
  recentRunIds: readonly number[],
): number {
  if (!recentRunIds.length) return 1;
  if (typeof lastRunId !== 'number' || !Number.isSafeInteger(lastRunId) || lastRunId <= 0) return 1;
  const index = recentRunIds.indexOf(lastRunId);
  const distance = index >= 0 ? index : recentRunIds.length;
  if (distance <= 6) return 1;
  return Math.max(0.3, Math.round((1 - (distance - 6) * 0.025) * 100) / 100);
}

/** 折叠空白并按上限优雅断句：优先在后半段句末标点收尾，其次在逗号/顿号处断句并补句号，避免硬切半截字。 */
export function clipPlaystyleText(value: unknown, max: number): string {
  const s = typeof value === 'string' ? value.replace(/\s+/gu, ' ').trim() : '';
  if (!s) return '';
  const chars = Array.from(s);
  if (chars.length <= max) return s;
  const head = chars.slice(0, max);
  const minCut = Math.floor(max * 0.55);
  for (let i = head.length - 1; i >= minCut; i--) {
    if (/[。！？；;]/u.test(head[i])) {
      return head.slice(0, i + 1).join('').trim();
    }
  }
  for (let i = head.length - 1; i >= minCut; i--) {
    if (/[，,、]/u.test(head[i])) {
      const prefix = head.slice(0, i).join('').trim();
      return prefix ? `${prefix}。` : head.join('').trim();
    }
  }
  return head.join('').trim();
}

export interface Sts2StoredStrategyExperience {
  experience_id: string;
  decision_type: string;
  supporting_runs: number;
  challenging_runs: number;
  source_run_ids: string;
  confidence: 'low' | 'medium' | 'high';
  status: 'active' | 'retired';
  counterexample: string;
  lesson_text: string;
  reasoning_text: string;
  updated_at: string;
}

/** 复盘合并候选：只带模型判重所需的字段，控制提示词体积。 */
export interface Sts2ReviewExperienceCandidate {
  experience_id: string;
  decision_type: string;
  confidence: 'low' | 'medium' | 'high';
  supporting_runs: number;
  principle: string;
}

/** 通过适用条件筛选后的经验；`manual_review_needed` 表示有条件因资料缺失无法判定。 */
export interface Sts2MatchedStrategyExperience extends Sts2StoredStrategyExperience {
  manual_review_needed: boolean;
  checks: string[];
  /** 仅单局低置信度、通过局内试错位放行的待验证经验。 */
  trial?: boolean;
  /** 经验来源：群聊沉淀（audience）或局后自学习（self）。 */
  source?: 'audience' | 'self';
  /** 若经验源自特定群友建议，附带其昵称。 */
  speaker?: string;
}

export interface Sts2RunLearningFeedback {
  source: 'audience' | 'self';
  topic: string;
  outcome: string;
  reason: string;
}

/** 单局内活手册规则采纳足迹（联表规则本身元数据，供赛后复盘与终局战报使用）。 */
export interface Sts2PlaybookApplicationRecord {
  run_id: number;
  decision_id: string;
  rule_id: string;
  decision_type: string;
  floor: number;
  chosen_label: string;
  verdict: string | null;
  verdict_reason: string;
  scope_kind: Sts2PlaybookScopeKind;
  scope_key: string;
  source_kind: Sts2PlaybookSourceKind;
  rule_text: string;
  status: 'active' | 'retired';
  confirmed_count: number;
  challenged_count: number;
}

/** 本局连贯计划：历史决策、最近一次整幕路线、构筑纲领、取舍与改线记录。 */
export interface Sts2RunContinuity {
  history: Array<{ act: number; floor: number; decision_type: string; choice: string; reason: string }>;
  current_plan: {
    as_of?: { decision_type: string; act: number; floor: number };
    playbook?: { act: number; updated_floor: number; summary: string };
    route?: { summary: string; reason: string; floor: number };
    build?: { summary: string; reason: string; floor: number };
    /** 本局主轴切换轨迹：只记「换掉 ≥2 张核心牌并补进 ≥2 张新牌」的实质改线。 */
    pivot_history?: Sts2BuildPivot[];
    recent_revisions?: Array<{ floor: number; summary: string; reason: string }>;
  };
}

/** 一次主轴切换：在哪层、从哪套核心换到哪套核心。 */
export interface Sts2BuildPivot {
  floor: number;
  from: string;
  to: string;
}

function clampChars(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : text;
}

/** 取 playbook 文本里的「核心：」一句；没有该前缀时退回全文。 */
export function extractSts2PlaybookCore(text: string): string {
  const cleaned = String(text ?? '')
    .replace(/^\[第\d+层更新\]\s*/u, '')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!cleaned) return '';
  const matched = cleaned.match(/核心[:：]\s*([^｜|]+)/u);
  return (matched ? matched[1] : cleaned).trim();
}

/** 从自由文本里提取牌名（最长匹配优先，命中即跳过，避免短名切碎长名）。 */
export function extractSts2CardNames(text: string): Set<string> {
  const source = String(text ?? '');
  const found = new Set<string>();
  if (!source) return found;
  const dict = sts2CardNameList();
  for (let i = 0; i < source.length;) {
    let hit = '';
    for (const name of dict) {
      if (name.length > source.length - i) continue;
      if (source.startsWith(name, i)) {
        hit = name;
        break;
      }
    }
    if (hit) {
      found.add(hit);
      i += hit.length;
    } else {
      i += 1;
    }
  }
  return found;
}

/**
 * 主轴切换判定：相邻两版纲领的核心句里，上一版被换掉 ≥2 张核心牌、同时补进 ≥2 张新牌，
 * 才算「另起一条轴」；只换一件或补一件属于同一体系的正常演进，不记入轨迹。
 */
export function detectSts2BuildPivotHistory(
  entries: Array<{ floor: number; text: string }>,
  limit = 3,
): Sts2BuildPivot[] {
  const pivots: Sts2BuildPivot[] = [];
  let prev: { core: string; cards: Set<string> } | null = null;
  for (const entry of entries) {
    const core = extractSts2PlaybookCore(entry.text);
    if (!core) continue;
    const cards = extractSts2CardNames(core);
    if (prev) {
      const previous = prev;
      const dropped = [...previous.cards].filter(name => !cards.has(name));
      const added = [...cards].filter(name => !previous.cards.has(name));
      if (dropped.length >= 2 && added.length >= 2) {
        pivots.push({ floor: entry.floor, from: clampChars(previous.core, 40), to: clampChars(core, 40) });
      }
    }
    prev = { core, cards };
  }
  return pivots.slice(-limit);
}

/** 尚未验证的教学判断；供决策提示词按当前幕次引用。 */
export interface Sts2PendingTeachingCheck {
  issue_id: string;
  kind: string;
  status: string;
  question: string;
  hypothesis: string;
  next_check: string;
  act: number | null;
  floor: number | null;
  /** 若可定位到具体群友，附带其昵称。 */
  speaker?: string;
}

function sanitizeAudienceSpeaker(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/gu, ' ').trim();
  if (!cleaned || /^(?:群友|群里|玩家|观众|弹幕|未知|unknown)$/iu.test(cleaned)) return undefined;
  return Array.from(cleaned).slice(0, 40).join('');
}

/** 从教学上下文、问题正文或活手册 rationale 中提取具体的群友昵称（泛称与非人名自动忽略）。 */
export function extractSts2AudienceSpeaker(input: {
  contextJson?: string | null;
  question?: string | null;
  rationale?: string | null;
}): string | undefined {
  if (input.contextJson) {
    try {
      const ctx = JSON.parse(input.contextJson) as { speaker?: unknown; teaching?: { speaker?: unknown } };
      const fromCtx = sanitizeAudienceSpeaker(ctx?.teaching?.speaker ?? ctx?.speaker);
      if (fromCtx) return fromCtx;
    } catch { /* 上下文非合法 JSON 时继续尝试正文匹配 */ }
  }
  if (input.question) {
    const qMatch = String(input.question).trim().match(/^([^（(\s:：]{1,30})[（(]qq:\d+[）)]/u);
    const fromQ = sanitizeAudienceSpeaker(qMatch?.[1]);
    if (fromQ) return fromQ;
  }
  if (input.rationale) {
    const rMatch = String(input.rationale).trim().match(/[（(]([^（）()]{1,40})[）)]\s*$/u);
    const candidate = rMatch?.[1]?.trim();
    if (candidate && !/supporting_runs|不如|争议|群聊|复盘|验证|效果|消耗|伤害/u.test(candidate)) {
      const fromR = sanitizeAudienceSpeaker(candidate);
      if (fromR) return fromR;
    }
  }
  return undefined;
}

/** 单次局外决策的执行痕迹：模型、预算、耗时、重试与端点回落。 */
export interface Sts2DecisionTrace {
  decision_id: string;
  run_id: number;
  decision_type: string;
  act: number;
  floor: number;
  backend: string;
  model: string | null;
  status: string;
  prompt_chars: number;
  query_rounds: number;
  queries_json?: string | null;
  elapsed_ms: number;
  attempts: number;
  fallback: string | null;
  detail: string | null;
  created_at: string;
}

export interface Sts2ChatRunHistoryEntry {
  run_id: number;
  seed: string;
  character: string;
  ascension: number | null;
  mode: string;
  outcome: string;
  completed_at: string;
  scope: 'same_conversation' | 'conversation_unrecorded';
}

export interface Sts2ModeCharacterStreakStats {
  character: string;
  total: number;
  wins: number;
  losses: number;
  currentStreakType: 'victory' | 'loss';
  currentStreak: number;
  bestWinStreak: number;
}

export interface Sts2ModeRunStats {
  mode: string;
  modeLabel: string;
  total: number;
  wins: number;
  losses: number;
  countsForStreak: boolean;
  currentStreakType: 'victory' | 'loss';
  currentStreak: number;
  bestWinStreak: number;
  byCharacter: Sts2ModeCharacterStreakStats[];
}

export type EnrichedSts2HistoryEntry = Sts2HistoryEntry & {
  run_mode: string;
  mode_label: string;
  owned_by_agent: boolean;
  mode_note?: string;
};

/** 统一格式化对局模式展示文案：恐惧/极速模式绝不与标准进阶等级混写。 */
export function formatSts2ModeLabel(runMode: string | null | undefined, ascension?: number | null): string {
  const mode = String(runMode || 'standard').trim().toLowerCase();
  if (mode === 'dread') return '恐惧模式';
  if (mode === 'blitz') return '极速模式';
  if (mode === 'custom') return '自定义模式';
  if (mode === 'daily') return '每日挑战';
  return typeof ascension === 'number' && Number.isFinite(ascension) ? `标准模式（进阶 ${ascension}）` : '标准模式';
}

export interface Sts2CombatCardAggregate {
  cardId: string;
  name: string;
  type: string;
  /** 卡组快照给出的稀有度；v1 报文缺该字段时为空串。 */
  rarity: string;
  heldBattles: number;
  playedBattles: number;
  plays: number;
  draws: number;
  exhausts: number;
  damageContribution: number;
  defenseContribution: number;
  damageAmplified: number;
  hpContribution: number;
  energySpent: number;
  /** 以下五项只在 v2 报文（`impacts.cards`）中有值，v1 历史缺测保持 0。 */
  damagePrevented: number;
  blockGained: number;
  healingContribution: number;
  overkill: number;
  discards: number;
  /** 出手率 = plays / draws；一次都没抽到过时为 null。 */
  playRate: number | null;
}

/** 死抽口径：抽到过却没有转化（未打出也未消耗），或抽到多次仍极少打出。 */
export function isSts2DeadDrawCard(
  card: Pick<Sts2CombatCardAggregate, 'draws' | 'plays' | 'exhausts'> & { rarity?: string; type?: string },
): boolean {
  // 诅咒/状态本就打不出，令牌类卡又常常没有元数据：都不是「卡组纪律」问题，不能当死抽警告。
  if (/curse|status/iu.test(`${card.rarity ?? ''} ${card.type ?? ''}`)) return false;
  if (!card.rarity && !card.type) return false;
  return (card.draws >= 2 && card.plays === 0 && card.exhausts === 0)
    || (card.draws >= 4 && card.plays / card.draws <= 0.15);
}

/** 半死抽口径：非诅咒/状态/衍生令牌卡，未触发 dead_draw 且抽到 >= 5 次时出手率低于 25%。 */
export function isSts2LowPlayRateCard(
  card: Pick<Sts2CombatCardAggregate, 'draws' | 'plays' | 'exhausts'> & { rarity?: string; type?: string },
): boolean {
  if (/curse|status/iu.test(`${card.rarity ?? ''} ${card.type ?? ''}`)) return false;
  if (!card.rarity && !card.type) return false;
  if (isSts2DeadDrawCard(card)) return false;
  return card.draws >= 5 && card.plays / card.draws < 0.25;
}

/** 一位小数，避免把浮点噪声写进 Prompt。 */
function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * 压缩单卡聚合为 Prompt 可读形状：去掉恒零字段、缩短键名，控制注入体积。
 * 细分贡献（有效生命伤害、实际挡伤、格挡产出）与主指标几乎同值时只留主指标，避免同义重复。
 */
export function compactSts2CombatCard(card: Sts2CombatCardAggregate): Record<string, unknown> {
  return {
    card: card.name || card.cardId,
    id: card.cardId,
    plays: card.plays,
    draws: card.draws,
    ...(card.playRate !== null ? { play_rate: card.playRate } : {}),
    battles: card.heldBattles,
    ...(card.damageContribution > 0 ? { dmg: round1(card.damageContribution) } : {}),
    ...(card.defenseContribution > 0 ? { def: round1(card.defenseContribution) } : {}),
    ...(card.hpContribution > 0 && Math.abs(card.hpContribution - card.damageContribution) > 1 ? { hp: round1(card.hpContribution) } : {}),
    ...(card.damagePrevented > 0 && Math.abs(card.damagePrevented - card.defenseContribution) > 1 ? { prevented: round1(card.damagePrevented) } : {}),
    ...(card.blockGained > 0 && Math.abs(card.blockGained - card.defenseContribution) > 1 ? { block: round1(card.blockGained) } : {}),
    ...(card.energySpent > 0 ? { energy: round1(card.energySpent) } : {}),
    ...(card.damageAmplified > 0 ? { amp: round1(card.damageAmplified) } : {}),
    ...(card.healingContribution > 0 ? { heal: round1(card.healingContribution) } : {}),
    ...(card.overkill > 0 ? { overkill: round1(card.overkill) } : {}),
    ...(card.exhausts > 0 ? { exhausts: card.exhausts } : {}),
    ...(card.discards > 0 ? { discards: card.discards } : {}),
  };
}

/**
 * 牌风贡献校验的卡牌定位：
 * - exempt（增伤/乘区/功能/防御/能力）：Power、Skill，或牌面/关键词涉及易伤、虚弱、增伤、力量、敏捷、格挡、
 *   抽牌、检索、产费、减费、保留、扎穿等；豁免伤害占比，只校验是否真的打出去。
 * - damage（纯输出/终结攻击）：其余 Attack 牌；必须非死抽且实际扛输出。
 */
const PLAYSTYLE_EXEMPT_KEYWORDS = /易伤|虚弱|增伤|力量|敏捷|格挡|抽牌(?!堆)|抽\s*\d+\s*张|检索|产费|减费|减耗|能量|保留|扎穿|消耗|施加|给予|中毒|铸造|锻造|升级|强化|复制|回手|弃牌|护甲/u;

export function classifyPlaystyleCardRole(meta: {
  name?: string;
  type?: string;
  description?: string;
}): 'exempt' | 'damage' {
  const type = String(meta.type ?? '').toLowerCase();
  if (type.includes('power') || type.includes('skill')) return 'exempt';
  const text = `${meta.name ?? ''} ${meta.description ?? ''}`;
  if (PLAYSTYLE_EXEMPT_KEYWORDS.test(text)) return 'exempt';
  if (type.includes('attack')) return 'damage';
  if (meta.description && /伤害/u.test(meta.description)) return 'damage';
  return 'exempt';
}

function normalizePlaystyleCardName(raw: unknown): string {
  return String(raw ?? '').replace(/\++$/u, '').trim();
}

const VALID_LEARNING_KINDS = new Set(['mechanism', 'strategy', 'valuation', 'operation', 'unclassified']);
const CONVERSATION_ID_RE = /^qq_(?:group|private):[1-9]\d{0,19}$/u;
const cardKey = (value: unknown): string => String(value ?? '').replace(/^CARD[.:]/iu, '').toUpperCase();
const bounded = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= max;

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return (JSON.parse(raw) as T) ?? fallback;
  } catch {
    return fallback;
  }
}

/**
 * 经验置信度只由跨局计数决定：反例必须先被支持压过，才谈得上晋升。
 * `sup >= 2` 而无视 `chal` 会让被反复证伪的经验停在 medium，这里不允许。
 */
export function sts2ExperienceConfidence(supporting: number, challenging: number): 'low' | 'medium' | 'high' {
  if (supporting >= 3 && challenging === 0) return 'high';
  if (supporting >= 2 && supporting > challenging) return 'medium';
  return 'low';
}

/** 反例数量压过支持（且至少两条）时，这条经验不再具备指导价值。 */
export function sts2ExperienceRetired(supporting: number, challenging: number): boolean {
  return challenging >= 2 && challenging >= supporting;
}

/** 原则文本归一化：去模板标签、标点与空白，取前 80 字，作为跨局比较的口径。 */
export function normalizeSts2Principle(text: unknown): string {
  const raw = typeof text === 'string' ? text : '';
  return raw
    .replace(/【[^】]*】/gu, '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{Letter}\p{Number}]+/gu, '')
    .slice(0, 80);
}

/** 归一化原则的二元组 Dice 相似度；用于兜底判断两条经验是否同一条原则。 */
export function sts2PrincipleSimilarity(left: string, right: string): number {
  if (!left || !right) return 0;
  if (left === right) return 1;
  if (left.length < 6 || right.length < 6) return 0;
  const grams = (value: string): Set<string> => {
    const set = new Set<string>();
    for (let i = 0; i + 1 < value.length; i += 1) set.add(value.slice(i, i + 2));
    return set;
  };
  const a = grams(left);
  const b = grams(right);
  let shared = 0;
  for (const gram of a) if (b.has(gram)) shared += 1;
  return (2 * shared) / (a.size + b.size);
}

const PRINCIPLE_MERGE_THRESHOLD = 0.75;

export interface Sts2SolverCardWinRateItem {
  cardId: string;
  name: string;
  runs: number;
  wins: number;
  wr: number;
  wrDelta: number;
  /** 过本幕存活率与相对当幕基线的差值（仅 act 1/2 口径计算）。 */
  actWr?: number;
  actWrDelta?: number;
}

export interface Sts2SolverRelicWinRateItem {
  relicId: string;
  runs: number;
  wins: number;
  wr: number;
  wrDelta: number;
  /** 过本幕存活率与相对当幕基线的差值（仅 act 1/2 口径计算）。 */
  actWr?: number;
  actWrDelta?: number;
}

export interface Sts2SolverCardWinRateSnapshot {
  character: string;
  runMode: string;
  ascension: number;
  totalRuns: number;
  wins: number;
  baselineWr: number;
  /** 当幕基线过幕存活率（仅 act 1/2 口径计算）。 */
  baselineActWr?: number;
  cards: Map<string, Sts2SolverCardWinRateItem>;
  relics: Map<string, Sts2SolverRelicWinRateItem>;
}

function normalizeSolverRelicId(rawId: unknown): string {
  const s = typeof rawId === 'string' ? rawId.trim() : '';
  if (!s) return '';
  const tail = s.includes('.') ? s.slice(s.lastIndexOf('.') + 1) : s;
  return tail.replace(/^RELIC\./iu, '').trim().toUpperCase();
}

const SOLVER_CARD_WR_CACHE_TTL_MS = 60_000;
const SOLVER_EXCLUDED_STATUS_CURSE_IDS = new Set([
  'ASCENDERS_BANE', 'WOUND', 'DAZED', 'SLIMED', 'BURN', 'INJURY', 'CLUMSINESS',
  'DECAY', 'DOUBT', 'NORMALITY', 'PAIN', 'PARASITE', 'REGRET', 'SHAME', 'WRITHE',
  'CALLING', 'WITHER',
]);
const SOLVER_EXCLUDED_STATUS_CURSE_NAMES = /^(?:进阶之灾|呼唤|凋萎|伤口|晕眩|黏液|灼伤|受伤|笨拙|腐朽|疑虑|凡庸|疼痛|寄生|悔恨|羞愧|缠绕)$/u;

function isExcludedSolverCard(
  cardId: string,
  name: string,
  type: string | undefined,
  rarity: string | undefined,
  inDeck: boolean,
): boolean {
  const id = cardKey(cardId);
  const baseName = name.replace(/\++$/u, '').trim();
  const baseId = id.replace(/_(IRONCLAD|SILENT|DEFECT|NECROBINDER|REGENT|FOOL|DEPRIVED|WATCHER)$/u, '');
  if (baseId === 'STRIKE' || baseId === 'DEFEND' || baseName === '打击' || baseName === '防御') return true;
  if (SOLVER_EXCLUDED_STATUS_CURSE_IDS.has(id) || SOLVER_EXCLUDED_STATUS_CURSE_NAMES.test(baseName)) return true;
  if (/curse|status|token/iu.test(`${type ?? ''} ${rarity ?? ''}`)) return true;
  if (!inDeck && !type && !rarity) return true;
  return false;
}

export class Sts2LocalStore {
  private readonly db: DatabaseSync;
  private readonly characterId: number;
  private readonly ownershipSnapshotPath: string;
  private readonly pendingRecalledByDecisionId = new Map<string, string>();
  private readonly solverCardWinRateCache = new Map<string, { atMs: number; data: Sts2SolverCardWinRateSnapshot | null }>();
  private readonly playstyleWindowCache = new Map<string, { atMs: number; data: Sts2PlaystyleWindow | null }>();
  private readonly stapleCardsCache = new Map<string, { atMs: number; data: Sts2StapleCardSnapshot | null }>();
  private readonly recentPlaystyleRunIdsCache = new Map<string, { atMs: number; data: number[] }>();
  private readonly contributionCache = new Map<string, { atMs: number; data: Sts2PlaystyleContributionReport }>();
  private readonly combatPatternCache = new Map<string, string | null>();
  private readonly battleHpLossCache = new Map<string, { hpStart: number; hpEnd: number; hpLost: number } | null>();
  private closed = false;

  constructor(options: Sts2LocalStoreOptions) {
    mkdirSync(options.dataDir, { recursive: true });
    const dbPath = options.dbPath ?? join(options.dataDir, 'sts2.sqlite');
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = openSqliteDatabase(dbPath);
    initSts2LocalSchema(this.db);
    // Agent 命名空间 ID（用于隔离多个 Agent 实例，与游戏内职业 IRONCLAD/SILENT 等无关；职业字段存于 game_character）。
    this.characterId = options.characterId ?? 1;
    this.ownershipSnapshotPath = options.ownershipSnapshotPath ?? join(options.dataDir, 'agent_run_ownership.json');
    try {
      this.reconcileStrategyExperiences();
    } catch {
      // 校准是维护动作：另一个进程正持有写锁时跳过，下次启动再补。
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  /** 返回并持久化归属当前 Agent 的全部局号列表，供桌面查看器免 3099 端口读取。 */
  getAgentRunIds(): number[] {
    return querySts2AgentRunIds(this.db, this.characterId);
  }

  syncOwnershipSnapshot(): number[] {
    const agentRunIds = this.getAgentRunIds();
    mkdirSync(dirname(this.ownershipSnapshotPath), { recursive: true });
    const tmp = `${this.ownershipSnapshotPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    writeFileSync(tmp, JSON.stringify({ agentRunIds }), 'utf8');
    renameSync(tmp, this.ownershipSnapshotPath);
    return agentRunIds;
  }

  /** 写入已执行的决策快照；与 `POST /sts2/decision` 同语义。 */
  recordDecision(decision: Sts2DecisionMemoryRecord, _recordMemory = true): { stored: boolean; memoryId: null } {
    if (!Number.isSafeInteger(this.characterId) || this.characterId <= 0) throw new Error('无效的 characterId。');
    if (!decision || !/^[\w-]{1,120}$/.test(decision.decisionId)
      || !Number.isSafeInteger(decision.runId) || decision.runId <= 0
      || !bounded(decision.decision, 40) || !bounded(decision.reason, STS2_DECISION_REASON_MAX_CHARS)
      || !Number.isSafeInteger(decision.act) || decision.act < 0 || decision.act > 10
      || !Number.isSafeInteger(decision.floor) || decision.floor < 0 || decision.floor > 1000
      || !decision.executed || decision.receipt?.success !== true
      || !Array.isArray(decision.candidates) || decision.candidates.length === 0 || decision.candidates.length > 128
      || !isSts2StoredDecisionSource(decision.decisionSource)) {
      throw new Error('无效的杀戮尖塔2决策记录');
    }
    const compactState = compactSts2StateForCognitive(decision.state as unknown as Sts2GameState, decision.decision);
    if (typeof decision.playbook === 'string' && decision.playbook.trim()) {
      (compactState as unknown as Record<string, unknown>).build_playbook = {
        text: decision.playbook.trim().slice(0, 120),
        floor: decision.floor,
      };
    }
    const recalledRaw = this.pendingRecalledByDecisionId.get(decision.decisionId) ?? null;
    this.pendingRecalledByDecisionId.delete(decision.decisionId);
    const res = this.db.prepare(`
      INSERT INTO sts2_decision_records (
        decision_id, run_id, character_id, decision_type, act, floor,
        state_json, candidates_json, selected_index, reason, decision_source, memory_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(decision_id) DO NOTHING
    `).run(
      decision.decisionId,
      decision.runId,
      this.characterId,
      decision.decision,
      decision.act,
      decision.floor,
      JSON.stringify(compactState),
      JSON.stringify(decision.candidates.map(c => ({ index: c.index, label: c.label.slice(0, 120) }))),
      decision.selectedIndex,
      decision.reason.trim(),
      decision.decisionSource,
      recalledRaw,
    );
    if (Number(res.changes) > 0) this.syncOwnershipSnapshot();
    return { stored: Number(res.changes) > 0, memoryId: null };
  }

  /** 记录某次决策实际注入的经验 ID，供战后复盘回溯本局召回。 */
  recordRecalledExperiences(decisionId: string, experienceIds: string[]): void {
    const cleanIds = [...new Set(experienceIds.map(id => id.trim()).filter(Boolean))].slice(0, 8);
    if (!decisionId || !cleanIds.length) return;
    const raw = JSON.stringify(cleanIds);
    this.pendingRecalledByDecisionId.set(decisionId, raw);
    if (this.pendingRecalledByDecisionId.size > 200) {
      const oldestKey = this.pendingRecalledByDecisionId.keys().next().value;
      if (oldestKey) this.pendingRecalledByDecisionId.delete(oldestKey);
    }
    this.db.prepare(
      'UPDATE sts2_decision_records SET memory_id = ? WHERE decision_id = ? AND character_id = ?',
    ).run(raw, decisionId, this.characterId);
  }

  /** 聚合本局决策中实际召回注入过的经验 ID 列表（去重）。 */
  readRunRecalledExperienceIds(runId: number): string[] {
    if (!Number.isSafeInteger(runId) || runId <= 0) return [];
    const rows = this.db.prepare(`
      SELECT memory_id FROM sts2_decision_records
      WHERE character_id = ? AND run_id = ? AND memory_id IS NOT NULL AND memory_id <> ''
      ORDER BY act ASC, floor ASC, rowid ASC
    `).all(this.characterId, runId) as Array<{ memory_id: string }>;
    const ids: string[] = [];
    const seen = new Set<string>();
    for (const row of rows) {
      const parsed = safeJsonParse<unknown>(row.memory_id, null);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (typeof item === 'string' && item.trim() && !seen.has(item.trim())) {
            seen.add(item.trim());
            ids.push(item.trim());
          }
        }
      }
    }
    return ids;
  }

  /** 按 ID 批量读取策略经验摘要（用于复盘展示本局召回过的经验）。 */
  readStrategyExperiencesByIds(experienceIds: string[]): Sts2ReviewExperienceCandidate[] {
    const ids = [...new Set(experienceIds.map(id => id.trim()).filter(Boolean))];
    if (!ids.length) return [];
    const placeholders = ids.map(() => '?').join(',');
    const rows = this.db.prepare(`
      SELECT experience_id, decision_type, confidence, supporting_runs, lesson_text
      FROM sts2_strategy_experiences
      WHERE character_id = ? AND experience_id IN (${placeholders})
    `).all(this.characterId, ...ids) as Array<{
      experience_id: string; decision_type: string; confidence: 'low' | 'medium' | 'high';
      supporting_runs: number; lesson_text: string;
    }>;
    return rows.map(row => ({
      experience_id: row.experience_id,
      decision_type: row.decision_type,
      confidence: row.confidence,
      supporting_runs: row.supporting_runs,
      principle: row.lesson_text.slice(0, 120),
    }));
  }

  /** 写入状态/动作/开局委托事实；与 `POST /sts2/fact` 同语义。 */
  recordFact(fact: Sts2RuntimeFact, nowMs = Date.now()): { stored: boolean } {
    if (!Number.isSafeInteger(this.characterId) || this.characterId <= 0) throw new Error('无效的 characterId。');
    if (!Number.isSafeInteger(fact.runId) || fact.runId <= 0
      || !Number.isSafeInteger(fact.observedAtMs) || Math.abs(fact.observedAtMs - nowMs) > 30_000) {
      throw new Error('无效的杀戮尖塔2事实时间或对局 ID');
    }
    const payload = fact.payload;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new Error('无效的杀戮尖塔2事实内容');
    }
    if (fact.kind === 'run_request') {
      const runSessionId = String(payload.run_session_id || '');
      if (!bounded(runSessionId, 200) || !payload.source || typeof payload.source !== 'object') {
        throw new Error('无效的杀戮尖塔2原始开局委托');
      }
      const json = JSON.stringify(payload.source);
      const prior = this.db.prepare(
        'SELECT source_json FROM sts2_run_requests WHERE character_id = ? AND run_id = ? AND run_session_id = ?',
      ).get(this.characterId, fact.runId, runSessionId) as { source_json: string } | undefined;
      if (prior) {
        if (prior.source_json !== json) throw new Error('杀戮尖塔2原始开局委托已绑定，不能覆盖');
        return { stored: false };
      }
      this.db.prepare('INSERT INTO sts2_run_requests VALUES (?, ?, ?, ?, ?)').run(
        this.characterId, fact.runId, runSessionId, json, fact.observedAtMs,
      );
      return { stored: true };
    }
    if (fact.kind === 'state') {
      const stateType = String(payload.stateType || '');
      const summary = String(payload.summary || '').trim();
      if (!/^[a-z_]{2,30}$/.test(stateType) || !summary || summary.length > 2000) {
        throw new Error('无效的杀戮尖塔2状态');
      }
      const cards = Array.isArray(payload.cards) ? payload.cards : [];
      const res = this.db.prepare(`
        INSERT INTO sts2_live_state (character_id, run_id, observed_at_ms, state_type, summary, is_streaming, is_playing, cards_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(character_id) DO UPDATE SET
          run_id = excluded.run_id,
          observed_at_ms = excluded.observed_at_ms,
          state_type = excluded.state_type,
          summary = excluded.summary,
          is_streaming = excluded.is_streaming,
          is_playing = excluded.is_playing,
          cards_json = excluded.cards_json
        WHERE excluded.observed_at_ms >= sts2_live_state.observed_at_ms
      `).run(
        this.characterId,
        fact.runId,
        fact.observedAtMs,
        stateType,
        summary,
        payload.streaming === true ? 1 : 0,
        (payload.playing ?? payload.streaming) === true ? 1 : 0,
        JSON.stringify(cards),
      );
      return { stored: Number(res.changes) > 0 };
    }
    if (fact.kind === 'action') {
      const receiptId = String(payload.receiptId || '').trim();
      const action = String(payload.action || '').trim();
      const detail = String(payload.detail || '').trim().slice(0, 300);
      if (!/^[\w-]{1,80}$/.test(receiptId) || !/^[a-z_]{2,60}$/.test(action) || typeof payload.success !== 'boolean') {
        throw new Error('无效的杀戮尖塔2操作回执');
      }
      const res = this.db.prepare(`
        INSERT OR IGNORE INTO sts2_action_receipts
          (receipt_id, character_id, run_id, observed_at_ms, action, success, detail)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(receiptId, this.characterId, fact.runId, fact.observedAtMs, action, payload.success ? 1 : 0, detail);
      if (Number(res.changes) > 0 && payload.success) this.syncOwnershipSnapshot();
      return { stored: Number(res.changes) > 0 };
    }
    throw new Error('无效的杀戮尖塔2事实类型');
  }

  /** 写入并幂等校验战斗出牌与律析统计；与 `POST /sts2/combat-usage` 同协议。 */
  recordCardUsage(runId: number, battles: Sts2UsageBattle[]): Sts2UsageReceipt[] {
    if (!Number.isSafeInteger(this.characterId) || this.characterId <= 0) throw new Error('无效的 characterId。');
    if (!Number.isSafeInteger(runId) || runId < 1 || !Array.isArray(battles) || !battles.length || battles.length > 20) {
      throw new Error('invalid STS2 card usage batch');
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.contributionCache.clear();
      const selectExisting = this.db.prepare(
        'SELECT * FROM sts2_card_usage_battles WHERE character_id = ? AND run_id = ? AND room_key = ?',
      );
      const upsert = this.db.prepare(`
        INSERT INTO sts2_card_usage_battles VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(character_id, run_id, room_key) DO UPDATE SET
          attempt_generation = excluded.attempt_generation,
          collector_epoch = excluded.collector_epoch,
          attempt_id = excluded.attempt_id,
          revision = excluded.revision,
          status = excluded.status,
          coverage = excluded.coverage,
          control_source = excluded.control_source,
          observed_at = excluded.observed_at,
          payload_json = excluded.payload_json
      `);

      const receipts = battles.map((raw): Sts2UsageReceipt => {
        const base: Sts2UsageReceipt = {
          roomKey: raw?.roomKey ?? '',
          attemptGeneration: raw?.attemptGeneration ?? 0,
          collectorEpoch: raw?.collectorEpoch ?? '',
          attemptId: raw?.attemptId ?? '',
          revision: raw?.revision ?? 0,
          accepted: false,
          reason: 'invalid',
        };
        if (!isSts2UsageBattle(raw)) return base;
        const old = selectExisting.get(this.characterId, runId, raw.roomKey) as {
          attempt_generation: number; collector_epoch: string; attempt_id: string;
          revision: number; status: string; payload_json: string;
        } | undefined;
        if (old) {
          const currentAttempt = {
            attemptGeneration: old.attempt_generation,
            collectorEpoch: old.collector_epoch,
            attemptId: old.attempt_id,
          };
          if (raw.attemptGeneration < old.attempt_generation) {
            return { ...base, reason: 'old_generation', currentAttempt };
          }
          if (raw.attemptGeneration === old.attempt_generation) {
            if (raw.collectorEpoch !== old.collector_epoch || raw.attemptId !== old.attempt_id) {
              return { ...base, reason: 'identity_conflict', currentAttempt };
            }
            if (raw.revision < old.revision) return { ...base, reason: 'old_revision' };
            if (raw.revision === old.revision) {
              return JSON.stringify(raw) === old.payload_json
                ? { ...base, accepted: true, reason: 'duplicate' }
                : { ...base, reason: 'revision_conflict' };
            }
            if (old.status !== 'active' && raw.status === 'active') {
              return { ...base, reason: 'terminal_attempt' };
            }
          }
        }
        upsert.run(
          this.characterId, runId, raw.roomKey, raw.attemptGeneration, raw.collectorEpoch, raw.attemptId,
          raw.revision, raw.status, raw.coverage, raw.controlSource, raw.observedAt, JSON.stringify(raw),
        );
        return { ...base, accepted: true, reason: 'stored' };
      });
      this.db.exec('COMMIT');
      return receipts;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  getRunCardUsage(runId: number): Sts2UsageBattle[] {
    if (!Number.isSafeInteger(runId)) return [];
    const rows = this.db.prepare(
      'SELECT payload_json FROM sts2_card_usage_battles WHERE character_id = ? AND run_id = ? ORDER BY room_key',
    ).all(this.characterId, runId) as Array<{ payload_json: string }>;
    return rows.map(r => JSON.parse(r.payload_json) as Sts2UsageBattle);
  }

  /**
   * 取某一层刚打完那场战斗的单卡归因：Boss/精英战报靠它说清「这场是谁打下来的」，
   * 而不是每场都复述同一组血量数字。按载荷里的 act/floor 定位，不依赖 room_key 的拼法。
   */
  getBattleUsage(runId: number, act: number, floor: number): Sts2UsageBattle | undefined {
    if (!Number.isSafeInteger(runId) || !Number.isSafeInteger(act) || !Number.isSafeInteger(floor) || act < 1 || floor < 1) return undefined;
    const row = this.db.prepare(
      `SELECT payload_json FROM sts2_card_usage_battles
       WHERE character_id = ? AND run_id = ?
         AND json_extract(payload_json, '$.context.act') = ?
         AND json_extract(payload_json, '$.context.floor') = ?
       ORDER BY revision DESC LIMIT 1`,
    ).get(this.characterId, runId, act, floor) as { payload_json: string } | undefined;
    return row ? safeJsonParse<Sts2UsageBattle | undefined>(row.payload_json, undefined) : undefined;
  }

  /** 落库终局战报并刷新归属快照；deferReview=true 时保留 pending 等本地复盘完成。 */
  recordRunReport(
    report: RunRecapReport,
    options?: { deferReview?: boolean },
  ): { stored: boolean; reportStored: boolean; reviewPending: boolean } {
    if (!Number.isSafeInteger(this.characterId) || this.characterId <= 0) throw new Error('无效的 characterId。');
    if (!report || !Number.isSafeInteger(report.runId) || report.runId <= 0
      || !['victory', 'loss'].includes(report.outcome) || !bounded(report.character, 120)) {
      throw new Error('无效的杀戮尖塔2战报');
    }
    const deferReview = options?.deferReview === true;
    this.playstyleWindowCache.clear();
    this.stapleCardsCache.clear();
    this.recentPlaystyleRunIdsCache.clear();
    this.contributionCache.clear();
    const existing = this.db.prepare(
      'SELECT outcome, review_status FROM sts2_run_learning WHERE run_id = ?',
    ).get(report.runId) as { outcome: string; review_status: string } | undefined;

    if (!existing) {
      this.db.prepare(`
        INSERT INTO sts2_run_learning (run_id, character_id, outcome, report_json, review_status)
        VALUES (?, ?, ?, ?, ?)
      `).run(report.runId, this.characterId, report.outcome, JSON.stringify(report), deferReview ? 'pending' : 'complete');
      this.syncOwnershipSnapshot();
      try { this.pruneHistory(); } catch { /* 清理历史载荷失败不阻断战报落库 */ }
      return { stored: true, reportStored: true, reviewPending: deferReview };
    }
    this.db.prepare(`
      UPDATE sts2_run_learning
      SET outcome = ?, report_json = ?, updated_at = CURRENT_TIMESTAMP
      WHERE run_id = ?
    `).run(report.outcome, JSON.stringify(report), report.runId);
    this.syncOwnershipSnapshot();
    try { this.pruneHistory(); } catch { /* 清理历史载荷失败不阻断战报落库 */ }
    const pending = deferReview && existing.review_status !== 'complete';
    return { stored: false, reportStored: true, reviewPending: pending };
  }

  private readLiveStateScope(): { gameCharacter: string | null; runMode: string | null } {
    const live = this.db.prepare(
      'SELECT run_id FROM sts2_live_state WHERE character_id = ?',
    ).get(this.characterId) as { run_id: number } | undefined;
    if (!live?.run_id) return { gameCharacter: null, runMode: null };
    const dec = this.db.prepare(
      'SELECT state_json FROM sts2_decision_records WHERE character_id = ? AND run_id = ? ORDER BY rowid DESC LIMIT 1',
    ).get(this.characterId, live.run_id) as { state_json: string } | undefined;
    if (!dec?.state_json) return { gameCharacter: null, runMode: null };
    return extractScopeFromState(safeJsonParse<Sts2GameState | null>(dec.state_json, null));
  }

  /** 按保留局数与天数窗口清理早期决策大载荷、动作回执与痕迹，防止 SQLite 无限膨胀。 */
  pruneHistory(options: { keepRuns?: number; maxAgeDays?: number } = {}): {
    deletedDecisions: number;
    deletedReceipts: number;
    deletedTraces: number;
  } {
    const keepRuns = Math.max(1, options.keepRuns ?? 60);
    const maxAgeDays = Math.max(1, options.maxAgeDays ?? 30);
    const recentRows = this.db.prepare(`
      SELECT run_id FROM sts2_run_learning
      WHERE character_id = ?
      ORDER BY run_id DESC
      LIMIT ?
    `).all(this.characterId, keepRuns) as Array<{ run_id: number }>;
    const keepIds = recentRows.map(r => r.run_id).filter(id => Number.isSafeInteger(id) && id > 0);
    const keepClause = keepIds.length ? `AND run_id NOT IN (${keepIds.map(() => '?').join(',')})` : '';
    const ageExpr = `-${maxAgeDays} days`;
    const cutoffMs = Date.now() - maxAgeDays * 86_400_000;

    const decRes = this.db.prepare(`
      DELETE FROM sts2_decision_records
      WHERE character_id = ? AND created_at < datetime('now', ?) ${keepClause}
    `).run(this.characterId, ageExpr, ...keepIds);
    const rcptRes = this.db.prepare(`
      DELETE FROM sts2_action_receipts
      WHERE character_id = ? AND observed_at_ms < ? ${keepClause}
    `).run(this.characterId, cutoffMs, ...keepIds);
    const traceRes = this.db.prepare(`
      DELETE FROM sts2_decision_traces
      WHERE created_at < datetime('now', ?) ${keepClause}
    `).run(ageExpr, ...keepIds);
    return {
      deletedDecisions: Number(decRes.changes),
      deletedReceipts: Number(rcptRes.changes),
      deletedTraces: Number(traceRes.changes),
    };
  }

  /** 管理聊天驱动的抓牌/强化/路线试行计划（`sts2_plan_trial`）。 */
  handlePracticePlan(
    args: Record<string, unknown>,
    scope: Sts2PracticeScope,
    catalog?: readonly Sts2CatalogCardRef[],
  ): unknown {
    if (!Number.isSafeInteger(scope.characterId) || scope.characterId <= 0 || !CONVERSATION_ID_RE.test(scope.conversationId)) {
      throw new Error('无效的试用计划会话');
    }
    const operation = args.operation;
    const intent = String(args.intent_kind || 'acquire_card');
    if (!['acquire_card', 'upgrade_card', 'route_plan'].includes(intent)) {
      throw new Error('无效的试行目标类型');
    }
    if (operation === 'list') {
      return this.db.prepare(`
        SELECT * FROM sts2_practice_plans
        WHERE character_id = ? AND conversation_id = ?
        ORDER BY updated_at DESC, rowid DESC LIMIT 40
      `).all(this.characterId, scope.conversationId);
    }
    if (operation !== undefined && !['save', 'cancel'].includes(String(operation))) {
      throw new Error('无效的试用计划操作');
    }
    if (!bounded(args.source_message_id, 128)
      || (intent !== 'route_plan' && !bounded(args.card_id, 100))
      || (operation !== 'cancel' && (!bounded(args.goal, 300) || !bounded(args.applicability, 300) || !bounded(args.observation, 300)))) {
      throw new Error('无效的尖塔试用计划');
    }

    let card = { id: 'ROUTE_PLAN', title: '路线规划', aliases: [] as string[] };
    if (intent !== 'route_plan') {
      const targetKey = cardKey(args.card_id);
      const matched = catalog?.find(item => item.kind === 'cards'
        && (cardKey(item.id) === targetKey || item.title === args.card_id || item.aliases?.includes(String(args.card_id))));
      if (catalog && !matched) {
        throw new Error('试用对象必须是当前源码目录中的卡牌');
      }
      card = matched
        ? { id: cardKey(matched.id), title: matched.title, aliases: matched.aliases ?? [] }
        : { id: targetKey, title: String(args.card_id).trim(), aliases: [] };
      if (scope.sourceText) {
        const lower = scope.sourceText.toLowerCase();
        const names = [card.title, ...card.aliases].filter(n => n.length > 1);
        if (names.length && !names.some(n => lower.includes(n.toLowerCase()))) {
          throw new Error('试用对象未能对应到原始建议消息');
        }
      }
    }

    const existing = this.db.prepare(`
      SELECT * FROM sts2_practice_plans
      WHERE character_id = ? AND conversation_id = ? AND source_message_id = ? AND card_id = ? AND intent_kind = ?
    `).get(this.characterId, scope.conversationId, args.source_message_id, card.id, intent) as {
      id: string; card_name: string; speaker: string; status: string;
      goal: string; applicability: string; observation: string;
    } | undefined;

    if (operation === 'cancel') {
      if (!existing) throw new Error('没有可取消的试用计划');
      this.db.prepare(
        "UPDATE sts2_practice_plans SET status = 'cancelled', adopted_run_id = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
      ).run(existing.id);
      return { id: existing.id, status: 'cancelled', card_name: existing.card_name };
    }

    const goal = String(args.goal).trim();
    const applicability = String(args.applicability).trim();
    const observation = String(args.observation).trim();
    const derivedConds = deriveSts2StrategyConditions(applicability);
    const condChar = derivedConds.find(c => c.path === 'player.character')?.value;
    const condMode = derivedConds.find(c => c.path === 'run.game_mode')?.value;
    const liveScope = this.readLiveStateScope();
    const planCharacter = normalizeSts2GameCharacter(condChar ?? args.game_character)
      ?? (/通用|全职业/u.test(applicability) ? 'ALL' : liveScope.gameCharacter);
    const planMode = normalizeSts2RunMode(condMode ?? args.run_mode)
      ?? (/通用|全模式/u.test(applicability) ? 'ALL' : liveScope.runMode);

    if (existing) {
      const changed = existing.goal !== goal || existing.applicability !== applicability || existing.observation !== observation;
      if (changed || existing.status === 'cancelled') {
        this.db.prepare(`
          UPDATE sts2_practice_plans
          SET goal = ?, applicability = ?, observation = ?, status = 'planned',
              game_character = COALESCE(?, game_character),
              run_mode = COALESCE(?, run_mode),
              adopted_run_id = NULL, acquired_run_id = NULL, acquired_decision_id = NULL, updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(goal, applicability, observation, planCharacter, planMode, existing.id);
      }
      return {
        id: existing.id,
        status: changed || existing.status === 'cancelled' ? 'planned' : existing.status,
        card_name: existing.card_name,
        speaker: existing.speaker,
      };
    }

    const id = randomUUID();
    const speaker = scope.speaker || '群友';
    const participantId = scope.participantId || 'qq:unknown';
    this.db.prepare(`
      INSERT INTO sts2_practice_plans (
        id, character_id, conversation_id, message_id, source_message_id, participant_id, speaker,
        intent_kind, card_id, card_name, goal, applicability, observation, game_character, run_mode
      ) VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id, this.characterId, scope.conversationId, args.source_message_id, participantId, speaker,
      intent, card.id, card.title, goal, applicability, observation, planCharacter, planMode,
    );
    return { id, status: 'planned', card_name: card.title, speaker };
  }

  /** 查询决策上下文与管理学习问题（`sts2_learning`）。 */
  private parseSaveRuleArgs(args: Record<string, unknown>): {
    scopeKind: Sts2PlaybookScopeKind;
    scopeKey: string;
    ruleText: string;
    rationale: string;
    gameCharacter: string;
    runMode: string;
    sourceMessageId: string | null;
  } {
    const ruleText = typeof args.rule_text === 'string' ? args.rule_text.replace(/\s+/gu, ' ').trim() : '';
    if (Array.from(ruleText).length < 4 || Array.from(ruleText).length > 120) {
      throw new Error('活手册守则需提供 4~120 字的明确策略规则');
    }
    if (isShallowSts2Lesson(ruleText)) {
      throw new Error('该规则属于基础常识或泛用套话，不写入活手册');
    }
    if (isRunSnapshotSts2Rule(ruleText)) {
      throw new Error('该规则绑定了单局楼层或当次候选快照，请改写为可跨局复用的前提与结论');
    }
    const scopeKind: Sts2PlaybookScopeKind = args.scope_kind === 'entity' ? 'entity' : 'scene';
    const scopeKey = normalizePlaybookScopeKey(scopeKind, String(args.scope_key ?? (scopeKind === 'scene' ? 'general' : '')));
    if (!scopeKey) throw new Error('缺少有效的场景或实体键');
    const rationale = typeof args.rationale === 'string' ? Array.from(args.rationale.trim()).slice(0, 200).join('') : '';
    const sourceMessageId = args.source_message_id !== undefined ? String(args.source_message_id).trim() || null : null;
    if (args.source_message_id !== undefined && !bounded(args.source_message_id, 128)) {
      throw new Error('无效的原消息ID');
    }
    return {
      scopeKind,
      scopeKey,
      ruleText,
      rationale,
      gameCharacter: normalizeSts2GameCharacter(args.game_character) ?? 'ALL',
      runMode: normalizeSts2RunMode(args.run_mode) ?? 'ALL',
      sourceMessageId,
    };
  }

  /** 将未经源码核实的聊天策略建议登记为待主人审核条目，避免丢失进纯文本笔记。 */
  recordPendingStrategyRule(
    args: Record<string, unknown>,
    scope: { characterId: number; conversationId: string },
  ): { issue_id: string; scope_kind: Sts2PlaybookScopeKind; scope_key: string; status: string; saved_for_review: true } {
    if (!Number.isSafeInteger(scope.characterId) || scope.characterId <= 0 || !CONVERSATION_ID_RE.test(scope.conversationId)) {
      throw new Error('无效的学习问题会话或字段');
    }
    const parsed = this.parseSaveRuleArgs(args);
    const sourceKind = parsed.sourceMessageId ? 'audience' : 'self';
    const runId = args.run_id !== undefined && Number.isSafeInteger(args.run_id) && Number(args.run_id) >= 1
      ? Number(args.run_id)
      : 0;
    const dedupeKey = createHash('sha256').update(JSON.stringify([
      'chat_save_rule',
      sourceKind,
      parsed.sourceMessageId,
      parsed.scopeKind,
      parsed.scopeKey,
      parsed.ruleText,
    ])).digest('hex');
    const prior = this.db.prepare('SELECT issue_id, status FROM sts2_learning_issues WHERE dedupe_key = ?')
      .get(dedupeKey) as { issue_id: string; status: string } | undefined;
    if (prior) {
      return {
        issue_id: prior.issue_id,
        scope_kind: parsed.scopeKind,
        scope_key: parsed.scopeKey,
        status: prior.status,
        saved_for_review: true,
      };
    }
    const issueId = randomUUID();
    this.db.prepare(`
      INSERT INTO sts2_learning_issues (
        issue_id, character_id, dedupe_key, run_id, decision_id, conversation_id,
        source_kind, message_id, source_message_id, kind, question, association, context_json,
        status, hypothesis, next_check, game_character, run_mode
      ) VALUES (?, ?, ?, ?, '', ?, ?, NULL, ?, 'strategy', ?, 'chat_save_rule', ?, 'inconclusive', ?, '等待主人审核后写入活手册', ?, ?)
    `).run(
      issueId,
      this.characterId,
      dedupeKey,
      runId,
      scope.conversationId,
      sourceKind,
      parsed.sourceMessageId,
      parsed.ruleText,
      JSON.stringify({
        scope_kind: parsed.scopeKind,
        scope_key: parsed.scopeKey,
        game_character: parsed.gameCharacter,
        run_mode: parsed.runMode,
      }),
      parsed.rationale || parsed.ruleText,
      parsed.gameCharacter === 'ALL' ? null : parsed.gameCharacter,
      parsed.runMode === 'ALL' ? null : parsed.runMode,
    );
    return {
      issue_id: issueId,
      scope_kind: parsed.scopeKind,
      scope_key: parsed.scopeKey,
      status: 'inconclusive',
      saved_for_review: true,
    };
  }

  handleLearningIssue(
    args: Record<string, unknown>,
    scope: { characterId: number; conversationId: string; isOwner?: boolean },
  ): unknown {
    if (!Number.isSafeInteger(scope.characterId) || scope.characterId <= 0 || !CONVERSATION_ID_RE.test(scope.conversationId)) {
      throw new Error('无效的学习问题会话或字段');
    }
    const allowed = new Set([
      'character_id', 'conversation_id', 'operation', 'source_message_id', 'decision_id',
      'query', 'floor', 'kind', 'question', 'run_id',
      'scope_kind', 'scope_key', 'rule_text', 'rationale', 'game_character', 'run_mode',
    ]);
    if (Object.keys(args).some(k => !allowed.has(k))) throw new Error('无效的学习问题会话或字段');
    const rawRunId = args.run_id;
    if (rawRunId !== undefined && (!Number.isSafeInteger(rawRunId) || Number(rawRunId) < 1)) {
      throw new Error('无效的学习对局');
    }
    const runId: number | null = rawRunId === undefined ? null : Number(rawRunId);

    if (args.operation === 'context') {
      if (args.decision_id !== undefined && !bounded(args.decision_id, 160)) {
        throw new Error('无效的决策编号');
      }
      if (args.query !== undefined && !bounded(args.query, 80)) {
        throw new Error('无效的检索关键词');
      }
      if (args.floor !== undefined && (!Number.isSafeInteger(args.floor) || Number(args.floor) < 0)) {
        throw new Error('无效的楼层参数');
      }
      const decisionId: string | null = args.decision_id === undefined ? null : String(args.decision_id);
      const rawQuery = typeof args.query === 'string' ? args.query.trim() : '';
      const likePattern: string | null = rawQuery
        ? `%${rawQuery.replace(/[\\%_]/gu, ch => `\\${ch}`)}%`
        : null;
      const floorFilter: number | null = args.floor === undefined ? null : Number(args.floor);
      const hasDetailId = Boolean(decisionId);
      const limit = hasDetailId ? 8 : (likePattern || floorFilter !== null ? 10 : 5);
      const rows = this.db.prepare(`
        SELECT decision_id, run_id, decision_type, act, floor, state_json, candidates_json,
               selected_index, reason, decision_source, created_at
        FROM sts2_decision_records
        WHERE character_id = ?
          AND (? IS NULL OR run_id = ?)
          AND (? IS NULL OR decision_id = ?)
          AND (? IS NULL OR floor = ?)
          AND (? IS NULL OR (
            candidates_json LIKE ? ESCAPE '\\'
            OR reason LIKE ? ESCAPE '\\'
            OR decision_type LIKE ? ESCAPE '\\'
            OR state_json LIKE ? ESCAPE '\\'
          ))
        ORDER BY rowid DESC LIMIT ?
      `).all(
        this.characterId,
        runId, runId,
        decisionId, decisionId,
        floorFilter, floorFilter,
        likePattern, likePattern, likePattern, likePattern, likePattern,
        limit,
      ) as Array<{
        decision_id: string; run_id: number; decision_type: string; act: number; floor: number;
        state_json: string; candidates_json: string; selected_index: number; reason: string;
        decision_source: string; created_at: string;
      }>;

      if (!hasDetailId) {
        const decisions = rows.map(row => {
          const state = safeJsonParse<Record<string, any>>(row.state_json, {});
          const player = state.player || {};
          const rawCandidates = safeJsonParse<Array<{ index: number; label: string }>>(row.candidates_json, []);
          const optionPredictions = extractSts2OptionPredictions(state, { compact: true });
          return {
            decision_id: row.decision_id,
            run_id: row.run_id,
            decision_type: row.decision_type,
            state_type: state.state_type ?? null,
            act: row.act,
            floor: row.floor,
            executed_choice: row.selected_index,
            decision_source: row.decision_source,
            candidates: rawCandidates.slice(0, 8).map(c => ({
              index: c.index,
              label: String(c.label || '').replace(/\s+/gu, ' ').trim().slice(0, 60),
            })),
            ...(rawCandidates.length > 8 ? { candidate_count: rawCandidates.length } : {}),
            ...(optionPredictions.length ? { option_predictions: optionPredictions } : {}),
            original_reason: row.reason.length > 200 ? `${row.reason.slice(0, 200)}…` : row.reason,
            state_summary: {
              hp: player.current_hp ?? player.hp ?? null,
              max_hp: player.max_hp ?? null,
              gold: player.gold ?? null,
              deck_size: Array.isArray(player.deck) ? player.deck.length : null,
            },
            details_omitted: true,
          };
        });
        return {
          summary_mode: true,
          details_note: '仅返回最近5条决策摘要（含选项预测摘要）；如需某步完整预测、卡组与原理由，请带 decision_id 再调 context。',
          decisions,
        };
      }

      const decisions = rows.map(row => {
        const state = safeJsonParse<Record<string, any>>(row.state_json, {});
        const player = state.player || {};
        const candidates = safeJsonParse<Array<{ index: number; label: string }>>(row.candidates_json, []);
        const optionPredictions = extractSts2OptionPredictions(state, { compact: false });
        return {
          decision_id: row.decision_id,
          run_id: row.run_id,
          decision_type: row.decision_type,
          act: row.act,
          floor: row.floor,
          executed_choice: row.selected_index,
          decision_source: row.decision_source,
          candidates,
          ...(optionPredictions.length ? { option_predictions: optionPredictions } : {}),
          decision_state: {
            run_session_id: state.run_session_id ?? null,
            act: row.act,
            floor: row.floor,
            hp: player.current_hp ?? player.hp ?? null,
            max_hp: player.max_hp ?? null,
            gold: player.gold ?? null,
            energy_at_snapshot: player.energy ?? null,
            max_energy: player.max_energy ?? null,
            deck: player.deck ?? [],
            relics: player.relics ?? [],
            potions: player.potions ?? [],
            public_boss: state.map?.boss ?? null,
          },
          recorded_execution_reason: row.reason,
          coverage: '本地执行账本记录，已省略未知外部推导。',
        };
      });
      return { decisions };
    }

    if (args.operation === 'playstyle') {
      const charArg = typeof args.game_character === 'string' ? args.game_character.trim() : '';
      if (charArg) {
        const playstyle = this.readCharacterPlaystyle(charArg);
        return { playstyle };
      }
      return { playstyles: this.listCharacterPlaystyles() };
    }

    if (args.operation === 'list') {
      const issues = this.db.prepare(`
        SELECT issue_id, run_id, decision_id, source_kind, kind, question, status,
               hypothesis, next_check, experience_id, association
        FROM sts2_learning_issues
        WHERE character_id = ? AND conversation_id = ? AND (? IS NULL OR run_id = ?)
        ORDER BY updated_at DESC, rowid DESC LIMIT 30
      `).all(this.characterId, scope.conversationId, runId, runId);
      return { issues, playstyles: this.listCharacterPlaystyles() };
    }

    if (args.operation === 'save_rule') {
      const parsed = this.parseSaveRuleArgs(args);
      const sourceKind: Sts2PlaybookSourceKind = scope.isOwner ? 'operator' : (parsed.sourceMessageId ? 'audience' : 'self');
      const applied = this.applyPlaybookOps([{
        op: 'add',
        scopeKind: parsed.scopeKind,
        scopeKey: parsed.scopeKey,
        gameCharacter: parsed.gameCharacter,
        runMode: parsed.runMode,
        ruleText: parsed.ruleText,
        ...(parsed.rationale ? { rationale: parsed.rationale } : {}),
        sourceKind,
      }], { runId: runId ?? undefined });
      return { rule_id: applied.ruleIds[0] ?? null, scope_kind: parsed.scopeKind, scope_key: parsed.scopeKey, saved: true };
    }

    if (args.operation !== 'report' || !bounded(args.decision_id, 160)
      || !bounded(args.question, 800) || !VALID_LEARNING_KINDS.has(String(args.kind))) {
      throw new Error('学习问题需提供明确决策、类型与问题');
    }

    const row = this.db.prepare(
      'SELECT decision_id, run_id, decision_type, act, floor, state_json FROM sts2_decision_records WHERE character_id = ? AND decision_id = ?',
    ).get(this.characterId, args.decision_id) as {
      decision_id: string; run_id: number; decision_type: string; act: number; floor: number; state_json: string;
    } | undefined;

    if (!row || (runId !== null && row.run_id !== runId)) {
      throw new Error('未找到匹配的真实已执行决策');
    }

    const sourceMessageId = args.source_message_id !== undefined ? String(args.source_message_id).trim() : null;
    if (args.source_message_id !== undefined && !bounded(args.source_message_id, 128)) {
      throw new Error('无效的原消息ID');
    }

    const sourceKind = sourceMessageId ? 'audience' : 'self';
    const dedupeKey = createHash('sha256').update(JSON.stringify([
      sourceKind === 'audience' ? null : row.decision_id,
      sourceKind,
      sourceMessageId,
      String(args.question).trim(),
    ])).digest('hex');

    const prior = this.db.prepare('SELECT issue_id, status FROM sts2_learning_issues WHERE dedupe_key = ?')
      .get(dedupeKey) as { issue_id: string; status: string } | undefined;
    if (prior) return { ...prior, created: false };

    const state = safeJsonParse<Record<string, any>>(row.state_json, {});
    const issueId = randomUUID();
    const issueScope = extractScopeFromState(state);
    this.db.prepare(`
      INSERT INTO sts2_learning_issues (
        issue_id, character_id, dedupe_key, run_id, decision_id, conversation_id,
        source_kind, message_id, source_message_id, kind, question, association, context_json,
        game_character, run_mode
      ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, 'explicit_target', ?, ?, ?)
    `).run(
      issueId,
      this.characterId,
      dedupeKey,
      row.run_id,
      row.decision_id,
      scope.conversationId,
      sourceKind,
      sourceMessageId,
      String(args.kind),
      String(args.question).trim(),
      JSON.stringify({
        profession: state.player?.character_id ?? null,
        act: row.act,
        floor: row.floor,
        seed: state.run?.seed ?? null,
        session: state.run_session_id ?? null,
        decision_type: row.decision_type,
      }),
      issueScope.gameCharacter,
      issueScope.runMode,
    );
    return { issue_id: issueId, status: 'open', created: true };
  }

  /** 读取单局终局记录与复盘状态。 */
  readRunLearning(runId: number): {
    run_id: number;
    outcome: string;
    report: RunRecapReport;
    review_status: 'pending' | 'complete';
    review: unknown;
  } | null {
    if (!Number.isSafeInteger(runId) || runId <= 0) return null;
    const row = this.db.prepare(
      'SELECT run_id, outcome, report_json, review_status, review_json FROM sts2_run_learning WHERE run_id = ? AND character_id = ?',
    ).get(runId, this.characterId) as {
      run_id: number; outcome: string; report_json: string; review_status: 'pending' | 'complete'; review_json: string | null;
    } | undefined;
    if (!row) return null;
    return {
      run_id: row.run_id,
      outcome: row.outcome,
      report: safeJsonParse<RunRecapReport>(row.report_json, {} as RunRecapReport),
      review_status: row.review_status,
      review: row.review_json ? safeJsonParse(row.review_json, null) : null,
    };
  }

  /** 读取单局全部已执行决策，按自然顺序排列。 */
  readRunDecisions(runId: number, limit = 240): Sts2StoredDecisionRecord[] {
    if (!Number.isSafeInteger(runId) || runId <= 0) return [];
    return this.db.prepare(`
      SELECT decision_id, run_id, decision_type, act, floor, state_json, candidates_json,
             selected_index, reason, decision_source, created_at
      FROM sts2_decision_records
      WHERE character_id = ? AND run_id = ?
      ORDER BY act ASC, floor ASC, rowid ASC
      LIMIT ?
    `).all(this.characterId, runId, Math.max(1, limit)) as unknown as Sts2StoredDecisionRecord[];
  }

  /**
   * 按战斗数组聚合各卡牌出场、打出及战果贡献统计（由复盘摘要、战斗证据查询与选牌证据共用）。
   *
   * v1 与 v2 报文互斥取源：v1 用 `cards[]`（逐卡手牌流水），v2 用 `impacts.cards`（律析贡献）。
   * 2026-10-16 起 Mod 只发 v2 且 `cards` 恒为空数组，若仍以 `cards` 为唯一枚举源，聚合结果恒为零行。
   */
  private aggregateBattles(
    battles: readonly Sts2UsageBattle[],
    targetCard?: string,
    rawQuery?: string,
    limit?: number,
  ): Sts2CombatCardAggregate[] {
    const byCard = new Map<string, Sts2CombatCardAggregate>();
    for (const battle of battles) {
      const deckMeta = new Map<string, { name: string; type: string; rarity: string }>();
      for (const entry of battle.context?.deck ?? []) {
        const key = cardKey(entry.id);
        if (key && !deckMeta.has(key)) {
          deckMeta.set(key, {
            name: String(entry.name ?? '').trim(),
            type: String(entry.type ?? '').trim(),
            rarity: String(entry.rarity ?? '').trim(),
          });
        }
      }
      const impacts = new Map<string, Sts2CardImpact>();
      for (const imp of resolveBattleCardImpacts(battle)) {
        const key = cardKey(imp.cardId);
        if (key) impacts.set(key, imp);
      }
      const seenInBattle = new Set<string>();
      for (const row of this.battleCardRows(battle, deckMeta, impacts)) {
        const key = row.cardId;
        if (targetCard && key !== targetCard && !(rawQuery && row.name.includes(rawQuery))) continue;
        let agg = byCard.get(key);
        if (!agg) {
          agg = {
            cardId: key,
            name: row.name || key,
            type: row.type,
            rarity: row.rarity,
            heldBattles: 0,
            playedBattles: 0,
            plays: 0,
            draws: 0,
            exhausts: 0,
            damageContribution: 0,
            defenseContribution: 0,
            damageAmplified: 0,
            hpContribution: 0,
            energySpent: 0,
            damagePrevented: 0,
            blockGained: 0,
            healingContribution: 0,
            overkill: 0,
            discards: 0,
            playRate: null,
          };
          byCard.set(key, agg);
        }
        // 同一张牌可能先以卡牌 ID 出现、后由卡组快照补出中文名，取先到的非空值。
        if (!agg.name || agg.name === key) agg.name = row.name || agg.name;
        if (!agg.type && row.type) agg.type = row.type;
        if (!agg.rarity && row.rarity) agg.rarity = row.rarity;
        if (!seenInBattle.has(key)) {
          seenInBattle.add(key);
          agg.heldBattles += 1;
          if (row.plays > 0) agg.playedBattles += 1;
        }
        agg.plays += row.plays;
        agg.draws += row.draws;
        agg.exhausts += row.exhausts;
        const imp = row.impact;
        if (imp) {
          agg.damageContribution += Number(imp.damageContribution ?? 0);
          agg.defenseContribution += Number(imp.defenseContribution ?? 0);
          agg.damageAmplified += Number(imp.damageAmplified ?? 0);
          agg.hpContribution += Number(imp.hpContribution ?? 0);
          agg.energySpent += Number(imp.energySpent ?? 0);
          agg.damagePrevented += Number(imp.damagePrevented ?? 0);
          agg.blockGained += Number(imp.blockGained ?? 0);
          agg.healingContribution += Number(imp.healingContribution ?? 0);
          agg.overkill += Number(imp.overkill ?? 0);
          agg.discards += Number(imp.discards ?? 0);
        }
      }
    }
    for (const agg of byCard.values()) {
      // 令牌与衍生牌会「打出的次数多于抽到的次数」，此时出手率没有意义，留空而不是给出大于 1 的值。
      agg.playRate = agg.draws > 0 && agg.plays <= agg.draws
        ? Number((agg.plays / agg.draws).toFixed(3))
        : null;
    }
    const sorted = [...byCard.values()].sort(
      (a, b) => (b.damageContribution + b.defenseContribution + b.plays * 3)
        - (a.damageContribution + a.defenseContribution + a.plays * 3),
    );
    return limit !== undefined ? sorted.slice(0, limit) : sorted;
  }

  /**
   * 单场战斗的逐卡行：`cards[]` 非空走 v1 口径，否则以 `impacts.cards` 为枚举与统计源。
   * 两条路径互斥，v1/v2 同时存在时不会重复累加。
   */
  private battleCardRows(
    battle: Sts2UsageBattle,
    deckMeta: Map<string, { name: string; type: string; rarity: string }>,
    impacts: Map<string, Sts2CardImpact>,
  ): Array<{
    cardId: string; name: string; type: string; rarity: string;
    plays: number; draws: number; exhausts: number; impact?: Sts2CardImpact;
  }> {
    if (battle.cards?.length) {
      const rows: Array<{
        cardId: string; name: string; type: string; rarity: string;
        plays: number; draws: number; exhausts: number; impact?: Sts2CardImpact;
      }> = [];
      for (const stat of battle.cards) {
        const key = cardKey(stat.cardId || stat.name);
        if (!key) continue;
        const imp = impacts.get(key);
        const meta = deckMeta.get(key);
        rows.push({
          cardId: key,
          name: String(stat.name || stat.cardId || key),
          type: String(stat.type || meta?.type || ''),
          rarity: meta?.rarity ?? '',
          plays: imp ? Number(imp.plays ?? 0) : Number(stat.playedEntries ?? 0) + Number(stat.effectPlayCount ?? 0),
          draws: imp?.draws !== undefined ? Number(imp.draws) : Number(stat.drawCount ?? 0),
          exhausts: imp?.exhausts !== undefined ? Number(imp.exhausts) : Number(stat.unplayedExhaustEntries ?? 0),
          impact: imp,
        });
      }
      return rows;
    }
    const rows: Array<{
      cardId: string; name: string; type: string; rarity: string;
      plays: number; draws: number; exhausts: number; impact?: Sts2CardImpact;
    }> = [];
    for (const [key, imp] of impacts) {
      const meta = deckMeta.get(key);
      rows.push({
        cardId: key,
        // 令牌与衍生牌不在卡组快照里，按卡表补名，仍查不到才退回 ID。
        name: meta?.name || sts2CardNameZh(key) || key,
        type: meta?.type ?? '',
        rarity: meta?.rarity ?? '',
        plays: Number(imp.plays ?? 0),
        draws: Number(imp.draws ?? 0),
        exhausts: Number(imp.exhausts ?? 0),
        impact: imp,
      });
    }
    return rows;
  }

  /** 汇总某局战斗内每张卡牌的使用与贡献统计，并单列死抽牌供复盘点名。 */
  getRunCardUsageSummary(runId: number): {
    battles: number;
    cards: Sts2CombatCardAggregate[];
    deadDrawCards: Sts2CombatCardAggregate[];
  } {
    const battles = this.getRunCardUsage(runId);
    const cards = this.aggregateBattles(battles);
    return { battles: battles.length, cards, deadDrawCards: cards.filter(isSts2DeadDrawCard).slice(0, 6) };
  }

  /** 汇总本幕近期（最多近 5 场，本幕无战斗时回退上一幕近 5 场）实战回合数、能量余量与卡牌贡献，供选牌、商店、营地与强化决策诊断卡组短板。 */
  getRunCombatHealthSummary(
    runId: number,
    opts?: { currentAct?: number; currentFloor?: number },
  ): {
    observedBattles: number;
    avgTurns?: number;
    avgEndTurnEnergy?: number;
    zeroEnergyEndTurnPct?: number;
    avgEndTurnHand?: number;
    highHandEndTurnPct?: number;
    topEndTurnHandCards?: string[];
    cards: Sts2CombatCardAggregate[];
  } {
    const battles = this.getRunCardUsage(runId)
      .filter(b =>
        (opts?.currentAct == null || b.context.act <= opts.currentAct)
        && (opts?.currentFloor == null || b.context.floor <= opts.currentFloor),
      )
      .sort((a, b) =>
        (a.context.act - b.context.act)
        || (a.context.floor - b.context.floor)
        || (a.revision - b.revision),
      );
    if (!battles.length) return { observedBattles: 0, cards: [] };
    const actPool = opts?.currentAct != null
      ? battles.filter(b => b.context.act === opts.currentAct)
      : battles;
    const recentPool = (actPool.length ? actPool : battles).slice(-5);
    const turnValues = recentPool
      .map(b => b.outcome?.turnsTaken)
      .filter((t): t is number => typeof t === 'number' && Number.isFinite(t) && t > 0);
    const avgTurns = turnValues.length > 0
      ? Math.round((turnValues.reduce((sum, t) => sum + t, 0) / turnValues.length) * 10) / 10
      : undefined;
    const energyHealth = summarizeSts2CombatEnergyHealth(recentPool);
    const handHealth = summarizeSts2CombatHandHealth(recentPool);
    return {
      observedBattles: recentPool.length,
      ...(avgTurns !== undefined ? { avgTurns } : {}),
      ...(energyHealth ? {
        avgEndTurnEnergy: energyHealth.avgEndTurnEnergy,
        zeroEnergyEndTurnPct: energyHealth.zeroEnergyEndTurnPct,
      } : {}),
      ...(handHealth ? {
        avgEndTurnHand: handHealth.avgEndTurnHand,
        highHandEndTurnPct: handHealth.highHandEndTurnPct,
        ...(handHealth.topEndTurnHandCards ? { topEndTurnHandCards: handHealth.topEndTurnHandCards } : {}),
      } : {}),
      cards: this.aggregateBattles(recentPool),
    };
  }

  /**
   * 提取当前幕最近 1~2 场高价值战斗（优先精英/Boss，无则取 >=4T 普通战）的求解器节奏摘要。
   * 按 `runId|roomKey|revision` 缓存结果，避免每次决策重复解压 gzip。
   */
  getRecentWinPatterns(
    runId: number,
    opts?: {
      currentAct?: number;
      currentFloor?: number;
      recentCombats?: ReadonlyArray<{ act: number; floor: number; hpLost?: number; hpBefore?: number; hpAfter?: number }>;
    },
  ): string[] {
    const allBattles = this.getRunCardUsage(runId);
    if (!allBattles.length) return [];
    const targetAct = opts?.currentAct ?? allBattles[allBattles.length - 1].context.act;
    const actBattles = allBattles.filter(b =>
      b.context.act === targetAct
      && (opts?.currentFloor == null || b.context.floor <= opts.currentFloor)
      && b.impacts?.evidence?.status === 'complete'
      && typeof b.impacts.evidence.payload === 'string'
      && b.impacts.evidence.payload.length > 0,
    );
    if (!actBattles.length) return [];

    const desc = [...actBattles].sort((a, b) => b.context.floor - a.context.floor || b.revision - a.revision);
    const highValue = desc.filter(b => ['elite', 'boss'].includes(b.context.combatType.toLowerCase()));
    const selected = highValue.length > 0
      ? highValue.slice(0, 2)
      : desc.filter(b => (b.outcome?.turnsTaken ?? 0) >= 4).slice(0, 1);

    const patterns: string[] = [];
    for (const b of selected) {
      const matchedCombat = opts?.recentCombats?.find(r => r.act === b.context.act && r.floor === b.context.floor);
      const hpLost = matchedCombat?.hpLost !== undefined
        ? Math.max(0, matchedCombat.hpLost)
        : (typeof matchedCombat?.hpBefore === 'number' && typeof matchedCombat?.hpAfter === 'number'
          ? Math.max(0, matchedCombat.hpBefore - matchedCombat.hpAfter)
          : undefined);
      const cacheKey = `${runId}|${b.roomKey}|${b.revision}|${hpLost ?? ''}`;
      let summary = this.combatPatternCache.get(cacheKey);
      if (summary === undefined) {
        summary = extractSts2CombatPatternSummary({
          combatType: b.context.combatType,
          enemyIds: b.context.enemyIds,
          turnsTaken: b.outcome?.turnsTaken,
          hpLost,
          evidence: b.impacts?.evidence,
        });
        this.combatPatternCache.set(cacheKey, summary);
      }
      if (summary) patterns.push(summary);
    }
    return patterns.slice(0, 2);
  }

  /**
   * 从单场战斗的压缩 evidence.payload 提取玩家开战/终战血量差，并按 (runId, roomKey, revision) 缓存。
   */
  private extractBattleHpLoss(runId: number, battle: Sts2UsageBattle): { hpStart: number; hpEnd: number; hpLost: number } | null {
    const roomId = battle.roomKey || `act-${battle.context.act}:floor-${battle.context.floor}`;
    const cacheKey = `${runId}|${roomId}|${battle.revision ?? 0}`;
    if (this.battleHpLossCache.has(cacheKey)) return this.battleHpLossCache.get(cacheKey)!;
    const payload = battle.impacts?.evidence?.payload;
    if (battle.impacts?.evidence?.status !== 'complete' || typeof payload !== 'string' || !payload) {
      this.battleHpLossCache.set(cacheKey, null);
      return null;
    }
    try {
      const ev = JSON.parse(gunzipSync(Buffer.from(payload, 'base64')).toString('utf8')) as {
        playerKey?: string;
        stateSamples?: Array<{ creatures?: Array<{ key?: string; modelId?: string; hp?: number }> }>;
      };
      const samples = ev.stateSamples;
      if (!Array.isArray(samples) || samples.length < 2) {
        this.battleHpLossCache.set(cacheKey, null);
        return null;
      }
      const knownChars = new Set(['FOOL', 'IRONCLAD', 'SILENT', 'DEFECT', 'NECROBINDER', 'REGENT']);
      const findHp = (sample: { creatures?: Array<{ key?: string; modelId?: string; hp?: number }> } | undefined): number | null => {
        const cs = sample?.creatures;
        if (!Array.isArray(cs) || !cs.length) return null;
        const hit = (ev.playerKey ? cs.find(c => c.key === ev.playerKey) : undefined)
          ?? cs.find(c => knownChars.has(String(c.modelId ?? '').toUpperCase()))
          ?? cs[0];
        return typeof hit?.hp === 'number' && Number.isFinite(hit.hp) ? hit.hp : null;
      };
      const hpStart = findHp(samples[0]);
      const hpEnd = findHp(samples[samples.length - 1]);
      if (hpStart === null || hpEnd === null) {
        this.battleHpLossCache.set(cacheKey, null);
        return null;
      }
      const res = { hpStart, hpEnd, hpLost: Math.max(0, hpStart - hpEnd) };
      this.battleHpLossCache.set(cacheKey, res);
      return res;
    } catch {
      this.battleHpLossCache.set(cacheKey, null);
      return null;
    }
  }

  /**
   * 从持久化战斗证据汇总当前幕非 Boss 战损（本幕精英均损/最高损/完整明细及近 5 场记录），
   * 用于内存 `recentCombats` 缺失或被截断时兜底。
   */
  getRunActCombatLossSummary(
    runId: number,
    opts?: { currentAct?: number; currentFloor?: number },
  ): {
    actEliteCombats: number;
    actEliteAvgHpLost?: number;
    actEliteMaxHpLost?: number;
    actEliteRecords: Array<{
      act: number;
      floor: number;
      combatType: 'elite';
      enemies: string[];
      hpBefore: number;
      hpAfter: number;
      hpLost: number;
    }>;
    recentRecords: Array<{
      act: number;
      floor: number;
      combatType: 'elite' | 'monster';
      enemies: string[];
      hpBefore: number;
      hpAfter: number;
      hpLost: number;
    }>;
  } | undefined {
    const battles = this.getRunCardUsage(runId)
      .filter(b =>
        (opts?.currentAct == null || b.context.act <= opts.currentAct)
        && (opts?.currentFloor == null || b.context.floor <= opts.currentFloor),
      )
      .sort((a, b) =>
        (a.context.act - b.context.act)
        || (a.context.floor - b.context.floor)
        || (a.revision - b.revision),
      );
    if (!battles.length) return undefined;
    const targetAct = opts?.currentAct ?? battles[battles.length - 1].context.act;
    const isNonBoss = (b: Sts2UsageBattle) => b.context.combatType.toLowerCase() !== 'boss';
    const actNonBoss = battles.filter(b => b.context.act === targetAct && isNonBoss(b));
    const pool = actNonBoss.length ? actNonBoss : battles.filter(isNonBoss);
    const items = pool
      .map(b => {
        const hp = this.extractBattleHpLoss(runId, b);
        if (!hp) return null;
        return {
          act: b.context.act,
          floor: b.context.floor,
          combatType: (b.context.combatType.toLowerCase() === 'elite' ? 'elite' : 'monster') as 'elite' | 'monster',
          enemies: Array.isArray(b.context.enemyIds) ? b.context.enemyIds : [],
          hpBefore: hp.hpStart,
          hpAfter: hp.hpEnd,
          hpLost: hp.hpLost,
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
    if (!items.length) return undefined;
    const actElites = actNonBoss.length
      ? items.filter((x): x is typeof x & { combatType: 'elite' } => x.combatType === 'elite')
      : [];
    const round1 = (n: number) => Math.round(n * 10) / 10;
    return {
      actEliteCombats: actElites.length,
      ...(actElites.length > 0 ? {
        actEliteAvgHpLost: round1(actElites.reduce((s, x) => s + x.hpLost, 0) / actElites.length),
        actEliteMaxHpLost: Math.max(...actElites.map(x => x.hpLost)),
      } : {}),
      actEliteRecords: actElites,
      recentRecords: items.slice(-5),
    };
  }

  /** 查询战斗出牌证据（等价 `/sts2/combat-evidence/query`，可供决策查证与复盘共享）。 */
  queryCombatEvidence(
    runId: number,
    query?: { card_id?: string; limit?: number; min_act?: number },
  ): {
    runId: number;
    battles: number;
    cards: Sts2CombatCardAggregate[];
    dead_draw_cards?: Sts2CombatCardAggregate[];
  } {
    const minAct = Number.isSafeInteger(query?.min_act) ? Number(query?.min_act) : 0;
    const limit = Math.min(30, Math.max(1, Number(query?.limit) || 12));
    const targetCard = query?.card_id ? cardKey(query.card_id) : undefined;
    const battles = this.getRunCardUsage(runId).filter(b => b.context.act >= minAct);
    const allCards = this.aggregateBattles(battles, targetCard, query?.card_id);
    const cards = allCards.slice(0, limit);
    const shownIds = new Set(cards.map(c => c.cardId));
    // 抽到多次但零打出、零消耗的死抽牌排在贡献榜末尾，不能被 limit 截断丢弃
    const deadDraws = allCards.filter(c => !shownIds.has(c.cardId) && isSts2DeadDrawCard(c));
    return {
      runId,
      battles: battles.length,
      cards,
      ...(deadDraws.length ? { dead_draw_cards: deadDraws.slice(0, 8) } : {}),
    };
  }

  /** 构建单卡实战表现与死抽（抽到但未打出/未消耗）证据，供选牌、商店与删改牌参考。 */
  buildCardPerformanceEvidence(opts: {
    runId?: number;
    character?: string;
    runMode?: string;
    ascension?: number;
    act?: number;
    floor?: number;
    deck?: ReadonlyArray<{ id?: string; rarity?: string }>;
    offeredCardIds?: readonly string[];
  }): {
    current_run?: {
      observed_battles: number;
      cards: Array<Sts2CombatCardAggregate & { current_copies: number; dead_draw: boolean; low_play_rate?: boolean }>;
    };
    historical_offers?: Array<{
      cardId: string;
      name: string;
      runs: number;
      battles: number;
      draws: number;
      plays: number;
      exhausts: number;
      play_rate: number | null;
      win_rate: number | null;
      impression: string;
      dead_draw?: boolean;
      low_play_rate?: boolean;
    }>;
  } | null {
    const offeredSet = new Set((opts.offeredCardIds ?? []).map(cardKey).filter(Boolean));
    const deck = opts.deck ?? [];
    const deckCounts = new Map<string, number>();
    for (const c of deck) {
      const k = cardKey(c.id);
      if (k) deckCounts.set(k, (deckCounts.get(k) ?? 0) + 1);
    }
    const relevantIds = new Set([...deckCounts.keys(), ...offeredSet]);
    const isDeadDraw = isSts2DeadDrawCard;

    let currentRunBlock: {
      observed_battles: number;
      cards: Array<Sts2CombatCardAggregate & { current_copies: number; dead_draw: boolean }>;
    } | undefined;
    if (Number.isSafeInteger(opts.runId) && opts.runId! > 0) {
      const battles = this.getRunCardUsage(opts.runId!).filter(b =>
        (opts.act == null || b.context.act <= opts.act)
        && (opts.floor == null || b.context.floor <= opts.floor),
      );
      if (battles.length > 0) {
        const agg = this.aggregateBattles(battles)
          .filter(c => relevantIds.has(c.cardId))
          .map(c => {
            const deadDraw = isDeadDraw(c);
            const lowPlayRate = !deadDraw && isSts2LowPlayRateCard(c);
            return {
              ...c,
              current_copies: deckCounts.get(c.cardId) ?? 0,
              dead_draw: deadDraw,
              ...(lowPlayRate ? { low_play_rate: true } : {}),
            };
          })
          // 优先保留死抽/低出手率警示牌与当前候选牌；上限只防异常牌组，不参与提示词裁剪
          // （进 Prompt 的 10 张由调用方截断，候选内联按卡 id 需要覆盖整副牌组）。
          .sort((a, b) =>
            Number(b.dead_draw) - Number(a.dead_draw)
            || Number(Boolean(b.low_play_rate)) - Number(Boolean(a.low_play_rate))
            || Number(offeredSet.has(b.cardId)) - Number(offeredSet.has(a.cardId))
            || (b.plays - a.plays),
          )
          .slice(0, 60);
        if (agg.length > 0) {
          currentRunBlock = { observed_battles: battles.length, cards: agg };
        }
      }
    }

    const historicalOffers: Array<{
      cardId: string;
      name: string;
      runs: number;
      battles: number;
      draws: number;
      plays: number;
      exhausts: number;
      play_rate: number | null;
      win_rate: number | null;
      impression: string;
      dead_draw?: boolean;
      low_play_rate?: boolean;
    }> = [];
    // 战报 context.characterId 固定为英文枚举（如 FOOL/REGENT），而 state.player.character 常为中文，需统一归一化后查询。
    const normalizedChar = normalizeSts2GameCharacter(opts.character);
    if (offeredSet.size > 0 && normalizedChar && normalizedChar !== 'ALL') {
      const normalizedMode = opts.runMode ? opts.runMode.trim().toLowerCase() : null;
      const rows = this.db.prepare(`
        SELECT b.run_id, r.outcome, b.payload_json
        FROM sts2_card_usage_battles b
        JOIN sts2_run_learning r ON r.character_id = b.character_id AND r.run_id = b.run_id
        WHERE b.character_id = ?
          AND r.outcome IN ('victory', 'loss')
          AND b.status = 'complete'
          AND b.coverage = 'complete'
          AND json_extract(b.payload_json, '$.context.characterId') = ?
          AND (? IS NULL OR LOWER(COALESCE(json_extract(r.report_json, '$.runMode'), json_extract(r.report_json, '$.playMode'), 'standard')) = ?)
          AND (? IS NULL OR json_extract(b.payload_json, '$.context.ascension') = ?)
        ORDER BY b.observed_at DESC
        LIMIT 400
      `).all(
        this.characterId,
        normalizedChar,
        normalizedMode,
        normalizedMode,
        opts.ascension ?? null,
        opts.ascension ?? null,
      ) as Array<{ run_id: number; outcome: string; payload_json: string }>;

      const pastBattles: Sts2UsageBattle[] = [];
      const cardRunIds = new Map<string, Set<number>>();
      const runOutcomes = new Map<number, string>();
      for (const row of rows) {
        if (opts.runId && row.run_id === opts.runId) continue;
        const battle = safeJsonParse<Sts2UsageBattle | null>(row.payload_json, null);
        if (!battle) continue;
        pastBattles.push(battle);
        runOutcomes.set(row.run_id, row.outcome);
        // v2 报文没有 `cards[]`，出现过的卡牌只能从 `impacts.cards` 取，否则跨局场次恒为 0。
        const seen = new Set<string>();
        for (const stat of battle.cards ?? []) {
          const k = cardKey(stat.cardId);
          if (k) seen.add(k);
        }
        for (const imp of battle.impacts?.cards ?? []) {
          const k = cardKey(imp.cardId);
          if (k) seen.add(k);
        }
        for (const k of seen) {
          if (!offeredSet.has(k)) continue;
          let set = cardRunIds.get(k);
          if (!set) {
            set = new Set<number>();
            cardRunIds.set(k, set);
          }
          set.add(row.run_id);
        }
      }

      if (pastBattles.length > 0) {
        for (const agg of this.aggregateBattles(pastBattles)) {
          if (!offeredSet.has(agg.cardId)) continue;
          const runSet = cardRunIds.get(agg.cardId);
          const runCount = runSet?.size ?? 0;
          let winRuns = 0;
          if (runSet) {
            for (const rid of runSet) {
              if (runOutcomes.get(rid) === 'victory') winRuns += 1;
            }
          }
          const winRate = runCount > 0 ? round1((winRuns / runCount) * 100) : null;
          const deadDraw = isDeadDraw(agg);
          const lowPlayRate = !deadDraw && isSts2LowPlayRateCard(agg);
          const impression = agg.draws < 2 && agg.heldBattles < 2
            ? '观察不足'
            : deadDraw
              ? '既往有抽牌但未出手或消耗（死抽风险，应降低抓取权重）'
              : agg.plays > 0 || agg.exhausts > 0
                ? '既往有正常使用记录'
                : '已有持有记录，出手机会未核实';
          historicalOffers.push({
            cardId: agg.cardId,
            name: agg.name,
            runs: runCount,
            battles: agg.heldBattles,
            draws: agg.draws,
            plays: agg.plays,
            exhausts: agg.exhausts,
            play_rate: agg.playRate,
            win_rate: winRate,
            impression,
            ...(deadDraw ? { dead_draw: true } : {}),
            ...(lowPlayRate ? { low_play_rate: true } : {}),
          });
        }
      }
    }

    if (!currentRunBlock && historicalOffers.length === 0) return null;
    return {
      ...(currentRunBlock ? { current_run: currentRunBlock } : {}),
      ...(historicalOffers.length ? { historical_offers: historicalOffers } : {}),
    };
  }

  /** 读取可被重玩或分享的历史归属对局，按结束时间倒序返回最近 6 局。 */
  readChatRunHistory(conversationId: string, nowMs = Date.now()): Sts2ChatRunHistoryEntry[] {
    if (!Number.isSafeInteger(this.characterId) || this.characterId <= 0) return [];
    const owned = new Set(this.getAgentRunIds());
    const requests = this.db.prepare(
      "SELECT run_id, json_extract(source_json, '$.conversation') AS conversation_json FROM sts2_run_requests WHERE character_id = ? AND json_valid(source_json)",
    ).all(this.characterId) as Array<{ run_id: number; conversation_json: string | null }>;
    const scopes = new Map<number, string>();
    for (const row of requests) {
      const conv = safeJsonParse<{ kind?: string; external_id?: string } | null>(row.conversation_json, null);
      if (conv?.kind && conv?.external_id) {
        scopes.set(row.run_id, `qq_${conv.kind}:${conv.external_id}`);
      }
    }
    const rows = this.db.prepare(`
      SELECT run_id,
        json_extract(report_json, '$.seed') AS seed,
        json_extract(report_json, '$.character') AS character,
        json_extract(report_json, '$.ascension') AS ascension,
        COALESCE(json_extract(report_json, '$.runMode'), json_extract(report_json, '$.playMode'), 'standard') AS mode,
        outcome,
        COALESCE(json_extract(report_json, '$.completedAt'), replace(created_at, ' ', 'T') || 'Z') AS completed_at
      FROM sts2_run_learning
      WHERE character_id = ? AND json_valid(report_json)
      ORDER BY julianday(completed_at) DESC, run_id DESC
    `).all(this.characterId) as Array<{
      run_id: number; seed: unknown; character: unknown; ascension: unknown; mode: unknown; outcome: string; completed_at: string;
    }>;

    const results: Sts2ChatRunHistoryEntry[] = [];
    for (const row of rows) {
      if (!owned.has(row.run_id)) continue;
      const scopeConv = scopes.get(row.run_id);
      if (scopeConv && scopeConv !== conversationId) continue;
      const atMs = Date.parse(row.completed_at);
      if (!Number.isFinite(atMs) || atMs > nowMs) continue;
      if (typeof row.seed !== 'string' || !row.seed.trim() || row.seed.length > 100 || /\s/u.test(row.seed)) continue;
      const rawMode = typeof row.mode === 'string' && row.mode ? row.mode.toLowerCase() : 'standard';
      const ascension = typeof row.ascension === 'number' ? row.ascension : null;
      results.push({
        run_id: row.run_id,
        seed: row.seed,
        character: String(row.character ?? ''),
        ascension: rawMode === 'standard' ? ascension : null,
        mode: rawMode,
        outcome: row.outcome,
        completed_at: row.completed_at,
        scope: scopeConv ? 'same_conversation' : 'conversation_unrecorded',
      });
      if (results.length >= 6) break;
    }
    return results;
  }

  private computeStreakMetrics(outcomes: Array<'victory' | 'loss'>): {
    wins: number;
    losses: number;
    currentStreakType: 'victory' | 'loss';
    currentStreak: number;
    bestWinStreak: number;
  } {
    const wins = outcomes.filter(o => o === 'victory').length;
    const losses = outcomes.length - wins;
    const currentStreakType = outcomes[outcomes.length - 1] ?? 'loss';
    let currentStreak = 0;
    for (let i = outcomes.length - 1; i >= 0 && outcomes[i] === currentStreakType; i--) currentStreak++;
    let bestWinStreak = 0;
    let runningWin = 0;
    for (const item of outcomes) {
      if (item === 'victory') {
        runningWin++;
        if (runningWin > bestWinStreak) bestWinStreak = runningWin;
      } else {
        runningWin = 0;
      }
    }
    return { wins, losses, currentStreakType, currentStreak, bestWinStreak };
  }

  /** 读取归属 Agent 的全部历史局，按模式与职业汇总真实胜负与连胜统计（恐惧模式与标准模式严格分开）。 */
  readModeRunStats(excludeRunId?: number): Sts2ModeRunStats[] {
    const owned = new Set(this.getAgentRunIds());
    const rows = this.db.prepare(`
      SELECT run_id, outcome,
        LOWER(COALESCE(json_extract(report_json, '$.runMode'), json_extract(report_json, '$.playMode'), 'standard')) AS run_mode,
        json_extract(report_json, '$.character') AS char_name
      FROM sts2_run_learning
      WHERE character_id = ? AND json_valid(report_json)
      ORDER BY julianday(COALESCE(json_extract(report_json, '$.completedAt'), created_at)) ASC, run_id ASC
    `).all(this.characterId) as Array<{ run_id: number; outcome: string; run_mode: string; char_name: string | null }>;

    const byMode = new Map<string, Array<{ outcome: 'victory' | 'loss'; character: string }>>();
    for (const row of rows) {
      if (!owned.has(row.run_id) || row.run_id === excludeRunId) continue;
      const mode = row.run_mode || 'standard';
      const outcome: 'victory' | 'loss' = row.outcome === 'victory' ? 'victory' : 'loss';
      const character = String(row.char_name || '未知角色').trim() || '未知角色';
      const list = byMode.get(mode) ?? [];
      list.push({ outcome, character });
      byMode.set(mode, list);
    }

    const modeOrder = ['dread', 'standard', 'blitz', 'custom', 'daily'];
    const modes = [...byMode.keys()].sort((a, b) => {
      const ia = modeOrder.indexOf(a);
      const ib = modeOrder.indexOf(b);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.localeCompare(b);
    });

    return modes.map(mode => {
      const entries = byMode.get(mode)!;
      const countsForStreak = mode !== 'custom' && mode !== 'daily';
      const overall = this.computeStreakMetrics(entries.map(e => e.outcome));
      const charMap = new Map<string, Array<'victory' | 'loss'>>();
      for (const entry of entries) {
        const list = charMap.get(entry.character) ?? [];
        list.push(entry.outcome);
        charMap.set(entry.character, list);
      }
      const byCharacter: Sts2ModeCharacterStreakStats[] = [...charMap.entries()]
        .map(([character, outcomes]) => ({
          character,
          total: outcomes.length,
          ...this.computeStreakMetrics(outcomes),
        }))
        .sort((a, b) => b.total - a.total || b.wins - a.wins);

      return {
        mode,
        modeLabel: mode === 'dread' ? '恐惧模式' : mode === 'blitz' ? '极速模式' : mode === 'custom' ? '自定义模式' : mode === 'daily' ? '每日挑战' : '标准模式',
        total: entries.length,
        ...overall,
        countsForStreak,
        byCharacter,
      };
    });
  }

  /** 生成按模式与分职业严格隔离的历史战绩及连胜摘要，供环境提示与聊天工具共用。 */
  readModeStreakSummary(excludeRunId?: number): string {
    const stats = this.readModeRunStats(excludeRunId);
    if (!stats.length) return '暂无已记录的自主游玩战绩。';
    return stats.map(modeStats => {
      if (!modeStats.countsForStreak) {
        return `${modeStats.modeLabel}：累计 ${modeStats.total} 局（${modeStats.wins} 胜 ${modeStats.losses} 负，不计连胜）`;
      }
      const overallStreak = modeStats.currentStreak >= 2
        ? `当前全职业 ${modeStats.currentStreak} 连${modeStats.currentStreakType === 'victory' ? '胜' : '败'}`
        : `最近 1 局为${modeStats.currentStreakType === 'victory' ? '胜利' : '失利'}`;
      const bestNote = modeStats.bestWinStreak >= 2 ? `，历史最高 ${modeStats.bestWinStreak} 连胜` : '';
      const charParts = modeStats.byCharacter.map(c => {
        const cStreak = c.currentStreak >= 2
          ? `・当前${c.currentStreak}连${c.currentStreakType === 'victory' ? '胜' : '败'}`
          : '';
        const cBest = c.bestWinStreak >= 2 && c.bestWinStreak > (c.currentStreakType === 'victory' ? c.currentStreak : 0)
          ? `（最高${c.bestWinStreak}连胜）`
          : '';
        return `${c.character} ${c.wins}胜${c.losses}负${cStreak}${cBest}`;
      });
      return `${modeStats.modeLabel}：累计 ${modeStats.total} 局（${modeStats.wins}胜${modeStats.losses}负，${overallStreak}${bestNote}；分职业：${charParts.join('，')}）`;
    }).join('\n');
  }

  /** 按本地记录为游戏 `/run-history` 条目补全真实 run_mode 与模式说明，避免恐惧模式被底层 ascension=10 误导。 */
  enrichRunHistoryEntries(entries: readonly Sts2HistoryEntry[]): EnrichedSts2HistoryEntry[] {
    if (!entries.length) return [];
    const owned = new Set(this.getAgentRunIds());
    const rows = this.db.prepare(`
      SELECT run_id,
        json_extract(report_json, '$.seed') AS seed,
        json_extract(report_json, '$.character') AS character,
        LOWER(COALESCE(json_extract(report_json, '$.runMode'), json_extract(report_json, '$.playMode'), 'standard')) AS run_mode,
        COALESCE(json_extract(report_json, '$.completedAt'), replace(created_at, ' ', 'T') || 'Z') AS completed_at
      FROM sts2_run_learning
      WHERE character_id = ? AND json_valid(report_json)
    `).all(this.characterId) as Array<{
      run_id: number; seed: unknown; character: unknown; run_mode: string; completed_at: string;
    }>;

    const localBySeed = new Map<string, Array<{
      runId: number; character: string; runMode: string; completedAtMs: number; owned: boolean;
    }>>();
    for (const row of rows) {
      const seed = typeof row.seed === 'string' ? row.seed.trim() : '';
      const atMs = Date.parse(row.completed_at);
      if (!seed || !Number.isFinite(atMs)) continue;
      const list = localBySeed.get(seed) ?? [];
      list.push({
        runId: row.run_id,
        character: String(row.character ?? ''),
        runMode: row.run_mode || 'standard',
        completedAtMs: atMs,
        owned: owned.has(row.run_id),
      });
      localBySeed.set(seed, list);
    }

    return entries.map(entry => {
      const candidates = localBySeed.get((entry.seed || '').trim()) ?? [];
      const entryCharTitle = resolveSts2CharacterTitle(entry.players[0]?.character);
      const entryMs = entry.completed_at * 1000;
      const matched = candidates
        .filter(c => (!c.character || !entryCharTitle || c.character === entryCharTitle) && Math.abs(c.completedAtMs - entryMs) <= 300_000)
        .sort((a, b) => Math.abs(a.completedAtMs - entryMs) - Math.abs(b.completedAtMs - entryMs))[0];

      const runMode = matched?.runMode ?? 'standard';
      const modeLabel = formatSts2ModeLabel(runMode, entry.ascension);
      return {
        ...entry,
        run_mode: runMode,
        mode_label: modeLabel,
        owned_by_agent: matched?.owned ?? false,
        ...(runMode === 'dread' ? {
          mode_note: '恐惧模式（游戏底层存档固定占写 ascension=10，非标准进阶10，计算连胜勿与标准模式混淆）',
        } : {}),
      };
    });
  }

  /** 计算同职业同模式历史战绩与当前连胜/连败摘要（仅供战报真实陈述，不写未发生结果）。 */
  readRunStatistics(character: string, runMode: string | undefined, excludeRunId: number): string {
    const facts = this.readRunStreakFacts(character, runMode, excludeRunId);
    if (!facts) return '';
    const mode = String(runMode || 'standard').toLowerCase();
    const streakNote = facts.previousStreak >= 2
      ? `此前已${facts.previousStreak}连${facts.previousStreakType === 'victory' ? '胜' : '败'}`
      : `上一局同模式为${facts.previousStreakType === 'victory' ? '胜利' : '失利'}`;
    const modeTitle = mode === 'blitz' ? '极速' : mode === 'dread' ? '恐惧' : '标准';
    const overallNote = facts.overallCurrentStreak >= 2 && facts.overallCurrentStreak !== facts.previousStreak
      ? `（该模式全职业当前累计${facts.overallCurrentStreak}连${facts.overallCurrentStreakType === 'victory' ? '胜' : '败'}，历史最高${facts.bestWinStreak}连胜）`
      : facts.bestWinStreak >= 2
        ? `（该模式全职业历史最高${facts.bestWinStreak}连胜）`
        : '';
    return `同职业（${character}）此前在${modeTitle}模式共有 ${facts.total} 局归属战绩（${facts.wins} 胜 ${facts.losses} 负），${streakNote}${overallNote}。`;
  }

  /**
   * 终局战报用的连胜上下文：把「此前是几连胜／几连败」单独取出来，让战报能区分
   * 连胜、终结连败、普通胜负、还在连败五种状态。只读历史，不动任何表结构。
   */
  readRunStreakFacts(character: string, runMode: string | undefined, excludeRunId: number): {
    total: number;
    wins: number;
    losses: number;
    /** 本局开打之前的连胜/连败场数；1 表示上一局同向但没成串。 */
    previousStreak: number;
    previousStreakType: 'victory' | 'loss';
    overallCurrentStreak: number;
    overallCurrentStreakType: 'victory' | 'loss';
    bestWinStreak: number;
  } | null {
    const mode = String(runMode || 'standard').toLowerCase();
    if (mode === 'custom' || mode === 'daily') return null;
    const owned = new Set(this.getAgentRunIds());
    const rows = this.db.prepare(`
      SELECT run_id, outcome,
        LOWER(COALESCE(json_extract(report_json, '$.runMode'), json_extract(report_json, '$.playMode'), 'standard')) AS run_mode,
        json_extract(report_json, '$.character') AS char_name
      FROM sts2_run_learning
      WHERE character_id = ? AND json_valid(report_json)
      ORDER BY julianday(COALESCE(json_extract(report_json, '$.completedAt'), created_at)) ASC, run_id ASC
    `).all(this.characterId) as Array<{ run_id: number; outcome: string; run_mode: string; char_name: string | null }>;

    const modeMatched = rows.filter(r => owned.has(r.run_id) && r.run_id !== excludeRunId && r.run_mode === mode);
    const matched = modeMatched.filter(r => !character || !r.char_name || r.char_name === character);
    if (!matched.length) return null;
    const wins = matched.filter(r => r.outcome === 'victory').length;
    const previousStreakType: 'victory' | 'loss' = matched[matched.length - 1].outcome === 'victory' ? 'victory' : 'loss';
    let previousStreak = 0;
    for (let i = matched.length - 1; i >= 0 && matched[i].outcome === previousStreakType; i--) previousStreak++;
    const overall = this.computeStreakMetrics(modeMatched.map(r => (r.outcome === 'victory' ? 'victory' : 'loss')));
    return {
      total: matched.length,
      wins,
      losses: matched.length - wins,
      previousStreak,
      previousStreakType,
      overallCurrentStreak: overall.currentStreak,
      overallCurrentStreakType: overall.currentStreakType,
      bestWinStreak: overall.bestWinStreak,
    };
  }

  /** 读取当前自主游玩委托权限开关（默认允许）。 */
  readChatPermission(): { enabled: boolean } {
    const row = this.db.prepare(
      'SELECT enabled FROM sts2_chat_permission_changes ORDER BY id DESC LIMIT 1',
    ).get() as { enabled: number } | undefined;
    return { enabled: row ? row.enabled === 1 : true };
  }

  /** 幂等记录自主游玩开关变更，返回是否实际产生新变更及最新状态。 */
  setChatPermission(sourceKey: string, participantId: string, enabled: boolean): { changed: boolean; enabled: boolean } {
    const res = this.db.prepare(`
      INSERT INTO sts2_chat_permission_changes (source_key, participant_id, enabled)
      VALUES (?, ?, ?)
      ON CONFLICT(source_key) DO NOTHING
    `).run(sourceKey, participantId, enabled ? 1 : 0);
    return {
      changed: Number(res.changes) > 0,
      enabled: this.readChatPermission().enabled,
    };
  }

  /** 读取指定会话中处于未结案状态的试行计划（排除已复盘结案的 reviewed，并按职业/模式隔离）。 */
  readPracticePlansForConversation(
    conversationId: string,
    scope?: { gameCharacter?: string; runMode?: string },
  ): Sts2StoredPracticePlan[] {
    const gameCharacter = normalizeSts2GameCharacter(scope?.gameCharacter);
    const runMode = normalizeSts2RunMode(scope?.runMode);
    return this.db.prepare(`
      SELECT id, conversation_id, source_message_id, participant_id, speaker, intent_kind,
             card_id, card_name, goal, applicability, observation, status,
             adopted_run_id, acquired_run_id, acquired_decision_id, last_reason
      FROM sts2_practice_plans
      WHERE character_id = ? AND conversation_id = ? AND status IN ('planned', 'adopted', 'acquired')
        AND (? IS NULL OR game_character IS NULL OR game_character = 'ALL' OR game_character = ?)
        AND (? IS NULL OR run_mode IS NULL OR run_mode = 'ALL' OR run_mode = ?)
      ORDER BY updated_at DESC, rowid DESC LIMIT 20
    `).all(
      this.characterId, conversationId,
      gameCharacter, gameCharacter,
      runMode, runMode,
    ) as unknown as Sts2StoredPracticePlan[];
  }

  /** 读取全部待复盘验证的试行计划（status in ('planned', 'adopted', 'acquired')，按职业/模式隔离）。 */
  listPendingPracticePlans(scope?: { gameCharacter?: string; runMode?: string }): Sts2StoredPracticePlan[] {
    const gameCharacter = normalizeSts2GameCharacter(scope?.gameCharacter);
    const runMode = normalizeSts2RunMode(scope?.runMode);
    return this.db.prepare(`
      SELECT id, conversation_id, source_message_id, participant_id, speaker, intent_kind,
             card_id, card_name, goal, applicability, observation, status,
             adopted_run_id, acquired_run_id, acquired_decision_id, last_reason
      FROM sts2_practice_plans
      WHERE character_id = ? AND status IN ('planned', 'adopted', 'acquired')
        AND (? IS NULL OR game_character IS NULL OR game_character = 'ALL' OR game_character = ?)
        AND (? IS NULL OR run_mode IS NULL OR run_mode = 'ALL' OR run_mode = ?)
      ORDER BY updated_at DESC, rowid DESC LIMIT 30
    `).all(
      this.characterId,
      gameCharacter, gameCharacter,
      runMode, runMode,
    ) as unknown as Sts2StoredPracticePlan[];
  }

  /** 读取与当前对局或待复盘队列相关的开放学习问题（优先匹配当前职业与本局《实体》）。 */
  listOpenLearningIssues(
    runId?: number,
    scope?: { gameCharacter?: string; runMode?: string; entities?: string[]; limit?: number },
  ): Sts2StoredLearningIssue[] {
    const gameCharacter = normalizeSts2GameCharacter(scope?.gameCharacter);
    const runMode = normalizeSts2RunMode(scope?.runMode);
    const limit = Math.max(1, Math.min(20, scope?.limit ?? 12));
    const entitySet = new Set(
      (scope?.entities ?? []).map(e => String(e ?? '').replace(/\++$/u, '').trim()).filter(e => e.length >= 2),
    );
    const rows = (runId !== undefined
      ? this.db.prepare(`
          SELECT issue_id, run_id, decision_id, conversation_id, source_kind, kind,
                 question, association, context_json, status, hypothesis, next_check, experience_id, game_character
          FROM sts2_learning_issues
          WHERE character_id = ?
            AND status IN ('open', 'testing')
            AND (? IS NULL OR game_character IS NULL OR game_character = 'ALL' OR game_character = ?)
            AND (? IS NULL OR run_mode IS NULL OR run_mode = 'ALL' OR run_mode = ?)
          ORDER BY (CASE WHEN run_id = ? THEN 0 ELSE 1 END), updated_at DESC, rowid DESC LIMIT 60
        `).all(this.characterId, gameCharacter, gameCharacter, runMode, runMode, runId)
      : this.db.prepare(`
          SELECT issue_id, run_id, decision_id, conversation_id, source_kind, kind,
                 question, association, context_json, status, hypothesis, next_check, experience_id, game_character
          FROM sts2_learning_issues
          WHERE character_id = ? AND status IN ('open', 'testing')
            AND (? IS NULL OR game_character IS NULL OR game_character = 'ALL' OR game_character = ?)
            AND (? IS NULL OR run_mode IS NULL OR run_mode = 'ALL' OR run_mode = ?)
          ORDER BY updated_at DESC, rowid DESC LIMIT 60
        `).all(this.characterId, gameCharacter, gameCharacter, runMode, runMode)
    ) as unknown as Array<Sts2StoredLearningIssue & { game_character: string | null }>;

    const sameRunCount = runId !== undefined ? rows.filter(r => r.run_id === runId).length : 0;
    const effectiveLimit = Math.max(limit, Math.min(24, sameRunCount));
    if (!entitySet.size && !gameCharacter) return rows.slice(0, effectiveLimit);

    const scoreIssue = (row: Sts2StoredLearningIssue & { game_character: string | null }): number => {
      const charMatched = Boolean(gameCharacter && row.game_character === gameCharacter);
      const text = `${row.question} ${row.hypothesis}`;
      let entityHit = false;
      if (entitySet.size > 0) {
        for (const match of text.matchAll(/《([^》\n]{1,24})》/gu)) {
          const name = match[1].replace(/\++$/u, '').trim();
          if (entitySet.has(name)) {
            entityHit = true;
            break;
          }
        }
        if (!entityHit) {
          for (const ent of entitySet) {
            if (text.includes(ent)) {
              entityHit = true;
              break;
            }
          }
        }
      }
      const sameRunBonus = runId !== undefined && row.run_id === runId ? 8 : 0;
      return sameRunBonus + (charMatched ? 4 : 0) + (entityHit ? 2 : 0);
    };

    return rows
      .map((row, idx) => ({ row, idx, score: scoreIssue(row) }))
      .sort((a, b) => (b.score - a.score) || (a.idx - b.idx))
      .slice(0, effectiveLimit)
      .map(item => item.row);
  }

  /**
   * 旁路登记群友纠正：与她主动调 `sts2_learning` 的 report 同一张表、同一套字段，
   * 区别只在于不依赖她当场调用。按「同局同源消息」去重，她自己先记过的不会再插一条。
   */
  recordAudienceLearningIssue(input: {
    runId: number;
    decisionId?: string;
    conversationId: string;
    sourceMessageId: string;
    kind: string;
    question: string;
    hypothesis?: string;
    context?: Record<string, unknown>;
    gameCharacter?: string | null;
    runMode?: string | null;
  }): { issueId: string; status: string; created: boolean } {
    if (!Number.isSafeInteger(this.characterId) || this.characterId <= 0) throw new Error('无效的 characterId。');
    if (!CONVERSATION_ID_RE.test(input.conversationId)) throw new Error('无效的学习问题会话或字段');
    if (!Number.isSafeInteger(input.runId) || input.runId < 1) throw new Error('无效的学习对局');
    const sourceMessageId = String(input.sourceMessageId ?? '').trim();
    if (!bounded(sourceMessageId, 128)) throw new Error('无效的原消息ID');
    const question = String(input.question ?? '').trim();
    if (!bounded(question, 800)) throw new Error('学习问题需提供明确决策、类型与问题');
    const kind = VALID_LEARNING_KINDS.has(String(input.kind)) ? String(input.kind) : 'unclassified';
    const decisionId = bounded(input.decisionId, 160) ? String(input.decisionId) : '';

    const prior = this.db.prepare(`
      SELECT issue_id, status FROM sts2_learning_issues
      WHERE character_id = ? AND run_id = ? AND source_message_id = ? AND source_kind = 'audience'
      ORDER BY rowid LIMIT 1
    `).get(this.characterId, input.runId, sourceMessageId) as { issue_id: string; status: string } | undefined;
    if (prior) return { issueId: prior.issue_id, status: prior.status, created: false };

    const scope = this.readRunLearningScope(input.runId);
    const dedupeKey = createHash('sha256').update(JSON.stringify([
      input.runId, 'audience', sourceMessageId, question,
    ])).digest('hex');
    const existingKey = this.db.prepare('SELECT issue_id, status FROM sts2_learning_issues WHERE dedupe_key = ?')
      .get(dedupeKey) as { issue_id: string; status: string } | undefined;
    if (existingKey) return { issueId: existingKey.issue_id, status: existingKey.status, created: false };

    const hypothesis = String(input.hypothesis ?? '').trim().slice(0, 300);

    // 同一局同一决策在 5 分钟内连续出现同类型群友追问时，合并进同一条待复盘记录，避免生成多条重复碎片。
    if (decisionId) {
      const recentSameDecision = this.db.prepare(`
        SELECT issue_id, status, question, hypothesis
        FROM sts2_learning_issues
        WHERE character_id = ? AND run_id = ? AND decision_id = ?
          AND source_kind = 'audience' AND association = 'passive_capture'
          AND status = 'open' AND kind = ?
          AND created_at >= datetime('now', '-5 minutes')
        ORDER BY rowid DESC LIMIT 1
      `).get(this.characterId, input.runId, decisionId, kind) as {
        issue_id: string; status: string; question: string; hypothesis: string;
      } | undefined;
      if (recentSameDecision) {
        const mergedQuestion = recentSameDecision.question.includes(question)
          ? recentSameDecision.question
          : Array.from(`${recentSameDecision.question}；补充：${question}`).slice(0, 400).join('');
        const mergedHypothesis = (!hypothesis || recentSameDecision.hypothesis.includes(hypothesis))
          ? recentSameDecision.hypothesis
          : Array.from(recentSameDecision.hypothesis ? `${recentSameDecision.hypothesis}；${hypothesis}` : hypothesis).slice(0, 300).join('');
        this.db.prepare(`
          UPDATE sts2_learning_issues
          SET question = ?, hypothesis = ?, updated_at = CURRENT_TIMESTAMP
          WHERE issue_id = ? AND character_id = ?
        `).run(mergedQuestion, mergedHypothesis, recentSameDecision.issue_id, this.characterId);
        return { issueId: recentSameDecision.issue_id, status: recentSameDecision.status, created: false };
      }
    }

    const issueId = randomUUID();
    this.db.prepare(`
      INSERT INTO sts2_learning_issues (
        issue_id, character_id, dedupe_key, run_id, decision_id, conversation_id,
        source_kind, message_id, source_message_id, kind, question, hypothesis, association, context_json,
        game_character, run_mode
      ) VALUES (?, ?, ?, ?, ?, ?, 'audience', NULL, ?, ?, ?, ?, 'passive_capture', ?, ?, ?)
    `).run(
      issueId,
      this.characterId,
      dedupeKey,
      input.runId,
      decisionId,
      input.conversationId,
      sourceMessageId,
      kind,
      question,
      hypothesis,
      JSON.stringify(input.context ?? {}),
      input.gameCharacter ?? scope.gameCharacter,
      input.runMode ?? scope.runMode,
    );
    return { issueId, status: 'open', created: true };
  }

  /** 该局战报里的职业与模式；没记录过就返回空，交给调用方决定。 */
  readRunLearningScope(runId: number): { gameCharacter: string | null; runMode: string | null } {
    const row = this.db.prepare(
      'SELECT report_json FROM sts2_run_learning WHERE run_id = ? AND character_id = ?',
    ).get(runId, this.characterId) as { report_json?: string } | undefined;
    if (!row?.report_json) return { gameCharacter: null, runMode: null };
    const report = safeJsonParse<Record<string, unknown>>(row.report_json, {});
    return {
      gameCharacter: normalizeSts2GameCharacter(report.character) || null,
      runMode: normalizeSts2RunMode(report.runMode ?? report.playMode) || null,
    };
  }

  /** 该局复盘是否已经落盘；没有战报记录时为 null。 */
  readRunReviewStatus(runId: number): 'pending' | 'complete' | null {
    const row = this.db.prepare(
      'SELECT review_status FROM sts2_run_learning WHERE run_id = ? AND character_id = ?',
    ).get(runId, this.characterId) as { review_status?: string } | undefined;
    if (!row?.review_status) return null;
    return row.review_status === 'complete' ? 'complete' : 'pending';
  }

  /** 指定对局仍未了结的学习问题，供增量补复盘消费。 */
  listOpenIssuesForRun(runId: number, limit = 12): Sts2StoredLearningIssue[] {
    return this.db.prepare(`
      SELECT issue_id, run_id, decision_id, conversation_id, source_kind, kind,
             question, association, context_json, status, hypothesis, next_check, experience_id,
             game_character, run_mode
      FROM sts2_learning_issues
      WHERE character_id = ? AND run_id = ? AND status IN ('open', 'testing')
      ORDER BY (CASE WHEN source_kind = 'audience' THEN 0 ELSE 1 END), updated_at DESC, rowid DESC
      LIMIT ?
    `).all(this.characterId, runId, Math.max(1, Math.min(40, limit))) as unknown as Sts2StoredLearningIssue[];
  }

  /**
   * 增量补复盘只回写问题状态与复核记录，不重跑整局经验生成。
   * 重跑会重复累加 supporting_runs 并重新生成同义经验，补复盘要解决的是「这条纠正有没有结论」。
   */
  applySupplementalIssueReviews(
    runId: number,
    updates: ReadonlyArray<{
      issueId: string; status: string; disposition: string; reason: string;
      experienceId?: string; nextCheck?: string; hypothesis?: string; evidenceJson: string;
    }>,
  ): number {
    if (!updates.length) return 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const issue of updates) {
        this.db.prepare(`
          UPDATE sts2_learning_issues
          SET status = ?,
              hypothesis = CASE WHEN ? <> '' THEN ? ELSE hypothesis END,
              next_check = CASE WHEN ? <> '' THEN ? ELSE next_check END,
              experience_id = COALESCE(?, experience_id),
              last_review_run_id = ?,
              updated_at = CURRENT_TIMESTAMP
          WHERE issue_id = ? AND character_id = ?
        `).run(
          issue.status,
          issue.hypothesis ?? '', issue.hypothesis ?? '',
          issue.nextCheck ?? '', issue.nextCheck ?? '',
          issue.experienceId ?? null,
          runId,
          issue.issueId,
          this.characterId,
        );
        this.db.prepare(`
          INSERT OR REPLACE INTO sts2_learning_issue_reviews (
            issue_id, run_id, disposition, reason, evidence_json, experience_id, next_check
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(
          issue.issueId, runId, issue.disposition, issue.reason, issue.evidenceJson,
          issue.experienceId ?? null, issue.nextCheck ?? '',
        );
      }
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* 回滚失败不覆盖原始错误 */ }
      throw error;
    }
    return updates.length;
  }

  /**
   * 给陈年未决的群友问题收口：覆盖已完结旧局、历史 `run_id = 0` 跨局讨论以及无终局战报的废弃旧局，
   * 将超期未决状态（含旧版 `needs_evidence` / `investigating`）统一标为 `inconclusive`，不再重复选取已收口条目。
   */
  closeStaleAudienceIssues(options: { olderThanDays?: number; limit?: number; now?: Date } = {}): number {
    const days = Math.max(1, Math.min(90, options.olderThanDays ?? 7));
    const limit = Math.max(1, Math.min(500, options.limit ?? 50));
    const nowMs = (options.now ?? new Date()).getTime();
    // created_at 由 SQLite CURRENT_TIMESTAMP 写成 UTC 的 'YYYY-MM-DD HH:MM:SS'，比较串按同一格式生成。
    const cutoff = new Date(nowMs - days * 86_400_000).toISOString().slice(0, 19).replace('T', ' ');
    const rows = this.db.prepare(`
      SELECT i.issue_id, i.run_id
      FROM sts2_learning_issues i
      LEFT JOIN sts2_run_learning r ON r.run_id = i.run_id AND r.character_id = i.character_id
      WHERE i.character_id = ?
        AND i.source_kind = 'audience'
        AND i.status IN ('open', 'testing', 'needs_evidence', 'investigating')
        AND (i.run_id <= 0 OR r.review_status = 'complete' OR r.run_id IS NULL)
        AND i.created_at < ?
      ORDER BY i.rowid
      LIMIT ?
    `).all(this.characterId, cutoff, limit) as Array<{ issue_id: string; run_id: number }>;
    if (!rows.length) return 0;
    const stmt = this.db.prepare(`
      UPDATE sts2_learning_issues
      SET status = 'inconclusive', next_check = '', updated_at = CURRENT_TIMESTAMP
      WHERE issue_id = ? AND character_id = ?
    `);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const row of rows) stmt.run(row.issue_id, this.characterId);
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* 回滚失败不覆盖原始错误 */ }
      throw error;
    }
    return rows.length;
  }

  /** 读取历史策略经验列表，附带 lesson_text / reasoning_text；`retired` 条目一并返回供审计。 */
  listStrategyExperiences(limit = 30): Sts2StoredStrategyExperience[] {
    return this.db.prepare(`
      SELECT experience_id, decision_type, supporting_runs, challenging_runs, source_run_ids,
             confidence, status, counterexample, lesson_text, reasoning_text, updated_at
      FROM sts2_strategy_experiences
      WHERE character_id = ?
      ORDER BY updated_at DESC
      LIMIT ?
    `).all(this.characterId, Math.max(1, limit)) as unknown as Sts2StoredStrategyExperience[];
  }

  /**
   * 复盘判重候选：优先保留本局实际召回过的经验与当前职业近期 low(sr=1) 经验（共最多 8 个保底名额），
   * 剩余名额再按决策类型、关键词与置信度排序补足，打破新经验永远垫底无法晋升的死锁。
   */
  listReviewCandidates(
    input: {
      decisionTypes?: string[];
      keywords?: string[];
      limit?: number;
      gameCharacter?: string;
      runMode?: string;
      recalledExperienceIds?: string[];
    } = {},
  ): Sts2ReviewExperienceCandidate[] {
    const limit = Math.max(1, Math.min(50, input.limit ?? 25));
    const gameCharacter = normalizeSts2GameCharacter(input.gameCharacter);
    const runMode = normalizeSts2RunMode(input.runMode);
    const rows = this.db.prepare(`
      SELECT experience_id, decision_type, confidence, supporting_runs, lesson_text, updated_at, game_character
      FROM sts2_strategy_experiences
      WHERE character_id = ?
        AND status = 'active'
        AND supporting_runs > 0
        AND NOT (challenging_runs >= 2 AND challenging_runs >= supporting_runs)
        AND (? IS NULL OR game_character IS NULL OR game_character = 'ALL' OR game_character = ?)
        AND (? IS NULL OR run_mode IS NULL OR run_mode = 'ALL' OR run_mode = ?)
      ORDER BY updated_at DESC
      LIMIT 400
    `).all(this.characterId, gameCharacter, gameCharacter, runMode, runMode) as unknown as Array<{
      experience_id: string; decision_type: string; confidence: 'low' | 'medium' | 'high';
      supporting_runs: number; lesson_text: string; updated_at: string; game_character: string | null;
    }>;

    const picked = new Map<string, typeof rows[number]>();
    const recalledSet = new Set(input.recalledExperienceIds ?? []);
    const reserveCap = Math.min(8, limit);

    // 1. 优先保留本局实际召回过的经验
    for (const row of rows) {
      if (picked.size >= reserveCap) break;
      if (recalledSet.has(row.experience_id)) picked.set(row.experience_id, row);
    }

    // 2. 再预留当前职业近期 low(sr=1) 经验（按 updated_at DESC 已排好序）
    for (const row of rows) {
      if (picked.size >= reserveCap) break;
      if (picked.has(row.experience_id)) continue;
      if (row.confidence === 'low' && row.supporting_runs === 1 && (!gameCharacter || row.game_character === gameCharacter)) {
        picked.set(row.experience_id, row);
      }
    }

    // 3. 剩余名额按原有置信度、支撑局数与关键词评分补足
    const types = new Set(input.decisionTypes ?? []);
    const keywords = [...new Set((input.keywords ?? [])
      .map(keyword => normalizeSts2Principle(keyword))
      .filter(keyword => keyword.length >= 2))];
    const scored = rows
      .filter(row => !picked.has(row.experience_id))
      .map(row => {
        const principle = normalizeSts2Principle(row.lesson_text);
        const hits = keywords.filter(keyword => principle.includes(keyword)).length;
        return {
          row,
          score: (types.has(row.decision_type) ? 6 : 0)
            + ({ high: 3, medium: 2, low: 1 } as const)[row.confidence]
            + Math.min(3, row.supporting_runs * 0.5)
            + Math.min(4, hits),
        };
      })
      .sort((left, right) => right.score - left.score
        || right.row.supporting_runs - left.row.supporting_runs
        || right.row.updated_at.localeCompare(left.row.updated_at));

    for (const { row } of scored) {
      if (picked.size >= limit) break;
      picked.set(row.experience_id, row);
    }

    return [...picked.values()].map(row => ({
      experience_id: row.experience_id,
      decision_type: row.decision_type,
      confidence: row.confidence,
      supporting_runs: row.supporting_runs,
      principle: row.lesson_text.slice(0, 120),
    }));
  }

  /**
   * 找出与新观察属于同一条策略原则的活跃经验，供写入前兜底合并。
   * 同决策类型、归一化原则相似度达到阈值，且双方实体不冲突时才算同一条；
   * 模板化正文会让不同卡牌的观察也高度相似，实体守卫是必须的，否则会把一张卡的结论并到另一张卡上。
   */
  findStrategyExperienceId(
    decisionType: string,
    principleKey: string,
    entities: string[] = [],
    scope?: { gameCharacter?: string; runMode?: string },
  ): string | null {
    const key = normalizeSts2Principle(principleKey);
    if (!key) return null;
    const gameCharacter = normalizeSts2GameCharacter(scope?.gameCharacter);
    const runMode = normalizeSts2RunMode(scope?.runMode);
    const rows = this.db.prepare(`
      SELECT e.experience_id, e.lesson_text, l.learning_json
      FROM sts2_strategy_experiences e
      LEFT JOIN sts2_strategy_learning l ON l.experience_id = e.experience_id
      WHERE e.character_id = ? AND e.decision_type = ? AND e.status = 'active'
        AND (? IS NULL OR e.game_character IS NULL OR e.game_character = 'ALL' OR e.game_character = ?)
        AND (? IS NULL OR e.run_mode IS NULL OR e.run_mode = 'ALL' OR e.run_mode = ?)
      ORDER BY e.supporting_runs DESC, e.updated_at DESC
      LIMIT 400
    `).all(this.characterId, decisionType, gameCharacter, gameCharacter, runMode, runMode) as unknown as Array<{
      experience_id: string; lesson_text: string; learning_json: string | null;
    }>;
    const incoming = new Set(entities.map(sts2EntityKey).filter(Boolean));
    const known = new Map<string, { lesson: string; entities: Set<string> }>();
    for (const row of rows) {
      const entry = known.get(row.experience_id) ?? { lesson: row.lesson_text, entities: new Set<string>() };
      const parsed = safeJsonParse<{ card_ids?: unknown }>(row.learning_json, {});
      if (Array.isArray(parsed.card_ids)) {
        for (const id of parsed.card_ids) {
          const normalized = sts2EntityKey(id);
          if (normalized) entry.entities.add(normalized);
        }
      }
      known.set(row.experience_id, entry);
    }
    let best: { id: string; score: number } | null = null;
    for (const [experienceId, entry] of known) {
      if (entry.entities.size && incoming.size && ![...incoming].some(id => entry.entities.has(id))) continue;
      const score = sts2PrincipleSimilarity(key, normalizeSts2Principle(entry.lesson));
      if (score >= PRINCIPLE_MERGE_THRESHOLD && (!best || score > best.score)) {
        best = { id: experienceId, score };
      }
    }
    return best?.id ?? null;
  }

  /** 读取单条经验的计数与状态；写入前的合并判定依赖它。 */
  private readStrategyExperienceRow(experienceId: string): {
    experience_id: string; supporting_runs: number; challenging_runs: number;
    source_run_ids: string; lesson_text: string; status: string;
    game_character: string | null; run_mode: string | null;
  } | undefined {
    return this.db.prepare(`
      SELECT experience_id, supporting_runs, challenging_runs, source_run_ids, lesson_text, status, game_character, run_mode
      FROM sts2_strategy_experiences WHERE experience_id = ? AND character_id = ?
    `).get(experienceId, this.characterId) as {
      experience_id: string; supporting_runs: number; challenging_runs: number;
      source_run_ids: string; lesson_text: string; status: string;
      game_character: string | null; run_mode: string | null;
    } | undefined;
  }

  /**
   * 按当前公式重算历史经验的置信度与淘汰状态，幂等。
   * 早期写入后从未被重新触及的行（如 `sup=9` 却标 `low`）靠这里校准；淘汰只增不减。
   */
  reconcileStrategyExperiences(): { scanned: number; reconciled: number; retired: number } {
    const rows = this.db.prepare(`
      SELECT experience_id, supporting_runs, challenging_runs, confidence, status
      FROM sts2_strategy_experiences WHERE character_id = ?
    `).all(this.characterId) as unknown as Array<{
      experience_id: string; supporting_runs: number; challenging_runs: number;
      confidence: string; status: string;
    }>;
    let reconciled = 0;
    let retired = 0;
    const updateExperience = this.db.prepare(`
      UPDATE sts2_strategy_experiences SET confidence = ?, status = ? WHERE experience_id = ?
    `);
    const retireConditions = this.db.prepare(`
      UPDATE sts2_strategy_conditions SET status = 'retired' WHERE experience_id = ?
    `);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const row of rows) {
        const confidence = sts2ExperienceConfidence(row.supporting_runs, row.challenging_runs);
        const status = row.status === 'retired' || sts2ExperienceRetired(row.supporting_runs, row.challenging_runs)
          ? 'retired'
          : 'active';
        if (confidence === row.confidence && status === row.status) continue;
        updateExperience.run(confidence, status, row.experience_id);
        reconciled += 1;
        if (status === 'retired' && row.status !== 'retired') {
          retireConditions.run(row.experience_id);
          retired += 1;
        }
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return { scanned: rows.length, reconciled, retired };
  }

  /**
   * 按当前局面筛选可用经验：条件不满足直接排除，条件字段缺失标为待核验。
   * 候选池在 SQL 层就排除淘汰、零支撑与被反例压过的条目，再按置信度与支撑局数排序取 200 条，
   * 使经受过跨局考验的老经验不会因为新条目不断刷新 `updated_at` 而被截断埋没。
   */
  listApplicableStrategyExperiences(
    state: Sts2GameState,
    options: { decisionType?: string; limit?: number } = {},
  ): Sts2MatchedStrategyExperience[] {
    const { gameCharacter, runMode } = extractScopeFromState(state);
    const strictCharacter = Boolean(
      gameCharacter && options.decisionType && STRICT_CHARACTER_DECISIONS.has(options.decisionType),
    );
    const charClause = strictCharacter
      ? 'AND game_character = ?'
      : gameCharacter
        ? "AND game_character IN ('ALL', ?)"
        : "AND (? IS NULL OR game_character IS NULL OR game_character = 'ALL' OR game_character = ?)";
    const charParams = strictCharacter
      ? [gameCharacter]
      : gameCharacter
        ? [gameCharacter]
        : [gameCharacter, gameCharacter];
    const rows = this.db.prepare(`
      SELECT experience_id, decision_type, supporting_runs, challenging_runs, source_run_ids,
             confidence, status, counterexample, lesson_text, reasoning_text, updated_at,
             EXISTS (
               SELECT 1 FROM sts2_learning_issues i
               WHERE i.experience_id = sts2_strategy_experiences.experience_id
                 AND i.source_kind = 'audience'
             ) AS is_audience
      FROM sts2_strategy_experiences
      WHERE character_id = ?
        AND status = 'active'
        AND supporting_runs > 0
        AND NOT (confidence = 'low' AND supporting_runs < 2)
        AND NOT (challenging_runs >= 2 AND challenging_runs >= supporting_runs)
        ${charClause}
        AND (? IS NULL OR run_mode IS NULL OR run_mode = 'ALL' OR run_mode = ?)
      ORDER BY CASE confidence WHEN 'high' THEN 3 WHEN 'medium' THEN 2 ELSE 1 END DESC,
               supporting_runs DESC,
               updated_at DESC
      LIMIT 200
    `).all(this.characterId, ...charParams, runMode, runMode) as unknown as Array<Sts2StoredStrategyExperience & { is_audience?: number }>;
    const matched: Sts2MatchedStrategyExperience[] = [];
    if (rows.length) {
      const placeholders = rows.map(() => '?').join(',');
      const conditionRows = this.db.prepare(`
        SELECT experience_id, conditions_json, status
        FROM sts2_strategy_conditions
        WHERE experience_id IN (${placeholders})
      `).all(...rows.map(row => row.experience_id)) as unknown as Array<{
        experience_id: string; conditions_json: string; status: string;
      }>;
      const conditions = new Map(conditionRows
        .filter(row => row.status !== 'retired')
        .map(row => [row.experience_id, row.conditions_json]));
      const audienceExpIds = rows.filter(row => row.is_audience).map(row => row.experience_id);
      const speakerByExpId = new Map<string, string>();
      if (audienceExpIds.length) {
        const issuePlaceholders = audienceExpIds.map(() => '?').join(',');
        const issueRows = this.db.prepare(`
          SELECT experience_id, context_json, question
          FROM sts2_learning_issues
          WHERE character_id = ?
            AND source_kind = 'audience'
            AND experience_id IN (${issuePlaceholders})
          ORDER BY updated_at DESC, rowid DESC
        `).all(this.characterId, ...audienceExpIds) as unknown as Array<{
          experience_id: string | null; context_json: string | null; question: string | null;
        }>;
        for (const issueRow of issueRows) {
          if (!issueRow.experience_id || speakerByExpId.has(issueRow.experience_id)) continue;
          const speaker = extractSts2AudienceSpeaker({
            contextJson: issueRow.context_json,
            question: issueRow.question,
          });
          if (speaker) speakerByExpId.set(issueRow.experience_id, speaker);
        }
      }
      for (const row of rows) {
        if (!isExperienceDecisionTypeCompatible(row.decision_type, options.decisionType)) continue;
        const raw = conditions.get(row.experience_id);
        let parsed: unknown = [];
        if (raw) {
          try { parsed = JSON.parse(raw); } catch { parsed = []; }
        }
        const result = matchSts2StrategyConditions(parsed, state);
        if (!result.eligible) continue;
        const speaker = row.is_audience ? speakerByExpId.get(row.experience_id) : undefined;
        matched.push({
          ...row,
          manual_review_needed: result.manual_review_needed,
          checks: result.checks,
          source: row.is_audience ? 'audience' : 'self',
          ...(speaker ? { speaker } : {}),
        });
      }
    }
    const rank = (row: Sts2MatchedStrategyExperience) => (row.decision_type === options.decisionType ? 4 : 0)
      + (row.manual_review_needed ? 0 : 2)
      + ({ high: 3, medium: 2, low: 1 } as const)[row.confidence]
      + Math.min(2, row.supporting_runs * 0.5);
    matched.sort((left, right) => rank(right) - rank(left) || right.updated_at.localeCompare(left.updated_at));
    const maxLimit = Math.max(1, Math.min(12, options.limit ?? 6));

    // 待验证试错位：额外允许最多 1 条严格匹配当前职业的 low(sr=1) 新经验（含群聊单局经验）带 trial: true 参与试错
    let trialExp: Sts2MatchedStrategyExperience | undefined;
    if (gameCharacter && gameCharacter !== 'ALL') {
      const seenIds = new Set(matched.map(m => m.experience_id));
      const trialRows = this.db.prepare(`
        SELECT experience_id, decision_type, supporting_runs, challenging_runs, source_run_ids,
               confidence, status, counterexample, lesson_text, reasoning_text, updated_at,
               EXISTS (
                 SELECT 1 FROM sts2_learning_issues i
                 WHERE i.experience_id = sts2_strategy_experiences.experience_id
                   AND i.source_kind = 'audience'
               ) AS is_audience
        FROM sts2_strategy_experiences
        WHERE character_id = ?
          AND status = 'active'
          AND confidence = 'low'
          AND supporting_runs = 1
          AND NOT (challenging_runs >= 2 AND challenging_runs >= supporting_runs)
          AND game_character = ?
          AND (? IS NULL OR run_mode IS NULL OR run_mode = 'ALL' OR run_mode = ?)
        ORDER BY is_audience DESC, updated_at DESC
        LIMIT 20
      `).all(this.characterId, gameCharacter, runMode, runMode) as unknown as Array<Sts2StoredStrategyExperience & { is_audience?: number }>;
      const trialFiltered = trialRows.filter(r =>
        !seenIds.has(r.experience_id)
        && isExperienceDecisionTypeCompatible(r.decision_type, options.decisionType),
      );
      if (trialFiltered.length) {
        const tPlaceholders = trialFiltered.map(() => '?').join(',');
        const tCondRows = this.db.prepare(`
          SELECT experience_id, conditions_json, status FROM sts2_strategy_conditions
          WHERE experience_id IN (${tPlaceholders})
        `).all(...trialFiltered.map(r => r.experience_id)) as unknown as Array<{
          experience_id: string; conditions_json: string; status: string;
        }>;
        const tCondMap = new Map(tCondRows.filter(r => r.status !== 'retired').map(r => [r.experience_id, r.conditions_json]));
        const trialAudienceIds = trialFiltered.filter(r => r.is_audience).map(r => r.experience_id);
        const trialSpeakerById = new Map<string, string>();
        if (trialAudienceIds.length) {
          const iPlaceholders = trialAudienceIds.map(() => '?').join(',');
          const iRows = this.db.prepare(`
            SELECT experience_id, context_json, question
            FROM sts2_learning_issues
            WHERE character_id = ? AND source_kind = 'audience' AND experience_id IN (${iPlaceholders})
            ORDER BY updated_at DESC, rowid DESC
          `).all(this.characterId, ...trialAudienceIds) as unknown as Array<{
            experience_id: string | null; context_json: string | null; question: string | null;
          }>;
          for (const ir of iRows) {
            if (!ir.experience_id || trialSpeakerById.has(ir.experience_id)) continue;
            const speaker = extractSts2AudienceSpeaker({ contextJson: ir.context_json, question: ir.question });
            if (speaker) trialSpeakerById.set(ir.experience_id, speaker);
          }
        }
        const eligibleTrials: Array<Sts2MatchedStrategyExperience & { is_audience?: number }> = [];
        for (const row of trialFiltered) {
          const raw = tCondMap.get(row.experience_id);
          let parsed: unknown = [];
          if (raw) { try { parsed = JSON.parse(raw); } catch { parsed = []; } }
          const result = matchSts2StrategyConditions(parsed, state);
          if (!result.eligible) continue;
          const speaker = row.is_audience ? trialSpeakerById.get(row.experience_id) : undefined;
          eligibleTrials.push({
            ...row,
            manual_review_needed: result.manual_review_needed,
            checks: result.checks,
            trial: true,
            source: row.is_audience ? 'audience' : 'self',
            ...(speaker ? { speaker } : {}),
          });
        }
        eligibleTrials.sort((a, b) =>
          (Number(Boolean(b.is_audience)) - Number(Boolean(a.is_audience)))
          || ((b.decision_type === options.decisionType ? 1 : 0) - (a.decision_type === options.decisionType ? 1 : 0))
          || b.updated_at.localeCompare(a.updated_at));
        if (eligibleTrials[0]) {
          const { is_audience: _drop, ...chosenTrial } = eligibleTrials[0];
          trialExp = chosenTrial;
        }
      }
    }

    if (!trialExp) return matched.slice(0, maxLimit);
    return [...matched.slice(0, Math.max(0, maxLimit - 1)), trialExp];
  }

  /** 本局连贯计划：近期决策、最近一次整幕路线、最近一次构筑取舍与本幕改线记录。 */
  readRunContinuity(runId: number, options: { act?: number; limit?: number } = {}): Sts2RunContinuity | null {
    if (!Number.isSafeInteger(runId) || runId <= 0) return null;
    const limit = Math.max(3, Math.min(20, options.limit ?? 8));
    const rows = this.db.prepare(`
      SELECT decision_type, act, floor, candidates_json, selected_index, reason
      FROM sts2_decision_records
      WHERE character_id = ? AND run_id = ?
      ORDER BY act DESC, floor DESC, rowid DESC
      LIMIT ?
    `).all(this.characterId, runId, limit * 4) as unknown as Array<{
      decision_type: string; act: number; floor: number;
      candidates_json: string; selected_index: number; reason: string;
    }>;
    if (!rows.length) return null;
    const choiceOf = (row: typeof rows[number]): string => {
      try {
        const candidates = JSON.parse(row.candidates_json) as Array<{ index?: number; label?: string }>;
        const hit = candidates.find(candidate => candidate.index === row.selected_index);
        return (hit?.label ?? '').slice(0, 80);
      } catch { return ''; }
    };
    const planRows = rows.filter(row => row.decision_type === 'map_route_plan');
    const routeRow = planRows[0];
    const buildRow = rows.find(row => ['card_reward', 'card_upgrade', 'card_removal', 'card_transform',
      'card_enchant', 'shop'].includes(row.decision_type));
    const act = options.act ?? rows[0].act;
    const revisions = planRows.filter(row => row.act === act).slice(0, 3)
      .map(row => ({ floor: row.floor, summary: choiceOf(row), reason: row.reason.slice(0, 240) }));

    const playbookRows = this.db.prepare(`
      SELECT act, floor, json_extract(state_json, '$.build_playbook') AS playbook
      FROM sts2_decision_records
      WHERE character_id = ? AND run_id = ?
        AND json_valid(state_json)
        AND json_extract(state_json, '$.build_playbook') IS NOT NULL
      ORDER BY act DESC, floor DESC, rowid DESC
      LIMIT 12
    `).all(this.characterId, runId) as unknown as Array<{ act: number; floor: number; playbook: string }>;
    const playbookRow = playbookRows[0];

    let playbookBlock: { act: number; updated_floor: number; summary: string } | undefined;
    if (playbookRow?.playbook) {
      const parsedPb = safeJsonParse<{ text?: unknown; floor?: unknown } | string | null>(playbookRow.playbook, null);
      const text = typeof parsedPb === 'object' && parsedPb !== null && typeof parsedPb.text === 'string'
        ? parsedPb.text.trim()
        : String(playbookRow.playbook).trim();
      const updatedFloor = typeof parsedPb === 'object' && parsedPb !== null && Number.isSafeInteger(parsedPb.floor)
        ? Number(parsedPb.floor)
        : playbookRow.floor;
      if (text) {
        playbookBlock = {
          act: playbookRow.act,
          updated_floor: updatedFloor,
          summary: `[第${updatedFloor}层更新] ${text}`.slice(0, 120),
        };
      }
    }

    const pivotHistory = detectSts2BuildPivotHistory(
      playbookRows.slice().reverse().map(row => {
        const parsedPb = safeJsonParse<{ text?: unknown } | string | null>(row.playbook, null);
        const text = typeof parsedPb === 'object' && parsedPb !== null && typeof parsedPb.text === 'string'
          ? parsedPb.text
          : String(row.playbook);
        return { floor: row.floor, text };
      }).filter(entry => entry.text.trim().length > 0),
    );

    const isDeterministicPlaceholder = (row: typeof rows[number]): boolean => {
      const reason = row.reason.trim();
      return /^(唯一|确定性|仅剩|基础.*优先|默认跳过|直通)/.test(reason)
        || reason.includes('唯一可选')
        || reason.includes('唯一合法');
    };
    const filteredHistoryRows = rows.filter(row => !isDeterministicPlaceholder(row));
    const historyRows = (filteredHistoryRows.length ? filteredHistoryRows : rows).slice(0, limit);

    return {
      history: historyRows.map(row => ({
        act: row.act, floor: row.floor, decision_type: row.decision_type,
        choice: choiceOf(row), reason: row.reason.slice(0, 240),
      })).reverse(),
      current_plan: {
        as_of: { decision_type: rows[0].decision_type, act: rows[0].act, floor: rows[0].floor },
        ...(playbookBlock ? { playbook: playbookBlock } : {}),
        ...(routeRow ? { route: { summary: choiceOf(routeRow), reason: routeRow.reason.slice(0, 300), floor: routeRow.floor } } : {}),
        ...(buildRow ? { build: { summary: choiceOf(buildRow), reason: buildRow.reason.slice(0, 300), floor: buildRow.floor } } : {}),
        ...(pivotHistory.length ? { pivot_history: pivotHistory } : {}),
        ...(revisions.length ? { recent_revisions: revisions } : {}),
      },
    };
  }

  /** 汇总本局复盘产出的群友建议与召回经验验收反馈（最多 2 条，供结束战报使用）。 */
  readRunLearningFeedback(runId: number): Sts2RunLearningFeedback[] {
    if (!Number.isSafeInteger(runId) || runId <= 0) return [];
    const results: Sts2RunLearningFeedback[] = [];
    const seenTopics = new Set<string>();

    // 优先汇总本局实测核验过的活手册/实体备忘采纳反馈（被推翻或收窄的排在前面）。
    const pbAppRows = this.db.prepare(`
      SELECT a.verdict, a.verdict_reason, r.rule_id, r.source_kind, r.rule_text
      FROM sts2_playbook_applications a
      JOIN sts2_playbook_rules r ON r.rule_id = a.rule_id AND r.character_id = a.character_id
      WHERE a.character_id = ? AND a.run_id = ?
        AND a.verdict IN ('confirmed', 'narrowed', 'overturned', 'challenged')
      ORDER BY CASE a.verdict WHEN 'overturned' THEN 0 WHEN 'narrowed' THEN 1 WHEN 'challenged' THEN 2 ELSE 3 END,
               CASE WHEN r.source_kind = 'audience' THEN 0 ELSE 1 END,
               a.updated_at DESC,
               a.rowid DESC
      LIMIT 6
    `).all(this.characterId, runId) as Array<{
      verdict: string; verdict_reason: string; rule_id: string; source_kind: string; rule_text: string;
    }>;
    const seenRuleIds = new Set<string>();
    for (const row of pbAppRows) {
      if (results.length >= 2) break;
      if (seenRuleIds.has(row.rule_id)) continue;
      seenRuleIds.add(row.rule_id);
      const topic = row.rule_text.replace(/\s+/gu, ' ').trim().slice(0, 80);
      if (!topic || seenTopics.has(topic)) continue;
      seenTopics.add(topic);
      results.push({
        source: row.source_kind === 'audience' ? 'audience' : 'self',
        topic,
        outcome: row.verdict,
        reason: row.verdict_reason.replace(/\s+/gu, ' ').trim().slice(0, 120),
      });
    }

    const issueRows = this.db.prepare(`
      SELECT i.source_kind, i.question, i.hypothesis, i.status, r.reason
      FROM sts2_learning_issue_reviews r
      JOIN sts2_learning_issues i ON i.issue_id = r.issue_id
      WHERE r.run_id = ? AND i.character_id = ?
        AND COALESCE(i.kind, '') <> 'mechanism'
        AND i.status IN ('validated', 'rejected')
        AND NOT (i.run_id = r.run_id AND COALESCE(i.decision_id, '') <> '')
      ORDER BY (CASE WHEN i.source_kind = 'audience' THEN 0 ELSE 1 END), r.rowid DESC
      LIMIT 4
    `).all(runId, this.characterId) as Array<{
      source_kind: string; question: string; hypothesis: string; status: string; reason: string;
    }>;

    for (const row of issueRows) {
      if (results.length >= 2) break;
      const topic = (row.hypothesis || row.question).replace(/\s+/gu, ' ').trim().slice(0, 80);
      if (!topic || seenTopics.has(topic)) continue;
      seenTopics.add(topic);
      results.push({
        source: row.source_kind === 'audience' ? 'audience' : 'self',
        topic,
        outcome: row.status,
        reason: row.reason.replace(/\s+/gu, ' ').trim().slice(0, 120),
      });
    }

    if (results.length < 2) {
      const recalledIds = new Set(this.readRunRecalledExperienceIds(runId));
      const evRows = this.db.prepare(`
        SELECT ev.experience_id, ev.stance, ev.evidence, e.lesson_text,
               EXISTS (
                 SELECT 1 FROM sts2_learning_issues i
                 WHERE i.experience_id = e.experience_id AND i.source_kind = 'audience'
               ) AS is_audience
        FROM sts2_strategy_evidence ev
        JOIN sts2_strategy_experiences e ON e.experience_id = ev.experience_id
        WHERE ev.run_id = ? AND e.character_id = ?
          AND NOT EXISTS (
            SELECT 1 FROM sts2_learning_issues mi
            WHERE mi.experience_id = e.experience_id AND mi.kind = 'mechanism'
          )
        ORDER BY is_audience DESC, ev.rowid DESC
        LIMIT 6
      `).all(runId, this.characterId) as Array<{
        experience_id: string; stance: string; evidence: string; lesson_text: string; is_audience: number;
      }>;
      for (const row of evRows) {
        if (results.length >= 2) break;
        // 仅纳入本局决策实际召回过的经验，避免把局后复盘刚由聊天讨论生成的新经验写成「本局实测」。
        if (!recalledIds.has(row.experience_id)) continue;
        const topic = row.lesson_text.replace(/\s+/gu, ' ').trim().slice(0, 80);
        if (!topic || seenTopics.has(topic)) continue;
        seenTopics.add(topic);
        results.push({
          source: row.is_audience ? 'audience' : 'self',
          topic,
          outcome: row.stance,
          reason: row.evidence.replace(/\s+/gu, ' ').trim().slice(0, 120),
        });
      }
    }

    return results;
  }

  /** 尚未验证的教学判断：优先本局，其次同职业同模式的历史悬置项。 */
  readPendingTeachingChecks(options: {
    runId?: number;
    limit?: number;
    gameCharacter?: string;
    runMode?: string;
    decisionType?: string;
  } = {}): Sts2PendingTeachingCheck[] {
    const limit = Math.max(1, Math.min(10, options.limit ?? 5));
    const gameCharacter = normalizeSts2GameCharacter(options.gameCharacter);
    const runMode = normalizeSts2RunMode(options.runMode);
    const strictCharacter = Boolean(
      gameCharacter && options.decisionType && STRICT_CHARACTER_DECISIONS.has(options.decisionType),
    );
    const charClause = strictCharacter
      ? 'AND game_character = ?'
      : gameCharacter
        ? "AND game_character IN ('ALL', ?)"
        : "AND (? IS NULL OR game_character IS NULL OR game_character = 'ALL' OR game_character = ?)";
    const charParams = strictCharacter
      ? [gameCharacter]
      : gameCharacter
        ? [gameCharacter]
        : [gameCharacter, gameCharacter];
    const rows = this.db.prepare(`
      SELECT issue_id, kind, status, question, hypothesis, next_check, context_json, game_character, run_mode
      FROM sts2_learning_issues
      WHERE character_id = ? AND status IN ('open', 'testing')
        ${charClause}
        AND (? IS NULL OR run_mode IS NULL OR run_mode = 'ALL' OR run_mode = ?)
      ORDER BY (CASE WHEN run_id = ? THEN 0 ELSE 1 END), updated_at DESC
      LIMIT ?
    `).all(
      this.characterId,
      ...charParams,
      runMode, runMode,
      options.runId ?? 0,
      limit * 2,
    ) as unknown as Array<{
      issue_id: string; kind: string; status: string; question: string;
      hypothesis: string; next_check: string; context_json: string;
      game_character: string | null; run_mode: string | null;
    }>;
    const checks: Sts2PendingTeachingCheck[] = [];
    for (const row of rows) {
      let act: number | null = null;
      let floor: number | null = null;
      try {
        const context = JSON.parse(row.context_json) as { act?: unknown; floor?: unknown; profession?: unknown };
        if (gameCharacter && !row.game_character && context.profession) {
          const legacyChar = normalizeSts2GameCharacter(context.profession);
          if (legacyChar && legacyChar !== 'ALL' && legacyChar !== gameCharacter) continue;
        }
        if (Number.isSafeInteger(context.act)) act = Number(context.act);
        if (Number.isSafeInteger(context.floor)) floor = Number(context.floor);
      } catch { /* 上下文缺失时只给判断本身 */ }
      const speaker = extractSts2AudienceSpeaker({ contextJson: row.context_json, question: row.question });
      checks.push({
        issue_id: row.issue_id, kind: row.kind, status: row.status,
        question: row.question.slice(0, 200), hypothesis: row.hypothesis.slice(0, 200),
        next_check: row.next_check.slice(0, 200), act, floor,
        ...(speaker ? { speaker } : {}),
      });
      if (checks.length >= limit) break;
    }
    return checks;
  }

  /** 该决策挂着的教学问题，用于决策执行后回写观察。 */
  readTeachingIssueIdsForDecision(decisionId: string): string[] {
    if (!decisionId) return [];
    return (this.db.prepare(`
      SELECT issue_id FROM sts2_learning_issues WHERE character_id = ? AND decision_id = ?
    `).all(this.characterId, decisionId) as unknown as Array<{ issue_id: string }>).map(row => row.issue_id);
  }

  /** 该表在全目录零读取，已停写保留结构以兼容旧库。 */
  recordTeachingObservation(_input: {
    runId: number;
    decisionId: string;
    decisionType: string;
    issueIds: readonly string[];
    outcome: string;
    reason?: string;
  }): number {
    return 0;
  }

  /** 记录或更新一次决策痕迹；同一决策的重试累加次数并保留最长耗时。 */
  recordDecisionTrace(trace: {
    decisionId: string;
    runId: number;
    decisionType: string;
    act: number;
    floor: number;
    backend: string;
    model?: string;
    status: string;
    promptChars?: number;
    queryRounds?: number;
    queries?: string[];
    elapsedMs?: number;
    attempts?: number;
    fallback?: string;
    detail?: string;
  }): boolean {
    if (!/^[\w-]{1,120}$/.test(trace.decisionId) || !Number.isSafeInteger(trace.runId) || trace.runId <= 0
      || !trace.decisionType || !trace.status) return false;
    const queriesJson = Array.isArray(trace.queries) && trace.queries.length > 0
      ? JSON.stringify(trace.queries)
      : null;
    const res = this.db.prepare(`
      INSERT INTO sts2_decision_traces (
        decision_id, run_id, decision_type, act, floor, backend, model, status,
        prompt_chars, query_rounds, queries_json, elapsed_ms, attempts, fallback, detail
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(decision_id) DO UPDATE SET
        status = excluded.status,
        model = COALESCE(excluded.model, model),
        prompt_chars = MAX(prompt_chars, excluded.prompt_chars),
        query_rounds = MAX(query_rounds, excluded.query_rounds),
        queries_json = COALESCE(excluded.queries_json, queries_json),
        elapsed_ms = MAX(elapsed_ms, excluded.elapsed_ms),
        attempts = MAX(attempts, excluded.attempts),
        fallback = COALESCE(excluded.fallback, fallback),
        detail = COALESCE(excluded.detail, detail)
    `).run(
      trace.decisionId, trace.runId, trace.decisionType,
      Math.max(0, trace.act || 0), Math.max(0, trace.floor || 0), trace.backend || 'local',
      trace.model ?? null, trace.status,
      Math.max(0, trace.promptChars ?? 0), Math.max(0, trace.queryRounds ?? 0), queriesJson,
      Math.max(0, trace.elapsedMs ?? 0), Math.max(1, trace.attempts ?? 1),
      trace.fallback ?? null, trace.detail ? trace.detail.slice(0, 500) : null,
    );
    return Number(res.changes) > 0;
  }

  /** 读取决策痕迹；不传 runId 时按时间倒序取最近的记录。 */
  readDecisionTraces(options: { runId?: number; limit?: number } = {}): Sts2DecisionTrace[] {
    const limit = Math.max(1, Math.min(500, options.limit ?? 50));
    const runId = Number.isSafeInteger(options.runId) && (options.runId ?? 0) > 0 ? Number(options.runId) : null;
    const columns = `decision_id, run_id, decision_type, act, floor, backend, model, status,
             prompt_chars, query_rounds, queries_json, elapsed_ms, attempts, fallback, detail, created_at`;
    const rows = runId === null
      ? this.db.prepare(`SELECT ${columns} FROM sts2_decision_traces
          ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(limit)
      : this.db.prepare(`SELECT ${columns} FROM sts2_decision_traces
          WHERE run_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(runId, limit);
    return rows as unknown as Sts2DecisionTrace[];
  }

  /** 汇总决策可靠性：总数、失败、重试、截断与端点回落次数。 */
  summarizeDecisionTraces(runId?: number): {
    total: number; ok: number; failed: number; retried: number; truncated: number; fallback: number;
  } {
    const run = Number.isSafeInteger(runId) && (runId ?? 0) > 0 ? Number(runId) : null;
    const statement = this.db.prepare(`
      SELECT COUNT(*) AS total,
             COALESCE(SUM(status = 'ok'), 0) AS ok,
             COALESCE(SUM(status <> 'ok'), 0) AS failed,
             COALESCE(SUM(attempts > 1), 0) AS retried,
             COALESCE(SUM(status = 'model_truncated'), 0) AS truncated,
             COALESCE(SUM(fallback IS NOT NULL), 0) AS fallback
      FROM sts2_decision_traces
      ${run === null ? '' : 'WHERE run_id = ?'}
    `);
    const row = (run === null ? statement.get() : statement.get(run)) as Record<string, number>;
    return {
      total: Number(row.total) || 0,
      ok: Number(row.ok) || 0,
      failed: Number(row.failed) || 0,
      retried: Number(row.retried) || 0,
      truncated: Number(row.truncated) || 0,
      fallback: Number(row.fallback) || 0,
    };
  }

  /** 原子持久化一局复盘结论、新经验、试行计划结果与学习问题复审状态。 */
  saveRunReviewResult(input: {
    runId: number;
    gameCharacter?: string;
    runMode?: string;
    reviewSnapshot: Record<string, unknown>;
    practiceUpdates: Array<{ id: string; status: string; lastReason?: string; acquiredRunId?: number; acquiredDecisionId?: string; reviewJson?: string }>;
    issueUpdates: Array<{
      issueId: string; status: string; hypothesis?: string; nextCheck?: string;
      experienceId?: string; disposition: string; reason: string; evidenceJson: string;
    }>;
    experiences: Array<{
      experienceId: string; decisionType: string; lesson: string; reasoning: string;
      stance: 'support' | 'challenge' | 'neutral'; evidence: string; decisionId: string;
      principleKey: string; learningJson: string; evidenceJson: string;
      gameCharacter?: string; runMode?: string;
      /** 适用条件；为空表示这条经验不限局面。 */
      conditions?: Sts2StrategyCondition[];
    }>;
  }): boolean {
    const existing = this.db.prepare(
      'SELECT review_status, report_json FROM sts2_run_learning WHERE run_id = ? AND character_id = ?',
    ).get(input.runId, this.characterId) as { review_status: string; report_json: string } | undefined;
    if (!existing || existing.review_status === 'complete') return false;
    const report = safeJsonParse<Record<string, unknown>>(existing.report_json, {});
    const runChar = normalizeSts2GameCharacter(input.gameCharacter ?? report.character);
    const runMode = normalizeSts2RunMode(input.runMode ?? report.runMode ?? report.playMode);

    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const p of input.practiceUpdates) {
        this.db.prepare(`
          UPDATE sts2_practice_plans
          SET status = ?,
              last_reason = COALESCE(?, last_reason),
              acquired_run_id = COALESCE(?, acquired_run_id),
              acquired_decision_id = COALESCE(?, acquired_decision_id),
              review_json = COALESCE(?, review_json),
              updated_at = CURRENT_TIMESTAMP
          WHERE id = ? AND character_id = ?
        `).run(
          p.status, p.lastReason ?? null, p.acquiredRunId ?? null, p.acquiredDecisionId ?? null,
          p.reviewJson ?? null, p.id, this.characterId,
        );
      }

      for (const issue of input.issueUpdates) {
        this.db.prepare(`
          UPDATE sts2_learning_issues
          SET status = ?,
              hypothesis = CASE WHEN ? <> '' THEN ? ELSE hypothesis END,
              next_check = CASE WHEN ? <> '' THEN ? ELSE next_check END,
              experience_id = COALESCE(?, experience_id),
              last_review_run_id = ?,
              updated_at = CURRENT_TIMESTAMP
          WHERE issue_id = ? AND character_id = ?
        `).run(
          issue.status,
          issue.hypothesis ?? '', issue.hypothesis ?? '',
          issue.nextCheck ?? '', issue.nextCheck ?? '',
          issue.experienceId ?? null,
          input.runId,
          issue.issueId,
          this.characterId,
        );
        this.db.prepare(`
          INSERT OR REPLACE INTO sts2_learning_issue_reviews (
            issue_id, run_id, disposition, reason, evidence_json, experience_id, next_check
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(
          issue.issueId, input.runId, issue.disposition, issue.reason,
          issue.evidenceJson, issue.experienceId ?? null, issue.nextCheck ?? '',
        );
      }

      this.writeStrategyExperienceRows(input.runId, runChar, runMode, input.experiences);

      this.db.prepare(`
        UPDATE sts2_run_learning
        SET review_status = 'complete', review_json = ?, updated_at = CURRENT_TIMESTAMP
        WHERE run_id = ? AND character_id = ?
      `).run(JSON.stringify(input.reviewSnapshot), input.runId, this.characterId);
      this.db.exec('COMMIT');
      return true;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /**
   * 赛后补复盘的经验晋升：只把本次新判为 validated 的群友纠正沉淀成策略经验。
   * 走同一套合并/计数规则，但不动 `review_status`、不重跑整局复盘，
   * 因此不会把这一局已有的经验再累加一次 supporting_runs。
   */
  promoteStrategyExperiences(
    runId: number,
    experiences: Parameters<Sts2LocalStore['saveRunReviewResult']>[0]['experiences'],
  ): number {
    if (!experiences.length) return 0;
    const record = this.readRunLearning(runId);
    if (!record) return 0;
    const runChar = normalizeSts2GameCharacter(record.report.character);
    const runMode = normalizeSts2RunMode(record.report.runMode);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const written = this.writeStrategyExperienceRows(runId, runChar, runMode, experiences, {
        skipRunAlreadyEvidenced: true,
      });
      this.db.exec('COMMIT');
      return written;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* 回滚失败不覆盖原始错误 */ }
      throw error;
    }
  }

  /**
   * 写入一批策略经验（合并同义原则、累加支持/反驳计数、同步条件与证据）。
   * 调用方负责事务边界。
   */
  private writeStrategyExperienceRows(
    runId: number,
    runChar: string | null | undefined,
    runMode: string | null | undefined,
    experiences: Parameters<Sts2LocalStore['saveRunReviewResult']>[0]['experiences'],
    options: { skipRunAlreadyEvidenced?: boolean } = {},
  ): number {
    let written = 0;
    for (const exp of experiences) {
      const condChar = exp.conditions?.find(c => c.path === 'player.character')?.value;
      const condMode = exp.conditions?.find(c => c.path === 'run.game_mode')?.value;
      const expChar = normalizeSts2GameCharacter(exp.gameCharacter ?? condChar)
        ?? (/通用|全职业/u.test(exp.reasoning) ? 'ALL' : runChar ?? null);
      const expMode = normalizeSts2RunMode(exp.runMode ?? condMode)
        ?? (/通用|全模式/u.test(exp.reasoning) ? 'ALL' : runMode ?? null);
      const scope = { gameCharacter: expChar ?? undefined, runMode: expMode ?? undefined };

      const rawRequested = this.readStrategyExperienceRow(exp.experienceId);
      const scopeCompatible = (row: NonNullable<typeof rawRequested>) =>
        (!expChar || !row.game_character || row.game_character === 'ALL' || expChar === 'ALL' || row.game_character === expChar)
        && (!expMode || !row.run_mode || row.run_mode === 'ALL' || expMode === 'ALL' || row.run_mode === expMode);
      const requested = rawRequested && scopeCompatible(rawRequested) ? rawRequested : undefined;
      // 模型漏填或填错 experienceId 时按同职业同模式原则文本兜底并入同义经验，禁止跨职业/跨模式误并。
      const declaredEntities = safeJsonParse<{ card_ids?: unknown }>(exp.learningJson, {}).card_ids;
      const matchedId = requested
        ? exp.experienceId
        : this.findStrategyExperienceId(
          exp.decisionType,
          exp.principleKey,
          Array.isArray(declaredEntities) ? declaredEntities.map(String) : [],
          scope,
        );
      const experienceId = matchedId ?? (rawRequested && !requested ? randomUUID() : exp.experienceId);
      // 补复盘与主复盘共用同一局时，这一局已经给过该经验的证据就不再计数，避免同一局被算两次。
      if (options.skipRunAlreadyEvidenced && this.hasStrategyEvidence(experienceId, runId)) continue;
      const prior = requested ?? (experienceId === exp.experienceId || !matchedId
        ? undefined
        : this.readStrategyExperienceRow(experienceId));
      // 既不支持也不推翻既有经验的观察不落新行，避免制造 sup=0 的永久低分条目。
      if (!prior && exp.stance === 'neutral') continue;
      const runIds = new Set(safeJsonParse<number[]>(prior?.source_run_ids, []));
      runIds.add(runId);
      const sup = (prior?.supporting_runs ?? 0) + (exp.stance === 'support' ? 1 : 0);
      const chal = (prior?.challenging_runs ?? 0) + (exp.stance === 'challenge' ? 1 : 0);
      const confidence = sts2ExperienceConfidence(sup, chal);
      const status = prior?.status === 'retired' || sts2ExperienceRetired(sup, chal) ? 'retired' : 'active';
      if (!prior) {
        this.db.prepare(`
          INSERT INTO sts2_strategy_experiences (
            experience_id, character_id, decision_type, memory_id,
            supporting_runs, challenging_runs, source_run_ids, confidence, status, counterexample, lesson_text, reasoning_text,
            game_character, run_mode
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          experienceId, this.characterId, exp.decisionType, `local_${experienceId}`,
          sup, chal, JSON.stringify([...runIds]), confidence, status,
          exp.stance === 'challenge' ? exp.evidence : '', exp.lesson, exp.reasoning,
          expChar, expMode,
        );
      } else {
        this.db.prepare(`
          UPDATE sts2_strategy_experiences
          SET supporting_runs = ?, challenging_runs = ?, source_run_ids = ?, confidence = ?, status = ?,
              counterexample = CASE WHEN ? = 'challenge' THEN ? ELSE counterexample END,
              lesson_text = CASE WHEN ? <> '' THEN ? ELSE lesson_text END,
              reasoning_text = CASE WHEN ? <> '' THEN ? ELSE reasoning_text END,
              game_character = COALESCE(game_character, ?),
              run_mode = COALESCE(run_mode, ?),
              updated_at = CURRENT_TIMESTAMP
          WHERE experience_id = ? AND character_id = ?
        `).run(
          sup, chal, JSON.stringify([...runIds]), confidence, status,
          exp.stance, exp.evidence,
          exp.lesson, exp.lesson,
          exp.reasoning, exp.reasoning,
          expChar, expMode,
          experienceId, this.characterId,
        );
        if (prior.lesson_text && prior.lesson_text !== exp.lesson) {
          this.db.prepare(`
            INSERT OR REPLACE INTO sts2_strategy_revisions (
              experience_id, run_id, lesson, applicability, previous_lesson, stance
            ) VALUES (?, ?, ?, ?, ?, ?)
          `).run(experienceId, runId, exp.lesson, exp.reasoning, prior.lesson_text, exp.stance);
        }
      }
      if (exp.conditions?.length) {
        const priorCondition = this.db.prepare(
          'SELECT revision FROM sts2_strategy_conditions WHERE experience_id = ?',
        ).get(experienceId) as { revision: number } | undefined;
        this.db.prepare(`
          INSERT INTO sts2_strategy_conditions (
            experience_id, conditions_json, dependencies_json, status, revision, since_run_id
          ) VALUES (?, ?, '{}', ?, ?, ?)
          ON CONFLICT(experience_id) DO UPDATE SET
            conditions_json = excluded.conditions_json,
            revision = excluded.revision,
            since_run_id = excluded.since_run_id,
            status = CASE WHEN excluded.status = 'retired' THEN 'retired' ELSE sts2_strategy_conditions.status END
        `).run(
          experienceId, JSON.stringify(exp.conditions), status === 'retired' ? 'retired' : 'candidate',
          (priorCondition?.revision ?? 0) + 1, runId,
        );
      } else if (status === 'retired') {
        this.db.prepare(
          `UPDATE sts2_strategy_conditions SET status = 'retired' WHERE experience_id = ?`,
        ).run(experienceId);
      }
      this.db.prepare(`
        INSERT OR REPLACE INTO sts2_strategy_evidence (
          experience_id, run_id, stance, evidence, decision_id
        ) VALUES (?, ?, ?, ?, ?)
      `).run(experienceId, runId, exp.stance, exp.evidence, exp.decisionId);
      this.db.prepare(`
        INSERT OR REPLACE INTO sts2_strategy_learning (
          experience_id, run_id, principle_key, learning_json, evidence_json
        ) VALUES (?, ?, ?, ?, ?)
      `).run(experienceId, runId, exp.principleKey, exp.learningJson, exp.evidenceJson);
      written += 1;
    }
    return written;
  }

  /** 这一局是否已经给过该经验的证据；补复盘的幂等判据。 */
  private hasStrategyEvidence(experienceId: string, runId: number): boolean {
    const row = this.db.prepare(
      'SELECT 1 AS hit FROM sts2_strategy_evidence WHERE experience_id = ? AND run_id = ?',
    ).get(experienceId, runId) as { hit: number } | undefined;
    return Boolean(row);
  }

  /** 读取本局绑定的原始开局委托，用于决策时核对玩家指定挑战条件。 */
  readRunRequest(runId: number | undefined, runSessionId: string | undefined): Record<string, unknown> | null {
    if (!Number.isSafeInteger(runId) || !runSessionId) return null;
    const row = this.db.prepare(
      'SELECT source_json FROM sts2_run_requests WHERE character_id = ? AND run_id = ? AND run_session_id = ?',
    ).get(this.characterId, runId!, runSessionId) as { source_json: string } | undefined;
    return row ? safeJsonParse<Record<string, unknown> | null>(row.source_json, null) : null;
  }

  /** 读取同种子历史归属局摘要，按职业与模式隔离，帮助本地决策了解此前在该种子上的实际路径与教训。 */
  readSeedHistory(seed: string | undefined, excludeRunId?: number, limit = 3, filters?: {
    character?: string;
    runMode?: string;
  }): Array<{
    run_id: number;
    outcome: string;
    act: number;
    floor: number;
    killer: string | null;
    completed_at: string | null;
  }> {
    const clean = typeof seed === 'string' ? seed.trim() : '';
    if (!clean) return [];
    const targetChar = filters?.character ? resolveSts2CharacterTitle(filters.character) : '';
    const targetMode = filters?.runMode ? filters.runMode.trim().toLowerCase() : '';
    const owned = new Set(this.getAgentRunIds());
    const rows = this.db.prepare(`
      SELECT run_id, outcome, report_json
      FROM sts2_run_learning
      WHERE character_id = ? AND json_valid(report_json)
        AND json_extract(report_json, '$.seed') = ?
      ORDER BY run_id DESC
      LIMIT 24
    `).all(this.characterId, clean) as Array<{ run_id: number; outcome: string; report_json: string }>;

    const hits: Array<{ run_id: number; outcome: string; act: number; floor: number; killer: string | null; completed_at: string | null }> = [];
    for (const row of rows) {
      if (!owned.has(row.run_id) || row.run_id === excludeRunId) continue;
      const rep = safeJsonParse<Record<string, unknown>>(row.report_json, {});
      if (targetChar) {
        const repChar = resolveSts2CharacterTitle(typeof rep.character === 'string' ? rep.character : '');
        if (!repChar || repChar !== targetChar) continue;
      }
      if (targetMode) {
        const repMode = String(rep.runMode ?? rep.playMode ?? 'standard').trim().toLowerCase();
        if (repMode !== targetMode) continue;
      }
      hits.push({
        run_id: row.run_id,
        outcome: row.outcome,
        act: Number(rep.act ?? 0),
        floor: Number(rep.floor ?? 0),
        killer: typeof rep.killer === 'string' ? rep.killer : null,
        completed_at: typeof rep.completedAt === 'string' ? rep.completedAt : null,
      });
      if (hits.length >= limit) break;
    }
    return hits;
  }

  /** 查询活手册与实体备忘列表（供复盘输入与管理台使用）。 */
  listPlaybookRules(options: {
    status?: 'active' | 'retired' | 'all';
    scopeKind?: Sts2PlaybookScopeKind;
    gameCharacter?: string | null;
    runMode?: string | null;
    limit?: number;
  } = {}): Sts2PlaybookRule[] {
    const status = options.status ?? 'active';
    const clauses = ['character_id = ?'];
    const params: Array<string | number> = [this.characterId];
    if (status !== 'all') {
      clauses.push('status = ?');
      params.push(status);
    }
    if (options.scopeKind) {
      clauses.push('scope_kind = ?');
      params.push(options.scopeKind);
    }
    const charNorm = normalizeSts2GameCharacter(options.gameCharacter);
    if (charNorm && charNorm !== 'ALL') {
      clauses.push("game_character IN ('ALL', ?)");
      params.push(charNorm);
    }
    const modeNorm = normalizeSts2RunMode(options.runMode);
    if (modeNorm && modeNorm !== 'ALL') {
      clauses.push("run_mode IN ('ALL', ?)");
      params.push(modeNorm);
    }
    const limit = Math.max(1, Math.min(200, options.limit ?? 60));
    return this.db.prepare(`
      SELECT rule_id, scope_kind, scope_key, game_character, run_mode,
             rule_text, rationale, source_kind, source_issue_id, source_run_id,
             status, injected_count, applied_count, confirmed_count, challenged_count,
             last_challenge_reason, last_verified_run_id, last_applied_at, created_at, updated_at
      FROM sts2_playbook_rules
      WHERE ${clauses.join(' AND ')}
      ORDER BY CASE scope_kind WHEN 'scene' THEN 0 ELSE 1 END,
               CASE source_kind WHEN 'audience' THEN 0 WHEN 'operator' THEN 1 ELSE 2 END,
               applied_count DESC,
               updated_at DESC,
               rowid DESC
      LIMIT ?
    `).all(...params, limit) as unknown as Sts2PlaybookRule[];
  }

  /** 按当前决策类型、角色与模式读取直注的场景活手册守则。 */
  listPlaybookRulesForDecision(
    state: Sts2GameState,
    options: { decisionType: string; limit?: number },
  ): Sts2PlaybookRule[] {
    const { gameCharacter, runMode } = extractScopeFromState(state);
    const currentAct = getSts2Act(state);
    const charKey = gameCharacter || 'ALL';
    const modeKey = runMode || 'ALL';
    const scene = mapDecisionTypeToPlaybookScene(options.decisionType);
    const limit = Math.max(1, Math.min(12, options.limit ?? STS2_PLAYBOOK_SCENE_CAP));
    const fetchLimit = Math.min(24, limit * 3);
    const rows = this.db.prepare(`
      SELECT r.rule_id, r.scope_kind, r.scope_key, r.game_character, r.run_mode,
             r.rule_text, r.rationale, r.source_kind, r.source_issue_id, r.source_run_id,
             r.status, r.injected_count, r.applied_count, r.confirmed_count, r.challenged_count,
             r.last_challenge_reason, r.last_verified_run_id, r.last_applied_at, r.created_at, r.updated_at,
             i.context_json AS issue_context_json, i.question AS issue_question
      FROM sts2_playbook_rules r
      LEFT JOIN sts2_learning_issues i ON i.issue_id = r.source_issue_id
      WHERE r.character_id = ?
        AND r.status = 'active'
        AND r.scope_kind = 'scene'
        AND r.scope_key IN (?, 'general')
        AND r.game_character IN ('ALL', ?)
        AND r.run_mode IN ('ALL', ?)
      ORDER BY CASE WHEN r.scope_key = ? THEN 0 ELSE 1 END,
               CASE WHEN r.game_character = ? THEN 0 ELSE 1 END,
               CASE r.source_kind WHEN 'audience' THEN 0 WHEN 'operator' THEN 1 ELSE 2 END,
               r.applied_count DESC,
               r.updated_at DESC,
               r.rowid DESC
      LIMIT ?
    `).all(this.characterId, scene, charKey, modeKey, scene, charKey, fetchLimit) as unknown as Array<
      Sts2PlaybookRule & { issue_context_json?: string | null; issue_question?: string | null }
    >;
    return rows
      .filter(rule => isPlaybookRuleApplicableToState(rule, { act: currentAct, runMode: runMode ?? undefined }))
      .slice(0, limit)
      .map(({ issue_context_json, issue_question, ...rule }) => {
      const speaker = rule.source_kind === 'audience'
        ? extractSts2AudienceSpeaker({ contextJson: issue_context_json, question: issue_question, rationale: rule.rationale })
        : undefined;
      return speaker ? { ...rule, speaker } : rule;
    });
  }

  /** 仅当当前候选文本或上下文实体出现对应卡牌/遗物/事件名称（或牌库持有整局特解型 operator 规则实体）时，精确注入实体备忘。 */
  listEntityNotesForDecision(
    state: Sts2GameState,
    options: { candidateTexts: readonly string[]; entityNames?: ReadonlySet<string>; deckEntityNames?: ReadonlySet<string>; limit?: number },
  ): Sts2PlaybookRule[] {
    const { gameCharacter, runMode } = extractScopeFromState(state);
    const charKey = gameCharacter || 'ALL';
    const modeKey = runMode || 'ALL';
    const limit = Math.max(1, Math.min(8, options.limit ?? 5));
    const rows = this.db.prepare(`
      SELECT r.rule_id, r.scope_kind, r.scope_key, r.game_character, r.run_mode,
             r.rule_text, r.rationale, r.source_kind, r.source_issue_id, r.source_run_id,
             r.status, r.injected_count, r.applied_count, r.confirmed_count, r.challenged_count,
             r.last_challenge_reason, r.last_verified_run_id, r.last_applied_at, r.created_at, r.updated_at,
             i.context_json AS issue_context_json, i.question AS issue_question
      FROM sts2_playbook_rules r
      LEFT JOIN sts2_learning_issues i ON i.issue_id = r.source_issue_id
      WHERE r.character_id = ?
        AND r.status = 'active'
        AND r.scope_kind = 'entity'
        AND r.game_character IN ('ALL', ?)
        AND r.run_mode IN ('ALL', ?)
      ORDER BY CASE r.source_kind WHEN 'audience' THEN 0 WHEN 'operator' THEN 1 ELSE 2 END,
               r.applied_count DESC,
               r.updated_at DESC,
               r.rowid DESC
      LIMIT 120
    `).all(this.characterId, charKey, modeKey) as unknown as Array<
      Sts2PlaybookRule & { issue_context_json?: string | null; issue_question?: string | null }
    >;
    if (!rows.length) return [];

    const combinedCandidates = options.candidateTexts.join('\n');
    const entitySet = options.entityNames ?? new Set<string>();
    const deckSet = options.deckEntityNames ?? new Set<string>();
    const isDeckPersistentOperatorRule = (rule: Sts2PlaybookRule): boolean =>
      rule.source_kind === 'operator'
      && /(?:特解|走.{0,8}流|抓牌|停抓|路线|构筑|孵化|常驻|每回合|手牌)/u.test(String(rule.rule_text ?? ''));
    const matched: Sts2PlaybookRule[] = [];
    for (const { issue_context_json, issue_question, ...row } of rows) {
      const key = String(row.scope_key ?? '').trim();
      if (key.length < 2) continue;
      if (entitySet.has(key) || combinedCandidates.includes(key) || (deckSet.has(key) && isDeckPersistentOperatorRule(row))) {
        const speaker = row.source_kind === 'audience'
          ? extractSts2AudienceSpeaker({ contextJson: issue_context_json, question: issue_question, rationale: row.rationale })
          : undefined;
        matched.push(speaker ? { ...row, speaker } : row);
        if (matched.length >= limit) break;
      }
    }
    return matched;
  }

  /** 执行活手册与实体备忘的增删改事务，并维护单场景封顶（超出 8 条自动淘汰最旧最低采纳条）。 */
  applyPlaybookOps(
    ops: ReadonlyArray<Sts2PlaybookEditOp>,
    meta: { runId?: number; defaultCharacter?: string | null; defaultRunMode?: string | null } = {},
  ): { added: number; updated: number; dropped: number; ruleIds: string[] } {
    if (!ops.length) return { added: 0, updated: 0, dropped: 0, ruleIds: [] };
    let added = 0;
    let updated = 0;
    let dropped = 0;
    const ruleIds: string[] = [];

    const findDup = this.db.prepare(`
      SELECT rule_id FROM sts2_playbook_rules
      WHERE character_id = ? AND status = 'active'
        AND scope_kind = ? AND scope_key = ? AND game_character = ? AND rule_text = ?
      LIMIT 1
    `);
    const insertStmt = this.db.prepare(`
      INSERT INTO sts2_playbook_rules (
        rule_id, character_id, scope_kind, scope_key, game_character, run_mode,
        rule_text, rationale, source_kind, source_issue_id, source_run_id, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')
    `);
    const refreshDupStmt = this.db.prepare(`
      UPDATE sts2_playbook_rules
      SET rationale = CASE WHEN ? <> '' THEN ? ELSE rationale END,
          source_issue_id = COALESCE(?, source_issue_id),
          updated_at = CURRENT_TIMESTAMP
      WHERE rule_id = ? AND character_id = ?
    `);
    const listSceneActive = this.db.prepare(`
      SELECT rule_id FROM sts2_playbook_rules
      WHERE character_id = ? AND status = 'active'
        AND scope_kind = 'scene' AND scope_key = ? AND game_character = ?
      ORDER BY applied_count DESC, updated_at DESC, rowid DESC
    `);
    // 实体封顶只数非人工规则：主人自己交代的备忘不该被群友纠正挤掉。
    const listEntityActive = this.db.prepare(`
      SELECT rule_id FROM sts2_playbook_rules
      WHERE character_id = ? AND status = 'active'
        AND scope_kind = 'entity' AND scope_key = ? AND game_character = ?
        AND source_kind <> 'operator'
      ORDER BY applied_count DESC, updated_at DESC, rowid DESC
    `);
    const retireStmt = this.db.prepare(`
      UPDATE sts2_playbook_rules
      SET status = 'retired',
          last_challenge_reason = CASE WHEN ? <> '' THEN ? ELSE last_challenge_reason END,
          updated_at = CURRENT_TIMESTAMP
      WHERE rule_id = ? AND character_id = ? AND status = 'active'
    `);
    const updateStmt = this.db.prepare(`
      UPDATE sts2_playbook_rules
      SET rule_text = ?,
          rationale = CASE WHEN ? <> '' THEN ? ELSE rationale END,
          updated_at = CURRENT_TIMESTAMP
      WHERE rule_id = ? AND character_id = ?
    `);

    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const op of ops) {
        if (op.op === 'add') {
          const scopeKey = normalizePlaybookScopeKey(op.scopeKind, op.scopeKey);
          if (!scopeKey) continue;
          const gameCharacter = normalizeSts2GameCharacter(op.gameCharacter ?? meta.defaultCharacter) ?? 'ALL';
          const runMode = normalizeSts2RunMode(op.runMode ?? meta.defaultRunMode) ?? 'ALL';
          const rationale = String(op.rationale ?? '').trim();
          const dup = findDup.get(this.characterId, op.scopeKind, scopeKey, gameCharacter, op.ruleText) as { rule_id: string } | undefined;
          if (dup) {
            refreshDupStmt.run(rationale, rationale, op.sourceIssueId ?? null, dup.rule_id, this.characterId);
            ruleIds.push(dup.rule_id);
            continue;
          }
          const ruleId = `pb_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
          insertStmt.run(
            ruleId,
            this.characterId,
            op.scopeKind,
            scopeKey,
            gameCharacter,
            runMode,
            op.ruleText,
            rationale,
            op.sourceKind ?? 'self',
            op.sourceIssueId ?? null,
            meta.runId ?? null,
          );
          added += 1;
          ruleIds.push(ruleId);
          if (op.scopeKind === 'scene') {
            const activeRows = listSceneActive.all(this.characterId, scopeKey, gameCharacter) as Array<{ rule_id: string }>;
            for (const stale of activeRows.slice(STS2_PLAYBOOK_SCENE_CAP)) {
              const res = retireStmt.run('', '', stale.rule_id, this.characterId);
              if (res.changes > 0) dropped += 1;
            }
          } else {
            const activeRows = listEntityActive.all(this.characterId, scopeKey, gameCharacter) as Array<{ rule_id: string }>;
            for (const stale of activeRows.slice(STS2_PLAYBOOK_ENTITY_CAP)) {
              const res = retireStmt.run('', '', stale.rule_id, this.characterId);
              if (res.changes > 0) dropped += 1;
            }
          }
        } else if (op.op === 'update') {
          const rationale = String(op.rationale ?? '').trim();
          const res = updateStmt.run(op.ruleText, rationale, rationale, op.ruleId, this.characterId);
          if (res.changes > 0) {
            updated += 1;
            ruleIds.push(op.ruleId);
          }
        } else if (op.op === 'drop') {
          const dropReason = String(op.reason ?? '').trim();
          const res = retireStmt.run(dropReason, dropReason, op.ruleId, this.characterId);
          if (res.changes > 0) dropped += 1;
        }
      }
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* 忽略回滚失败 */ }
      throw error;
    }
    return { added, updated, dropped, ruleIds };
  }

  /** 记录活手册或实体备忘在决策中的注入次数；非人工规则累计注入达到阈值且零采纳零证实时自动退役。 */
  recordPlaybookInjected(ruleIds: ReadonlyArray<string>): void {
    const clean = [...new Set(ruleIds.filter(Boolean))];
    if (!clean.length) return;
    const incStmt = this.db.prepare(
      'UPDATE sts2_playbook_rules SET injected_count = injected_count + 1 WHERE rule_id = ? AND character_id = ?',
    );
    const readStmt = this.db.prepare(
      'SELECT injected_count, applied_count, confirmed_count, source_kind, scope_kind FROM sts2_playbook_rules WHERE rule_id = ? AND character_id = ? AND status = \'active\'',
    );
    const retireStmt = this.db.prepare(
      'UPDATE sts2_playbook_rules SET status = \'retired\', last_challenge_reason = ?, updated_at = CURRENT_TIMESTAMP WHERE rule_id = ? AND character_id = ? AND status = \'active\'',
    );
    for (const id of clean) {
      incStmt.run(id, this.characterId);
      const row = readStmt.get(id, this.characterId) as {
        injected_count: number;
        applied_count: number;
        confirmed_count: number;
        source_kind: Sts2PlaybookSourceKind;
        scope_kind: 'scene' | 'entity';
      } | undefined;
      if (row && shouldRetireZombiePlaybookRule(row)) {
        retireStmt.run('累计注入≥50次且零采纳，自动退役', id, this.characterId);
      }
    }
  }

  /** 记录活手册或实体备忘实际影响了本次决策的采纳次数，并在提供对局上下文时落盘单局采纳足迹。 */
  recordPlaybookApplied(
    ruleId: string,
    application?: {
      runId?: number;
      decisionId?: string;
      decisionType?: string;
      floor?: number;
      chosenLabel?: string;
    },
  ): void {
    const id = String(ruleId ?? '').trim();
    if (!id) return;
    this.db.prepare(
      'UPDATE sts2_playbook_rules SET applied_count = applied_count + 1, last_applied_at = CURRENT_TIMESTAMP WHERE rule_id = ? AND character_id = ?',
    ).run(id, this.characterId);
    const runId = application?.runId;
    const decisionId = String(application?.decisionId ?? '').trim();
    if (Number.isSafeInteger(runId) && (runId ?? 0) > 0 && decisionId) {
      const chosenLabel = Array.from(String(application?.chosenLabel ?? '').replace(/\s+/gu, ' ').trim()).slice(0, 120).join('');
      const decisionType = String(application?.decisionType ?? '').trim().slice(0, 64);
      const floor = Number.isFinite(application?.floor) ? Math.max(0, Math.floor(Number(application?.floor))) : 0;
      this.db.prepare(`
        INSERT OR REPLACE INTO sts2_playbook_applications (
          run_id, decision_id, character_id, rule_id, decision_type, floor, chosen_label, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
      `).run(runId!, decisionId, this.characterId, id, decisionType, floor, chosenLabel);
    }
  }

  /** 读取指定对局中所有实际采纳过的活手册/实体备忘足迹，供局后硬证据核验。 */
  listRunPlaybookApplications(runId: number): Sts2PlaybookApplicationRecord[] {
    if (!Number.isSafeInteger(runId) || runId <= 0) return [];
    return this.db.prepare(`
      SELECT a.run_id, a.decision_id, a.rule_id, a.decision_type, a.floor, a.chosen_label,
             a.verdict, a.verdict_reason,
             r.scope_kind, r.scope_key, r.source_kind, r.rule_text, r.status,
             r.confirmed_count, r.challenged_count
      FROM sts2_playbook_applications a
      JOIN sts2_playbook_rules r ON r.rule_id = a.rule_id AND r.character_id = a.character_id
      WHERE a.character_id = ? AND a.run_id = ?
      ORDER BY a.floor ASC, a.rowid ASC
    `).all(this.characterId, runId) as unknown as Sts2PlaybookApplicationRecord[];
  }

  /** 局后按硬证据核验本局采纳过的活手册守则，并执行证实、收窄或自动熔断推倒。 */
  applyPlaybookVerdicts(
    runId: number,
    verdicts: ReadonlyArray<Sts2PlaybookVerdict>,
  ): { confirmed: number; narrowed: number; overturned: number; retiredRuleIds: string[] } {
    const summary = { confirmed: 0, narrowed: 0, overturned: 0, retiredRuleIds: [] as string[] };
    if (!Number.isSafeInteger(runId) || runId <= 0 || !verdicts.length) return summary;

    const selectRuleStmt = this.db.prepare(`
      SELECT confirmed_count, challenged_count, status, last_verified_run_id, source_kind
      FROM sts2_playbook_rules
      WHERE rule_id = ? AND character_id = ?
    `);
    const updateAppVerdictStmt = this.db.prepare(`
      UPDATE sts2_playbook_applications
      SET verdict = ?, verdict_reason = ?, updated_at = CURRENT_TIMESTAMP
      WHERE character_id = ? AND run_id = ? AND rule_id = ?
    `);
    const confirmStmt = this.db.prepare(`
      UPDATE sts2_playbook_rules
      SET confirmed_count = confirmed_count + 1,
          last_verified_run_id = ?,
          updated_at = CURRENT_TIMESTAMP
      WHERE rule_id = ? AND character_id = ?
    `);
    const narrowStmt = this.db.prepare(`
      UPDATE sts2_playbook_rules
      SET challenged_count = challenged_count + 1,
          last_challenge_reason = ?,
          last_verified_run_id = ?,
          rule_text = CASE WHEN ? <> '' THEN ? ELSE rule_text END,
          status = CASE WHEN ? = 1 THEN 'retired' ELSE status END,
          updated_at = CURRENT_TIMESTAMP
      WHERE rule_id = ? AND character_id = ?
    `);
    const overturnStmt = this.db.prepare(`
      UPDATE sts2_playbook_rules
      SET challenged_count = challenged_count + 1,
          last_challenge_reason = ?,
          last_verified_run_id = ?,
          status = CASE WHEN ? = 1 THEN 'retired' ELSE status END,
          updated_at = CURRENT_TIMESTAMP
      WHERE rule_id = ? AND character_id = ?
    `);

    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const item of verdicts) {
        const rule = selectRuleStmt.get(item.ruleId, this.characterId) as {
          confirmed_count: number;
          challenged_count: number;
          status: string;
          last_verified_run_id: number | null;
          source_kind: string;
        } | undefined;
        if (!rule) continue;
        const isOperatorRule = rule.source_kind === 'operator';
        // 同一局重入核验时不重复累加规则计数，防止双倍计数。
        const alreadyVerifiedRun = Number(rule.last_verified_run_id) === runId;

        if (item.verdict === 'confirmed') {
          if (!alreadyVerifiedRun) {
            confirmStmt.run(runId, item.ruleId, this.characterId);
          }
          updateAppVerdictStmt.run('confirmed', item.reason, this.characterId, runId, item.ruleId);
          summary.confirmed += 1;
        } else if (item.verdict === 'narrow') {
          // 人工规则不允许自动复盘截断改写或自动停用，仅记录挑战原因供人工复核。
          const nextText = isOperatorRule ? '' : (item.updatedRuleText ?? '');
          const nextChallenged = alreadyVerifiedRun
            ? Number(rule.challenged_count)
            : Number(rule.challenged_count) + 1;
          const shouldRetire = !isOperatorRule
            && shouldAutoRetirePlaybookRule(Number(rule.confirmed_count), nextChallenged);
          if (!alreadyVerifiedRun) {
            narrowStmt.run(item.reason, runId, nextText, nextText, shouldRetire ? 1 : 0, item.ruleId, this.characterId);
          }
          updateAppVerdictStmt.run(shouldRetire ? 'overturned' : 'narrowed', item.reason, this.characterId, runId, item.ruleId);
          summary.narrowed += 1;
          if (shouldRetire && rule.status === 'active') {
            summary.retiredRuleIds.push(item.ruleId);
          }
        } else if (item.verdict === 'overturn') {
          const nextChallenged = alreadyVerifiedRun
            ? Number(rule.challenged_count)
            : Number(rule.challenged_count) + 1;
          const shouldRetire = !isOperatorRule && (item.dropNow === true
            || shouldAutoRetirePlaybookRule(Number(rule.confirmed_count), nextChallenged));
          if (!alreadyVerifiedRun) {
            overturnStmt.run(item.reason, runId, shouldRetire ? 1 : 0, item.ruleId, this.characterId);
          }
          updateAppVerdictStmt.run(shouldRetire ? 'overturned' : 'challenged', item.reason, this.characterId, runId, item.ruleId);
          summary.overturned += 1;
          if (shouldRetire && rule.status === 'active') {
            summary.retiredRuleIds.push(item.ruleId);
          }
        }
      }
      this.db.exec('COMMIT');
      return summary;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* 忽略回滚失败 */ }
      throw error;
    }
  }

  /** 查找最近已完结复盘但仍有未关闭群友纠正的对局号（供启动时自动补审）。 */
  listCompletedRunsWithOpenAudienceIssues(limit = 5): number[] {
    const cap = Math.max(1, Math.min(20, limit));
    const rows = this.db.prepare(`
      SELECT DISTINCT i.run_id
      FROM sts2_learning_issues i
      JOIN sts2_run_learning r ON r.run_id = i.run_id AND r.character_id = i.character_id
      WHERE i.character_id = ?
        AND i.source_kind = 'audience'
        AND i.status = 'open'
        AND i.run_id > 0
        AND r.review_status = 'complete'
      ORDER BY i.run_id DESC
      LIMIT ?
    `).all(this.characterId, cap) as Array<{ run_id: number }>;
    return rows.map(r => Number(r.run_id)).filter(id => Number.isSafeInteger(id) && id > 0);
  }

  /**
   * 牌风构筑列表裁剪：验证池与观察池分开计量，同池内先比「场次 × 近期活跃度衰减」、再比 `last_run_id`。
   * 返回顺序为「验证池在前、观察池在后」，读取与展示都按这个顺序取前 N 条。
   * 传入 axisOf 时先按组合轴去重选取（保证不同 terminal / 核心轴各有槽位），槽位未满再用同轴变体补齐。
   */
  private trimPlaystyleBuilds<T extends { last_run_id?: number }>(
    items: T[],
    scoreOf: (item: T) => number,
    pool: { establishedMin: number; maxEstablished: number; maxObservation: number },
    recentRunIds: readonly number[] = [],
    axisOf?: (item: T) => string,
  ): T[] {
    const recency = (a: T, b: T) => (b.last_run_id ?? 0) - (a.last_run_id ?? 0);
    const effective = (item: T) => scoreOf(item) * sts2PlaystyleActivityWeight(item.last_run_id, recentRunIds);
    const cmp = (a: T, b: T) => effective(b) - effective(a) || recency(a, b);
    const pickPool = (candidates: T[], max: number): T[] => {
      const sorted = [...candidates].sort(cmp);
      if (!axisOf || sorted.length <= max) return sorted.slice(0, max);
      const picked: T[] = [];
      const seenAxes = new Set<string>();
      const deferred: T[] = [];
      for (const item of sorted) {
        if (picked.length >= max) break;
        const axis = axisOf(item);
        if (!axis || !seenAxes.has(axis)) {
          if (axis) seenAxes.add(axis);
          picked.push(item);
        } else {
          deferred.push(item);
        }
      }
      for (const item of deferred) {
        if (picked.length >= max) break;
        picked.push(item);
      }
      return picked.sort(cmp);
    };
    const established = pickPool(
      items.filter(item => scoreOf(item) >= pool.establishedMin),
      pool.maxEstablished,
    );
    const observation = pickPool(
      items.filter(item => scoreOf(item) < pool.establishedMin),
      pool.maxObservation,
    );
    return [...established, ...observation];
  }

  private normalizeStapleCards(items: unknown): Sts2StapleCard[] {
    if (!Array.isArray(items)) return [];
    const out: Sts2StapleCard[] = [];
    const seen = new Set<string>();
    const round1 = (v: number) => Math.round(v * 10) / 10;
    const round2 = (v: number) => Math.round(v * 100) / 100;
    for (const raw of items) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const obj = raw as Record<string, unknown>;
      const name = clipPlaystyleText(obj.name ?? obj.card, 24);
      if (!name || isStarterOrJunkCardForPlaystyle(name) || seen.has(name)) continue;
      seen.add(name);
      const num = (v: unknown, fallback = 0) => {
        const n = Number(v);
        return Number.isFinite(n) ? n : fallback;
      };
      out.push({
        name,
        win_appearance_rate: round1(Math.max(0, Math.min(100, num(obj.win_appearance_rate)))),
        win_appearances: Math.max(0, Math.floor(num(obj.win_appearances))),
        win_runs: Math.max(0, Math.floor(num(obj.win_runs))),
        runs: Math.max(0, Math.floor(num(obj.runs))),
        wins: Math.max(0, Math.floor(num(obj.wins))),
        win_rate: round2(num(obj.win_rate)),
        wr_delta: round2(num(obj.wr_delta)),
      });
      if (out.length >= STAPLE_MAX_CARDS) break;
    }
    return out;
  }

  private normalizeWinningBuilds(items: unknown): Sts2WinningBuild[] {
    if (!Array.isArray(items)) return [];
    const out: Sts2WinningBuild[] = [];
    const seen = new Set<string>();
    for (const raw of items) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const obj = raw as Record<string, unknown>;
      const name = clipPlaystyleText(obj.name, 40);
      if (!name) continue;
      const key = name.replace(/\s+/gu, '').toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const coreRaw = Array.isArray(obj.core_cards) ? obj.core_cards : Array.isArray(obj.coreCards) ? obj.coreCards : [];
      const coreCards: string[] = [];
      for (const c of coreRaw) {
        const t = clipPlaystyleText(c, 24);
        if (t && !coreCards.includes(t)) coreCards.push(t);
        if (coreCards.length >= STS2_WINNING_BUILD_MAX_CORE) break;
      }
      // 旧数据兼容：terminal_cards 概念已移除，把尚未在 core_cards 里的旧终端置顶并入 core_cards（不超过上限）后丢弃。
      const legacyTerminalRaw = Array.isArray(obj.terminal_cards)
        ? obj.terminal_cards
        : Array.isArray(obj.terminalCards)
          ? obj.terminalCards
          : [];
      const legacyTerminals: string[] = [];
      for (const c of legacyTerminalRaw) {
        const t = clipPlaystyleText(c, 24);
        if (t && !isStarterOrJunkCardForPlaystyle(t) && !legacyTerminals.includes(t)) legacyTerminals.push(t);
      }
      const finalCoreCards: string[] = [];
      for (const c of [...legacyTerminals, ...coreCards]) {
        if (!finalCoreCards.includes(c)) finalCoreCards.push(c);
        if (finalCoreCards.length >= STS2_WINNING_BUILD_MAX_CORE) break;
      }
      // 润滑件仅作展示参考：剔除基础/垃圾牌，最多 3 张。
      const glueRaw = Array.isArray(obj.glue_cards)
        ? obj.glue_cards
        : Array.isArray(obj.glueCards)
          ? obj.glueCards
          : [];
      const glueCards: string[] = [];
      for (const c of glueRaw) {
        const t = clipPlaystyleText(c, 24);
        if (t && !isStarterOrJunkCardForPlaystyle(t) && !glueCards.includes(t)) glueCards.push(t);
        if (glueCards.length >= STS2_WINNING_BUILD_MAX_GLUE) break;
      }
      const winsNum = Math.max(1, Math.floor(Number(obj.wins) || 1));
      const rawCounts = obj.card_counts && typeof obj.card_counts === 'object' && !Array.isArray(obj.card_counts)
        ? (obj.card_counts as Record<string, unknown>)
        : undefined;
      let cardCounts: Record<string, number> | undefined;
      if (rawCounts) {
        const cleanCounts: Record<string, number> = {};
        for (const [k, v] of Object.entries(rawCounts)) {
          const clean = clipPlaystyleText(k, 24);
          const num = Number(v);
          if (clean && Number.isFinite(num) && num > 0) cleanCounts[clean] = Math.round(num * 100) / 100;
        }
        if (Object.keys(cleanCounts).length > 0) cardCounts = cleanCounts;
      }
      const engine = clipPlaystyleText(obj.engine, 120);
      const storedSignal = clipPlaystyleText(obj.entry_signal ?? obj.entrySignal, 100);
      const entrySignal = storedSignal || composeWinningBuildEntrySignal(finalCoreCards);
      const lossesRaw = Number(obj.losses);
      const lossesNum = Number.isFinite(lossesRaw) && lossesRaw > 0 ? Math.floor(lossesRaw) : 0;
      const lastFailure = clipPlaystyleText(
        obj.last_failure ?? obj.lastFailure,
        STS2_WINNING_BUILD_MAX_FAILURE_TEXT,
      );
      const lastFailureActRaw = Number(obj.last_failure_act ?? obj.lastFailureAct);
      const lastFailureAct = Number.isSafeInteger(lastFailureActRaw) && lastFailureActRaw > 0 ? lastFailureActRaw : undefined;
      const lastFailureBoss = clipPlaystyleText(obj.last_failure_boss ?? obj.lastFailureBoss, 40);
      const lastRunIdRaw = Number(obj.last_run_id ?? obj.lastRunId);
      const lastRunId = Number.isSafeInteger(lastRunIdRaw) && lastRunIdRaw > 0 ? lastRunIdRaw : undefined;
      const lastLossRunIdRaw = Number(obj.last_loss_run_id ?? obj.lastLossRunId);
      const lastLossRunId = Number.isSafeInteger(lastLossRunIdRaw) && lastLossRunIdRaw > 0 ? lastLossRunIdRaw : undefined;
      out.push({
        name,
        wins: winsNum,
        core_cards: finalCoreCards,
        ...(glueCards.length > 0 ? { glue_cards: glueCards } : {}),
        ...(lossesNum > 0 ? { losses: lossesNum } : {}),
        ...(lastFailure ? { last_failure: lastFailure } : {}),
        ...(lastFailureAct !== undefined ? { last_failure_act: lastFailureAct } : {}),
        ...(lastFailureBoss ? { last_failure_boss: lastFailureBoss } : {}),
        ...(lastLossRunId !== undefined ? { last_loss_run_id: lastLossRunId } : {}),
        ...(cardCounts ? { card_counts: cardCounts } : {}),
        engine,
        entry_signal: entrySignal,
        ...(lastRunId !== undefined ? { last_run_id: lastRunId } : {}),
      });
    }
    return out
      .sort((a, b) => b.wins - a.wins || (b.last_run_id ?? 0) - (a.last_run_id ?? 0))
      .slice(0, PLAYSTYLE_BUILD_POOLS.winning.maxEstablished + PLAYSTYLE_BUILD_POOLS.winning.maxObservation);
  }

  private normalizeBossFailureBuilds(items: unknown): Sts2BossFailureBuild[] {
    if (!Array.isArray(items)) return [];
    const out: Sts2BossFailureBuild[] = [];
    const seen = new Set<string>();
    for (const raw of items) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const obj = raw as Record<string, unknown>;
      const name = clipPlaystyleText(obj.name, 40);
      if (!name) continue;
      const key = name.replace(/\s+/gu, '').toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const coreRaw = Array.isArray(obj.core_cards) ? obj.core_cards : Array.isArray(obj.coreCards) ? obj.coreCards : [];
      const coreCards: string[] = [];
      for (const c of coreRaw) {
        const t = clipPlaystyleText(c, 24);
        if (t && !coreCards.includes(t)) coreCards.push(t);
        if (coreCards.length >= 6) break;
      }
      const fatalGap = clipPlaystyleText(obj.fatal_gap ?? obj.fatalGap, 120);
      const mitigation = clipPlaystyleText(obj.mitigation, 100);
      const lossesNum = Math.max(1, Math.floor(Number(obj.losses) || 1));
      const lastRunIdRaw = Number(obj.last_run_id ?? obj.lastRunId);
      const lastRunId = Number.isSafeInteger(lastRunIdRaw) && lastRunIdRaw > 0 ? lastRunIdRaw : undefined;
      out.push({
        name,
        losses: lossesNum,
        core_cards: coreCards,
        fatal_gap: fatalGap,
        mitigation,
        ...(lastRunId !== undefined ? { last_run_id: lastRunId } : {}),
      });
    }
    return out.sort((a, b) => b.losses - a.losses || (b.last_run_id ?? 0) - (a.last_run_id ?? 0)).slice(0, 4);
  }

  private mapPlaystyleRow(row: {
    game_character: string;
    style_summary: string;
    favorites_json: string;
    aversions_json: string;
    preferred_archetypes_json: string;
    draft_style: string;
    route_risk_style: string;
    recent_win_archetypes_json: string;
    winning_builds_json: string;
    boss_failure_builds_json?: string;
    staple_cards_json?: string;
    win_runs: number;
    loss_runs: number;
    source_run_ids: string;
    revision: number;
    locked_by_operator: number;
    updated_at: string;
  }): Sts2CharacterPlaystyle {
    const parseStrArr = (raw: string): string[] => {
      const parsed = safeJsonParse<unknown[]>(raw, []);
      return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0) : [];
    };
    const parseNumArr = (raw: string): number[] => {
      const parsed = safeJsonParse<unknown[]>(raw, []);
      return Array.isArray(parsed) ? parsed.filter((x): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x > 0) : [];
    };
    return {
      game_character: row.game_character,
      style_summary: row.style_summary,
      favorites: parseStrArr(row.favorites_json),
      aversions: parseStrArr(row.aversions_json),
      preferred_archetypes: parseStrArr(row.preferred_archetypes_json),
      draft_style: row.draft_style ?? '',
      route_risk_style: row.route_risk_style ?? '',
      recent_win_archetypes: parseStrArr(row.recent_win_archetypes_json),
      winning_builds: this.normalizeWinningBuilds(safeJsonParse<unknown[]>(row.winning_builds_json, [])),
      boss_failure_builds: this.normalizeBossFailureBuilds(safeJsonParse<unknown[]>(row.boss_failure_builds_json ?? '[]', [])),
      staple_cards: this.normalizeStapleCards(safeJsonParse<unknown[]>(row.staple_cards_json ?? '[]', [])),
      win_runs: Math.max(0, Number(row.win_runs) || 0),
      loss_runs: Math.max(0, Number(row.loss_runs) || 0),
      source_run_ids: parseNumArr(row.source_run_ids),
      revision: Number(row.revision) || 1,
      locked_by_operator: Boolean(row.locked_by_operator),
      updated_at: row.updated_at,
    };
  }

  /** 读取单个职业的个人牌风；`ALL` 或未识别职业返回 null。 */
  readCharacterPlaystyle(gameCharacter: string | null | undefined): Sts2CharacterPlaystyle | null {
    const charKey = normalizeSts2GameCharacter(gameCharacter);
    if (!charKey || charKey === 'ALL') return null;
    const row = this.db.prepare(`
      SELECT game_character, style_summary, favorites_json, aversions_json,
             preferred_archetypes_json, draft_style, route_risk_style,
             recent_win_archetypes_json, winning_builds_json, boss_failure_builds_json, staple_cards_json,
             win_runs, loss_runs, source_run_ids, revision, locked_by_operator, updated_at
      FROM sts2_character_playstyles
      WHERE character_id = ? AND game_character = ?
      LIMIT 1
    `).get(this.characterId, charKey) as {
      game_character: string; style_summary: string; favorites_json: string; aversions_json: string;
      preferred_archetypes_json: string; draft_style: string; route_risk_style: string;
      recent_win_archetypes_json: string; winning_builds_json: string; boss_failure_builds_json: string;
      staple_cards_json: string;
      win_runs: number; loss_runs: number;
      source_run_ids: string; revision: number; locked_by_operator: number; updated_at: string;
    } | undefined;
    return row ? this.mapPlaystyleRow(row) : null;
  }

  /** 列出当前角色下全部职业的个人牌风。 */
  listCharacterPlaystyles(): Sts2CharacterPlaystyle[] {
    const rows = this.db.prepare(`
      SELECT game_character, style_summary, favorites_json, aversions_json,
             preferred_archetypes_json, draft_style, route_risk_style,
             recent_win_archetypes_json, winning_builds_json, boss_failure_builds_json, staple_cards_json,
             win_runs, loss_runs, source_run_ids, revision, locked_by_operator, updated_at
      FROM sts2_character_playstyles
      WHERE character_id = ?
      ORDER BY game_character ASC
    `).all(this.characterId) as Array<{
      game_character: string; style_summary: string; favorites_json: string; aversions_json: string;
      preferred_archetypes_json: string; draft_style: string; route_risk_style: string;
      recent_win_archetypes_json: string; winning_builds_json: string; boss_failure_builds_json: string;
      staple_cards_json: string;
      win_runs: number; loss_runs: number;
      source_run_ids: string; revision: number; locked_by_operator: number; updated_at: string;
    }>;
    return rows.map(r => this.mapPlaystyleRow(r));
  }

  /** 生成供聊天环境提示词使用的紧凑分职业牌风摘要；存在当前职业时优先排在首位。 */
  readPlaystylePromptSummary(activeCharacter?: string | null): string {
    const list = this.listCharacterPlaystyles();
    if (!list.length) return '暂无已沉淀的职业牌风记录。';
    const charLabels: Record<string, string> = {
      IRONCLAD: '铁甲战士',
      SILENT: '静默猎手',
      DEFECT: '故障机器人',
      NECROBINDER: '亡灵契约师',
      REGENT: '储君',
      FOOL: '愚者',
    };
    const activeKey = normalizeSts2GameCharacter(activeCharacter);
    const ordered = activeKey && activeKey !== 'ALL'
      ? [
          ...list.filter(item => item.game_character === activeKey),
          ...list.filter(item => item.game_character !== activeKey),
        ]
      : list;

    const parts: string[] = [];
    for (const ps of ordered) {
      const label = charLabels[ps.game_character] ?? ps.game_character;
      const isActive = activeKey && ps.game_character === activeKey;
      const segments: string[] = [];
      const establishedWins = ps.winning_builds.filter(b => b.wins >= PLAYSTYLE_BUILD_POOLS.winning.establishedMin);
      const establishedFailures = ps.boss_failure_builds.filter(b => b.losses >= PLAYSTYLE_BUILD_POOLS.bossFailure.establishedMin);
      if (establishedWins.length) {
        segments.push(`拿手 ${establishedWins.slice(0, 2).map(b => `${b.name}(${b.wins}胜)`).join('、')}`);
      } else if (ps.favorites.length) {
        segments.push(`偏爱 ${ps.favorites.slice(0, 2).join('、')}`);
      }
      if (establishedFailures.length) {
        segments.push(`关底阴影 ${establishedFailures.slice(0, isActive ? 2 : 1).map(b => `${b.name}(${b.losses}败)`).join('、')}`);
      }
      if (!segments.length && ps.style_summary) {
        segments.push(clipPlaystyleText(ps.style_summary, 36));
      }
      const totalRuns = ps.win_runs + ps.loss_runs;
      if (totalRuns > 0) {
        const winRatePct = Math.round((ps.win_runs / totalRuns) * 100);
        segments.push(`战绩 ${ps.win_runs}胜${ps.loss_runs}负(胜率${winRatePct}%)`);
      }
      if (segments.length) parts.push(`${label}：${segments.join('；')}`);
    }
    return parts.length ? parts.join('｜') : '暂无已沉淀的职业牌风记录。';
  }

  /**
   * 按规则把「偏好流派里已有真实胜局支撑、但未被现有 winning_builds 覆盖」的独立轴回算迁入 winning_builds：
   * - preferred_archetypes 只作流派命名/描述来源，真实证据来自 `sts2_run_learning` 胜局牌库；决策期仍不注入 preferred_archetypes；
   * - 已覆盖判定：同名/包含名、描述命中同一现有条目的 ≥2 张核心成员牌、或胜局牌库已持现有条目 ≥2 张不同核心牌；
   * - 独立轴判定：描述点名的锚点牌在 ≥2 局独占胜局牌库出现且未被现有条目覆盖；锚点统一进 core_cards（排除 staple 与 Ancient 独立锚点）；
   * - 生成条目后走统一槽位裁剪（验证池 + 观察池，按组合轴去重）。
   */
  backfillWinningBuildsFromArchetypes(opts?: { dryRun?: boolean }): Array<{
    character: string;
    added: Array<{ name: string; wins: number; core_cards: string[] }>;
    total: number;
  }> {
    const norm = (s: string) => String(s ?? '').replace(/\++$/u, '').replace(/\s+/gu, '').toLowerCase();
    const round2 = (v: number) => Math.round(v * 100) / 100;
    const rows = this.db.prepare(`
      SELECT run_id, report_json FROM sts2_run_learning
      WHERE outcome = 'victory' AND report_json IS NOT NULL
      ORDER BY run_id ASC
    `).all() as Array<{ run_id: number; report_json: string }>;
    type VictoryDeck = {
      runId: number;
      names: Set<string>;
      meta: Map<string, { rarity: string; type: string }>;
      display: Map<string, string>;
    };
    const decksByChar = new Map<string, VictoryDeck[]>();
    for (const row of rows) {
      let report: Record<string, any>;
      try {
        report = JSON.parse(row.report_json) as Record<string, any>;
      } catch {
        continue;
      }
      const ch = normalizeSts2GameCharacter(report.character);
      if (!ch || ch === 'ALL') continue;
      const deckCards = Array.isArray(report.deckCards) ? report.deckCards as Array<Record<string, unknown>> : [];
      const deckNames = Array.isArray(report.deckSummary) ? report.deckSummary as unknown[] : [];
      const names = new Set<string>();
      const meta = new Map<string, { rarity: string; type: string }>();
      const display = new Map<string, string>();
      const addName = (rawName: unknown, info?: { rarity?: unknown; type?: unknown }) => {
        const clean = String(rawName ?? '').replace(/\++$/u, '').trim();
        if (!clean || isStarterOrJunkCardForPlaystyle(clean)) return;
        const token = norm(clean);
        if (!token) return;
        names.add(token);
        if (!display.has(token)) display.set(token, clean);
        if (info) {
          const rarity = String(info.rarity ?? '').trim();
          const type = String(info.type ?? '').trim();
          const prev = meta.get(token);
          meta.set(token, { rarity: rarity || prev?.rarity || '', type: type || prev?.type || '' });
        }
      };
      if (deckCards.length > 0) {
        for (const card of deckCards) addName(card?.name ?? card?.id, { rarity: card?.rarity, type: card?.type });
      } else {
        for (const name of deckNames) addName(name);
      }
      if (names.size === 0) continue;
      const list = decksByChar.get(ch) ?? [];
      list.push({ runId: Number(row.run_id), names, meta, display });
      decksByChar.set(ch, list);
    }

    const charRows = this.db.prepare('SELECT DISTINCT game_character FROM sts2_character_playstyles').all() as Array<{ game_character: string }>;
    const summary: Array<{
      character: string;
      added: Array<{ name: string; wins: number; core_cards: string[] }>;
      total: number;
    }> = [];
    for (const { game_character: rawChar } of charRows) {
      const charKey = normalizeSts2GameCharacter(rawChar);
      if (!charKey) continue;
      const ps = this.readCharacterPlaystyle(charKey);
      if (!ps || ps.locked_by_operator) continue;
      const decks = decksByChar.get(charKey) ?? [];
      const existing = ps.winning_builds ?? [];
      const existingNameKeys = new Set(existing.map(b => norm(b.name)).filter(Boolean));
      const existingMemberSets: string[][] = [];
      const coveredTokens = new Set<string>();
      for (const build of existing) {
        const members = [...(build.core_cards ?? []), ...(build.glue_cards ?? [])]
          .map(norm)
          .filter(Boolean);
        existingMemberSets.push([...new Set(members)]);
        // glue 仅作展示参考、不触发唤醒：覆盖判定只认 core，避免其它流派的润滑件把新轴锚点牌误判为已覆盖。
        for (const card of build.core_cards ?? []) {
          const token = norm(card);
          if (token) coveredTokens.add(token);
        }
      }
      // 泛用高频 staple（近 40 局胜局骨架）不作为独立轴锚点或 core，避免「叽 跳跃」这类通用牌让新轴到处误唤醒。
      const stapleTokens = new Set((ps.staple_cards ?? []).map(card => norm(card.name)).filter(Boolean));
      // 已被现有流派覆盖的胜局：牌库已持该条目 ≥2 张不同核心牌。
      const coveredByExisting = (deck: VictoryDeck): boolean => existing.some(build => {
        const cores = (build.core_cards ?? []).map(norm).filter(Boolean);
        return cores.filter(token => deck.names.has(token)).length >= 2;
      });
      const added: Sts2WinningBuild[] = [];
      for (const rawArchetype of ps.preferred_archetypes ?? []) {
        const text = clipPlaystyleText(rawArchetype, 200);
        if (!text) continue;
        const parsed = text.match(/^([^（(：:]+)[（(：:](.+?)[）)]?$/u);
        const name = clipPlaystyleText((parsed ? parsed[1] : text).trim(), 40);
        const desc = clipPlaystyleText((parsed ? parsed[2] : '').trim(), 120);
        if (!name) continue;
        const nameKey = norm(name);
        if (!nameKey || existingNameKeys.has(nameKey) || added.some(b => norm(b.name) === nameKey)) continue;
        if ([...existingNameKeys].some(k => k.includes(nameKey) || nameKey.includes(k))) continue;
        const descNorm = norm(desc);
        if (!descNorm) continue;
        if (existingMemberSets.some(members => members.filter(token => descNorm.includes(token)).length >= 2)) continue;
        const anchorStats = new Map<string, { runs: number; display: string }>();
        for (const deck of decks) {
          for (const token of deck.names) {
            if (coveredTokens.has(token) || stapleTokens.has(token) || !descNorm.includes(token)) continue;
            const info = deck.meta.get(token);
            const rarity = (info?.rarity ?? '').toLowerCase();
            // Ancient 牌（超越牌）是即插即用的通用强卡，不依赖组合联动，不作为回填锚点。
            if (rarity === 'ancient') continue;
            const prev = anchorStats.get(token);
            anchorStats.set(token, {
              runs: (prev?.runs ?? 0) + 1,
              display: prev?.display ?? deck.display.get(token) ?? token,
            });
          }
        }
        if (anchorStats.size === 0) continue;
        const anchors = [...anchorStats.entries()]
          .map(([token, stat]) => ({ token, ...stat }))
          .sort((a, b) => b.runs - a.runs || a.display.localeCompare(b.display));
        const evidenceTokens = anchors.map(a => a.token);
        const evidence = decks.filter(deck => evidenceTokens.some(token => deck.names.has(token)));
        if (evidence.length < 2) continue;
        // 已被现有流派覆盖的胜局不重复计入新条目 wins；独占胜场需 >= 2，避免单局偶发牌单独成条
        const exclusiveEvidence = evidence.filter(deck => !coveredByExisting(deck));
        if (exclusiveEvidence.length < 2) continue;
        // 锚点统一进 core_cards（描述点名、未被现有条目覆盖、非 staple/Ancient）
        const coreCards = anchors.slice(0, STS2_WINNING_BUILD_MAX_CORE).map(a => a.display);
        if (coreCards.length === 0) continue;
        const cardCounts: Record<string, number> = {};
        for (const card of coreCards) {
          const token = norm(card);
          const count = exclusiveEvidence.filter(d => d.names.has(token)).length;
          if (count > 0) cardCounts[card] = round2(count);
        }
        added.push({
          name,
          wins: exclusiveEvidence.length,
          core_cards: coreCards,
          ...(Object.keys(cardCounts).length > 0 ? { card_counts: cardCounts } : {}),
          engine: desc || `围绕${coreCards.slice(0, 2).join('、')}运转的胜局构筑`,
          entry_signal: '',
          last_run_id: Math.max(...exclusiveEvidence.map(d => d.runId)),
        });
      }
      if (added.length === 0) {
        summary.push({ character: charKey, added: [], total: existing.length });
        continue;
      }
      const merged = this.trimPlaystyleBuilds<Sts2WinningBuild>(
        this.normalizeWinningBuilds([...existing, ...added]),
        sts2WinningBuildRankScore,
        PLAYSTYLE_BUILD_POOLS.winning,
        this.getRecentPlaystyleRunIds(charKey, PLAYSTYLE_WINDOW_RUNS),
        winningBuildAxisKey,
      );
      if (!opts?.dryRun) {
        this.upsertCharacterPlaystyle({
          gameCharacter: charKey,
          styleSummary: ps.style_summary,
          winningBuilds: merged,
          recentWinArchetypes: ps.recent_win_archetypes,
        });
      }
      summary.push({
        character: charKey,
        added: added.map(b => ({ name: b.name, wins: b.wins, core_cards: b.core_cards })),
        total: merged.length,
      });
    }
    return summary;
  }

  /** 写入或更新单职业个人牌风；若已被人工锁定且未传 force 则保留原样。 */
  upsertCharacterPlaystyle(input: {
    gameCharacter: string;
    styleSummary: string;
    favorites?: string[];
    aversions?: string[];
    preferredArchetypes?: string[];
    draftStyle?: string;
    routeRiskStyle?: string;
    recentWinArchetypes?: string[];
    winArchetype?: string;
    winningBuilds?: Sts2WinningBuild[];
    stapleCards?: Sts2StapleCard[];
    winningBuildUpdate?: {
      action: 'merge' | 'add';
      matchName?: string;
      name: string;
      coreCards: string[];
      glueCards?: string[];
      engine: string;
      /** 兼容旧调用方保留；写回时忽略，entry_signal 一律由代码按 core_cards 生成。 */
      entrySignal?: string;
    };
    /** 已成型却输在 Boss 的败局累计：只对已有 winning_builds 条目生效，未命中则忽略。 */
    winningBuildLossUpdate?: {
      name: string;
      matchName?: string;
      lastFailure?: string;
      lastFailureAct?: number;
      lastFailureBoss?: string;
    };
    bossFailureBuilds?: Sts2BossFailureBuild[];
    bossFailureBuildUpdate?: {
      action: 'merge' | 'add';
      matchName?: string;
      name: string;
      coreCards: string[];
      fatalGap: string;
      mitigation: string;
    };
    runOutcome?: 'victory' | 'loss';
    runId?: number;
    lockedByOperator?: boolean;
    force?: boolean;
  }): Sts2CharacterPlaystyle | null {
    const charKey = normalizeSts2GameCharacter(input.gameCharacter);
    if (!charKey || charKey === 'ALL') return null;
    const summary = clipPlaystyleText(input.styleSummary, 320);
    if (!summary) return null;

    const existing = this.readCharacterPlaystyle(charKey);
    if (existing?.locked_by_operator && !input.force) {
      return existing;
    }

    const cleanTags = (items: string[] | undefined, maxItems: number, maxLen: number): string[] => {
      const out: string[] = [];
      for (const raw of items ?? []) {
        const t = clipPlaystyleText(raw, maxLen);
        if (t && !out.includes(t)) out.push(t);
        if (out.length >= maxItems) break;
      }
      return out;
    };
    const favorites = input.favorites !== undefined
      ? cleanTags(input.favorites, 6, 45)
      : (existing?.favorites ?? []);
    const aversions = input.aversions !== undefined
      ? cleanTags(input.aversions, 6, 45)
      : (existing?.aversions ?? []);
    const preferredArchetypes = input.preferredArchetypes !== undefined
      ? cleanTags(input.preferredArchetypes, 4, 80)
      : (existing?.preferred_archetypes ?? []);
    const draftStyle = input.draftStyle !== undefined
      ? clipPlaystyleText(input.draftStyle, 150)
      : (existing?.draft_style ?? '');
    const routeRiskStyle = input.routeRiskStyle !== undefined
      ? clipPlaystyleText(input.routeRiskStyle, 140)
      : (existing?.route_risk_style ?? '');

    const runIds = [...(existing?.source_run_ids ?? [])];
    const hasNewRunId = typeof input.runId === 'number'
      && Number.isSafeInteger(input.runId)
      && input.runId > 0
      && !runIds.includes(input.runId);
    if (hasNewRunId) {
      runIds.push(input.runId!);
    }
    const trimmedRunIds = runIds.slice(-PLAYSTYLE_SOURCE_RUN_IDS_LIMIT);

    const recentRunIds = this.getRecentPlaystyleRunIds(charKey, PLAYSTYLE_WINDOW_RUNS);
    let winningBuilds: Sts2WinningBuild[] = input.winningBuilds !== undefined
      ? this.trimPlaystyleBuilds<Sts2WinningBuild>(
          this.normalizeWinningBuilds(input.winningBuilds),
          sts2WinningBuildRankScore,
          PLAYSTYLE_BUILD_POOLS.winning,
          recentRunIds,
          winningBuildAxisKey,
        )
      : [...(existing?.winning_builds ?? [])];
    let winningBuildsUpdated = input.winningBuilds !== undefined;
    const stapleCards = input.stapleCards !== undefined
      ? this.normalizeStapleCards(input.stapleCards)
      : (existing?.staple_cards ?? []);

    if (input.winningBuilds === undefined && input.winningBuildUpdate) {
      const upd = input.winningBuildUpdate;
      const bName = clipPlaystyleText(upd.name, 40);
      const bCards = cleanTags(upd.coreCards, 6, 24);
      const bGlues = cleanTags(
        (upd.glueCards ?? []).filter(card => !isStarterOrJunkCardForPlaystyle(card)),
        STS2_WINNING_BUILD_MAX_GLUE,
        24,
      );
      const bEngine = clipPlaystyleText(upd.engine, 120);
      if (bName) {
        const norm = (s: string) => s.replace(/\s+/gu, '').toLowerCase();
        const targetKeys = new Set([norm(bName), ...(upd.matchName ? [norm(upd.matchName)] : [])].filter(Boolean));
        const matchIdx = winningBuilds.findIndex(b => targetKeys.has(norm(b.name)));
        const validRunId = typeof input.runId === 'number' && Number.isSafeInteger(input.runId) && input.runId > 0
          ? input.runId
          : undefined;
        if (matchIdx >= 0) {
          const prev = winningBuilds[matchIdx];
          const shouldInc = !validRunId || (prev.last_run_id !== validRunId && hasNewRunId);
          const decayed = mergeWinningBuildWithDecay({
            prev,
            newCards: bCards,
            glues: bGlues,
            increment: shouldInc,
          });
          const merged: Sts2WinningBuild = {
            ...prev,
            name: bName,
            wins: prev.wins + (shouldInc ? 1 : 0),
            core_cards: decayed.core_cards,
            card_counts: decayed.card_counts,
            engine: bEngine || prev.engine,
            entry_signal: decayed.entry_signal,
            ...(validRunId ? { last_run_id: validRunId } : (prev.last_run_id ? { last_run_id: prev.last_run_id } : {})),
          };
          // 润滑件按本次合并结果整体覆盖（含清空），不能沿用 prev 的旧值。
          if (decayed.glue_cards.length > 0) merged.glue_cards = decayed.glue_cards;
          else delete merged.glue_cards;
          winningBuilds = [merged, ...winningBuilds.filter((_, idx) => idx !== matchIdx)];
        } else {
          const initialized = mergeWinningBuildWithDecay({
            newCards: bCards,
            glues: bGlues,
            increment: true,
          });
          const added: Sts2WinningBuild = {
            name: bName,
            wins: 1,
            core_cards: initialized.core_cards,
            ...(initialized.glue_cards.length > 0 ? { glue_cards: initialized.glue_cards } : {}),
            card_counts: initialized.card_counts,
            engine: bEngine,
            entry_signal: initialized.entry_signal,
            ...(validRunId ? { last_run_id: validRunId } : {}),
          };
          winningBuilds = [added, ...winningBuilds];
        }
        winningBuilds = this.trimPlaystyleBuilds<Sts2WinningBuild>(
          winningBuilds,
          sts2WinningBuildRankScore,
          PLAYSTYLE_BUILD_POOLS.winning,
          recentRunIds,
          winningBuildAxisKey,
        );
        winningBuildsUpdated = true;
      }
    }

    if (input.winningBuilds === undefined && input.winningBuildLossUpdate) {
      const upd = input.winningBuildLossUpdate;
      const norm = (s: string) => s.replace(/\s+/gu, '').toLowerCase();
      const keys = new Set([norm(upd.name ?? ''), ...(upd.matchName ? [norm(upd.matchName)] : [])].filter(Boolean));
      const matchIdx = winningBuilds.findIndex(b => keys.has(norm(b.name)));
      if (matchIdx >= 0) {
        const prev = winningBuilds[matchIdx];
        const validRunId = typeof input.runId === 'number' && Number.isSafeInteger(input.runId) && input.runId > 0
          ? input.runId
          : undefined;
        const shouldInc = !validRunId || (prev.last_loss_run_id !== validRunId && hasNewRunId);
        const lastFailure = clipPlaystyleText(upd.lastFailure, STS2_WINNING_BUILD_MAX_FAILURE_TEXT);
        const lastFailureAct = typeof upd.lastFailureAct === 'number' && Number.isSafeInteger(upd.lastFailureAct) && upd.lastFailureAct > 0
          ? upd.lastFailureAct
          : prev.last_failure_act;
        const lastFailureBoss = clipPlaystyleText(upd.lastFailureBoss, 40) || prev.last_failure_boss;
        const merged: Sts2WinningBuild = {
          ...prev,
          losses: (prev.losses ?? 0) + (shouldInc ? 1 : 0),
          ...(lastFailure || prev.last_failure ? { last_failure: lastFailure || prev.last_failure } : {}),
          ...(lastFailureAct !== undefined ? { last_failure_act: lastFailureAct } : {}),
          ...(lastFailureBoss ? { last_failure_boss: lastFailureBoss } : {}),
          ...(validRunId ? { last_loss_run_id: validRunId } : (prev.last_loss_run_id ? { last_loss_run_id: prev.last_loss_run_id } : {})),
        };
        winningBuilds = [merged, ...winningBuilds.filter((_, idx) => idx !== matchIdx)];
        winningBuilds = this.trimPlaystyleBuilds<Sts2WinningBuild>(
          winningBuilds,
          sts2WinningBuildRankScore,
          PLAYSTYLE_BUILD_POOLS.winning,
          recentRunIds,
          winningBuildAxisKey,
        );
      }
    }

    let bossFailureBuilds: Sts2BossFailureBuild[] = input.bossFailureBuilds !== undefined
      ? this.normalizeBossFailureBuilds(input.bossFailureBuilds)
      : [...(existing?.boss_failure_builds ?? [])];

    if (input.bossFailureBuilds === undefined && input.bossFailureBuildUpdate) {
      const upd = input.bossFailureBuildUpdate;
      const bName = clipPlaystyleText(upd.name, 40);
      const bCards = cleanTags(upd.coreCards, 6, 24);
      const bGap = clipPlaystyleText(upd.fatalGap, 120);
      const bMitigation = clipPlaystyleText(upd.mitigation, 100);
      if (bName) {
        const norm = (s: string) => s.replace(/\s+/gu, '').toLowerCase();
        const targetKeys = new Set([norm(bName), ...(upd.matchName ? [norm(upd.matchName)] : [])].filter(Boolean));
        const matchIdx = bossFailureBuilds.findIndex(b => targetKeys.has(norm(b.name)));
        const validRunId = typeof input.runId === 'number' && Number.isSafeInteger(input.runId) && input.runId > 0
          ? input.runId
          : undefined;
        if (matchIdx >= 0) {
          const prev = bossFailureBuilds[matchIdx];
          const shouldInc = !validRunId || (prev.last_run_id !== validRunId && hasNewRunId);
          const merged: Sts2BossFailureBuild = {
            name: bName,
            losses: prev.losses + (shouldInc ? 1 : 0),
            core_cards: bCards.length ? bCards : prev.core_cards,
            fatal_gap: bGap || prev.fatal_gap,
            mitigation: bMitigation || prev.mitigation,
            ...(validRunId ? { last_run_id: validRunId } : (prev.last_run_id ? { last_run_id: prev.last_run_id } : {})),
          };
          bossFailureBuilds = [merged, ...bossFailureBuilds.filter((_, idx) => idx !== matchIdx)];
        } else {
          const added: Sts2BossFailureBuild = {
            name: bName,
            losses: 1,
            core_cards: bCards,
            fatal_gap: bGap,
            mitigation: bMitigation,
            ...(validRunId ? { last_run_id: validRunId } : {}),
          };
          bossFailureBuilds = [added, ...bossFailureBuilds];
        }
        bossFailureBuilds = this.trimPlaystyleBuilds(
          bossFailureBuilds,
          b => b.losses,
          PLAYSTYLE_BUILD_POOLS.bossFailure,
          recentRunIds,
        );
      }
    }

    let recentWinArchetypes = input.recentWinArchetypes !== undefined
      ? cleanTags(input.recentWinArchetypes, 3, 60)
      : [...(existing?.recent_win_archetypes ?? [])];
    const cleanedWinArch = clipPlaystyleText(input.winArchetype, 60);
    if (cleanedWinArch && input.recentWinArchetypes === undefined) {
      recentWinArchetypes = [
        cleanedWinArch,
        ...recentWinArchetypes.filter(item => item !== cleanedWinArch),
      ].slice(0, 3);
    } else if (winningBuildsUpdated && input.recentWinArchetypes === undefined && !cleanedWinArch) {
      recentWinArchetypes = winningBuilds.map(b => b.name).slice(0, 3);
    }

    let winRuns = existing?.win_runs ?? 0;
    let lossRuns = existing?.loss_runs ?? 0;
    if (hasNewRunId && input.runOutcome === 'victory') winRuns += 1;
    else if (hasNewRunId && input.runOutcome === 'loss') lossRuns += 1;

    const lockedVal = input.lockedByOperator !== undefined
      ? (input.lockedByOperator ? 1 : 0)
      : (existing?.locked_by_operator ? 1 : 0);

    if (!existing) {
      this.db.prepare(`
        INSERT INTO sts2_character_playstyles (
          character_id, game_character, style_summary, favorites_json, aversions_json,
          preferred_archetypes_json, draft_style, route_risk_style,
          recent_win_archetypes_json, winning_builds_json, boss_failure_builds_json, staple_cards_json,
          win_runs, loss_runs, source_run_ids, revision, locked_by_operator
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
      `).run(
        this.characterId,
        charKey,
        summary,
        JSON.stringify(favorites),
        JSON.stringify(aversions),
        JSON.stringify(preferredArchetypes),
        draftStyle,
        routeRiskStyle,
        JSON.stringify(recentWinArchetypes),
        JSON.stringify(winningBuilds),
        JSON.stringify(bossFailureBuilds),
        JSON.stringify(stapleCards),
        winRuns,
        lossRuns,
        JSON.stringify(trimmedRunIds),
        lockedVal,
      );
    } else {
      this.db.prepare(`
        UPDATE sts2_character_playstyles
        SET style_summary = ?,
            favorites_json = ?,
            aversions_json = ?,
            preferred_archetypes_json = ?,
            draft_style = ?,
            route_risk_style = ?,
            recent_win_archetypes_json = ?,
            winning_builds_json = ?,
            boss_failure_builds_json = ?,
            staple_cards_json = ?,
            win_runs = ?,
            loss_runs = ?,
            source_run_ids = ?,
            revision = revision + 1,
            locked_by_operator = ?,
            updated_at = CURRENT_TIMESTAMP
        WHERE character_id = ? AND game_character = ?
      `).run(
        summary,
        JSON.stringify(favorites),
        JSON.stringify(aversions),
        JSON.stringify(preferredArchetypes),
        draftStyle,
        routeRiskStyle,
        JSON.stringify(recentWinArchetypes),
        JSON.stringify(winningBuilds),
        JSON.stringify(bossFailureBuilds),
        JSON.stringify(stapleCards),
        winRuns,
        lossRuns,
        JSON.stringify(trimmedRunIds),
        lockedVal,
        this.characterId,
        charKey,
      );
    }
    return this.readCharacterPlaystyle(charKey);
  }

  /**
   * 独立记账单局真实胜负到对应职业牌风（不受 should_update 文案门槛或 locked_by_operator 阻塞）。
   * 未建档时返回 false；同一 runId 已记录过时幂等跳过并返回 false。
   */
  recordPlaystyleRunOutcome(
    gameCharacter: string | null | undefined,
    outcome: 'victory' | 'loss',
    runId?: number,
  ): boolean {
    const charKey = normalizeSts2GameCharacter(gameCharacter);
    if (!charKey || charKey === 'ALL') return false;
    const existing = this.readCharacterPlaystyle(charKey);
    if (!existing) return false;

    const validRunId = typeof runId === 'number' && Number.isSafeInteger(runId) && runId > 0 ? runId : undefined;
    if (validRunId !== undefined && existing.source_run_ids.includes(validRunId)) {
      return false;
    }

    const nextRunIds = validRunId !== undefined
      ? [...existing.source_run_ids, validRunId].slice(-PLAYSTYLE_SOURCE_RUN_IDS_LIMIT)
      : existing.source_run_ids;
    const nextWinRuns = existing.win_runs + (outcome === 'victory' ? 1 : 0);
    const nextLossRuns = existing.loss_runs + (outcome === 'loss' ? 1 : 0);

    this.db.prepare(`
      UPDATE sts2_character_playstyles
      SET win_runs = ?,
          loss_runs = ?,
          source_run_ids = ?,
          updated_at = CURRENT_TIMESTAMP
      WHERE character_id = ? AND game_character = ?
    `).run(nextWinRuns, nextLossRuns, JSON.stringify(nextRunIds), this.characterId, charKey);
    return true;
  }

  /**
   * 该职业最近对局 ID 列表（按 run_id 倒序，默认最近 40 局，跨模式），供牌风构筑活跃度衰减排序。
   */
  getRecentPlaystyleRunIds(gameCharacter: string | null | undefined, limit = PLAYSTYLE_WINDOW_RUNS): number[] {
    const charKey = normalizeSts2GameCharacter(gameCharacter);
    if (!charKey || charKey === 'ALL') return [];
    const max = Math.max(1, Math.min(200, Math.floor(limit) || PLAYSTYLE_WINDOW_RUNS));
    const cacheKey = `${charKey}|${max}`;
    const now = Date.now();
    const cached = this.recentPlaystyleRunIdsCache.get(cacheKey);
    if (cached && now - cached.atMs < STAPLE_CARDS_CACHE_TTL_MS) return cached.data;
    const rows = this.db.prepare(`
      SELECT run_id, report_json FROM sts2_run_learning
      WHERE character_id = ?
      ORDER BY run_id DESC
    `).all(this.characterId) as Array<{ run_id: number; report_json: string }>;
    const ids: number[] = [];
    for (const row of rows) {
      const report = safeJsonParse<Record<string, unknown> | null>(row.report_json, null);
      if (!report) continue;
      if (normalizeSts2GameCharacter(report.character) !== charKey) continue;
      if (!Number.isSafeInteger(row.run_id) || row.run_id <= 0) continue;
      ids.push(row.run_id);
      if (ids.length >= max) break;
    }
    this.recentPlaystyleRunIdsCache.set(cacheKey, { atMs: now, data: ids });
    return ids;
  }

  /**
   * 牌风统计窗口：最近 40 局。若 `(character, runMode)` 历史总场次 >= 15 局则严格只取同模式；
   * 否则回退该职业全模式近 40 局。带 60s 缓存。
   */
  getPlaystyleRecentWindow(opts: {
    character?: string | null;
    runMode?: string | null;
  }): Sts2PlaystyleWindow | null {
    const charKey = normalizeSts2GameCharacter(opts.character);
    if (!charKey || charKey === 'ALL') return null;
    const modeKey = normalizeSts2RunMode(opts.runMode ?? 'standard') ?? 'standard';
    const cacheKey = `${charKey}|${modeKey}`;
    const now = Date.now();
    const cached = this.playstyleWindowCache.get(cacheKey);
    if (cached && now - cached.atMs < STAPLE_CARDS_CACHE_TTL_MS) return cached.data;

    const rows = this.db.prepare(`
      SELECT run_id, outcome, report_json FROM sts2_run_learning
      WHERE character_id = ?
      ORDER BY run_id DESC
    `).all(this.characterId) as Array<{ run_id: number; outcome: string; report_json: string }>;
    const parsedRuns: Sts2PlaystyleWindowRun[] = [];
    for (const row of rows) {
      if (!Number.isSafeInteger(row.run_id) || row.run_id <= 0) continue;
      const report = safeJsonParse<Record<string, unknown> | null>(row.report_json, null);
      if (!report) continue;
      if (normalizeSts2GameCharacter(report.character) !== charKey) continue;
      const rMode = normalizeSts2RunMode(report.runMode ?? report.gameMode ?? report.playMode ?? 'standard') ?? 'standard';
      const cardSet = new Set<string>();
      const deckCards = Array.isArray(report.deckCards) ? report.deckCards : [];
      if (deckCards.length > 0) {
        for (const raw of deckCards) {
          if (!raw || typeof raw !== 'object') continue;
          const name = normalizePlaystyleCardName((raw as Record<string, unknown>).name);
          if (name) cardSet.add(name);
        }
      } else if (Array.isArray(report.deckSummary)) {
        for (const raw of report.deckSummary) {
          const name = normalizePlaystyleCardName(raw);
          if (name) cardSet.add(name);
        }
      }
      parsedRuns.push({
        runId: row.run_id,
        outcome: row.outcome === 'victory' ? 'victory' : 'loss',
        runMode: rMode,
        cards: [...cardSet],
      });
    }
    const modeRuns = parsedRuns.filter(run => run.runMode === modeKey);
    const scope: 'mode' | 'all' = modeRuns.length >= PLAYSTYLE_MODE_ISOLATION_MIN_RUNS ? 'mode' : 'all';
    const scoped = scope === 'mode' ? modeRuns : parsedRuns;
    const runs = scoped.slice(0, PLAYSTYLE_WINDOW_RUNS);
    const cardCounts = new Map<string, number>();
    for (const run of runs) {
      for (const card of run.cards) cardCounts.set(card, (cardCounts.get(card) ?? 0) + 1);
    }
    // 卡牌稀有度只在需要剔除基础/诅咒/状态时作辅助，按卡名从各局牌组元数据补齐。
    const cardRarities = new Map<string, string>();
    for (const row of rows) {
      const report = safeJsonParse<Record<string, unknown> | null>(row.report_json, null);
      if (!report) continue;
      if (normalizeSts2GameCharacter(report.character) !== charKey) continue;
      if (!Array.isArray(report.deckCards)) continue;
      for (const raw of report.deckCards) {
        if (!raw || typeof raw !== 'object') continue;
        const obj = raw as Record<string, unknown>;
        const name = normalizePlaystyleCardName(obj.name);
        const rarity = String(obj.rarity ?? '').trim();
        if (name && rarity && !cardRarities.has(name)) cardRarities.set(name, rarity);
      }
    }
    const window: Sts2PlaystyleWindow = {
      character: charKey,
      runMode: modeKey,
      scope,
      mode_run_count: modeRuns.length,
      total_run_count: parsedRuns.length,
      runs,
      cardCounts,
      cardRarities,
    };
    this.playstyleWindowCache.set(cacheKey, { atMs: now, data: window });
    return window;
  }

  /**
   * 动态计算当前职业近 40 局的泛用基石卡 `staple_cards`（60s 缓存）。
   * 门槛：窗口胜局出场率 >= 35%、胜局出现次数 >= 3、含该卡胜率 >= 窗口基准胜率（wrDelta >= 0），
   * 剔除基础白板与诅咒/状态，按出场率与胜率差综合排序取前 5~8 张。
   */
  getCharacterStapleCards(opts: {
    character?: string | null;
    runMode?: string | null;
  }): Sts2StapleCardSnapshot | null {
    const charKey = normalizeSts2GameCharacter(opts.character);
    if (!charKey || charKey === 'ALL') return null;
    const modeKey = normalizeSts2RunMode(opts.runMode ?? 'standard') ?? 'standard';
    const cacheKey = `${charKey}|${modeKey}`;
    const now = Date.now();
    const cached = this.stapleCardsCache.get(cacheKey);
    if (cached && now - cached.atMs < STAPLE_CARDS_CACHE_TTL_MS) return cached.data;

    const window = this.getPlaystyleRecentWindow({ character: charKey, runMode: modeKey });
    if (!window || window.runs.length === 0) {
      this.stapleCardsCache.set(cacheKey, { atMs: now, data: null });
      return null;
    }
    const round1 = (v: number) => Math.round(v * 10) / 10;
    const round2 = (v: number) => Math.round(v * 100) / 100;
    const winRuns = window.runs.filter(run => run.outcome === 'victory');
    const wins = winRuns.length;
    const total = window.runs.length;
    const baselineWr = total > 0 ? round2((wins / total) * 100) : 0;

    const eligibleNames: string[] = [];
    for (const [name, count] of window.cardCounts.entries()) {
      if (count <= 0 || isStarterOrJunkCardForPlaystyle(name)) continue;
      const rarity = window.cardRarities.get(name) ?? '';
      if (rarity && /basic|curse|status/iu.test(rarity)) continue;
      eligibleNames.push(name);
    }

    const staples: Sts2StapleCard[] = [];
    const topCandidates: Array<{ item: Sts2StapleCard; score: number }> = [];
    for (const name of eligibleNames) {
      const winAppearances = winRuns.filter(run => run.cards.includes(name)).length;
      if (winAppearances <= 0) continue;
      const runsWith = window.runs.filter(run => run.cards.includes(name));
      const winsWith = winRuns.filter(run => run.cards.includes(name)).length;
      const winAppearanceRate = wins > 0 ? winAppearances / wins : 0;
      const winRate = runsWith.length > 0 ? (winsWith / runsWith.length) * 100 : 0;
      const wrDelta = round2(winRate - baselineWr);
      const item: Sts2StapleCard = {
        name,
        win_appearance_rate: round1(winAppearanceRate * 100),
        win_appearances: winAppearances,
        win_runs: wins,
        runs: runsWith.length,
        wins: winsWith,
        win_rate: round2(winRate),
        wr_delta: wrDelta,
      };
      topCandidates.push({
        item,
        score: item.win_appearance_rate + Math.max(0, wrDelta) * 1.5,
      });
      if (winAppearanceRate >= STAPLE_MIN_WIN_APPEARANCE_RATE
        && winAppearances >= STAPLE_MIN_WIN_APPEARANCES
        && wrDelta >= 0) {
        staples.push(item);
      }
    }
    const scoreByName = new Map(topCandidates.map(c => [c.item.name, c.score]));
    staples.sort((a, b) => (scoreByName.get(b.name) ?? 0) - (scoreByName.get(a.name) ?? 0)
      || b.win_appearances - a.win_appearances
      || a.name.localeCompare(b.name, 'zh-CN'));
    topCandidates.sort((a, b) => b.item.win_appearances - a.item.win_appearances
      || b.item.win_appearance_rate - a.item.win_appearance_rate
      || a.item.name.localeCompare(b.item.name, 'zh-CN'));

    const snapshot: Sts2StapleCardSnapshot = {
      character: charKey,
      runMode: modeKey,
      scope: window.scope,
      mode_run_count: window.mode_run_count,
      window_runs: total,
      wins,
      baseline_wr: baselineWr,
      cards: staples.slice(0, STAPLE_MAX_CARDS),
      win_deck_top_cards: topCandidates.slice(0, STAPLE_WIN_DECK_TOP_LIMIT).map(({ item }) => ({
        name: item.name,
        win_appearance_rate: item.win_appearance_rate,
        win_appearances: item.win_appearances,
        win_runs: item.win_runs,
      })),
    };
    this.stapleCardsCache.set(cacheKey, { atMs: now, data: snapshot });
    return snapshot;
  }

  /**
   * 单局真实贡献度校验：基于 `sts2_card_usage_battles` 判断候选核心卡在本局是真实扛活还是凑数。
   * 缺战斗明细（旧数据/无统计）时优雅降级为全部通过，不误杀。
   */
  validatePlaystyleCardContribution(
    runId: number,
    cardNames: readonly string[],
  ): Sts2PlaystyleContributionReport {
    const names: string[] = [];
    const seen = new Set<string>();
    for (const raw of cardNames ?? []) {
      const name = normalizePlaystyleCardName(raw);
      if (!name || seen.has(name)) continue;
      seen.add(name);
      names.push(name);
    }
    const cacheKey = `${runId}|${names.join('|')}`;
    const now = Date.now();
    const cached = this.contributionCache.get(cacheKey);
    if (cached && now - cached.atMs < PLAYSTYLE_CONTRIBUTION_CACHE_TTL_MS) return cached.data;

    const round2 = (v: number) => Math.round(v * 100) / 100;
    const degraded = (battles: number): Sts2PlaystyleContributionReport => ({
      runId,
      has_battle_detail: false,
      battles,
      total_damage: 0,
      results: names.map(name => ({
        card: name,
        role: 'exempt',
        passed: true,
        reason: 'no_battle_data',
        plays: 0,
        draws: 0,
        play_rate: null,
        held_battles: 0,
        played_battles: 0,
        damage_contribution: 0,
        damage_share: 0,
        damage_rank: null,
        degraded: true,
      })),
    });

    const battles = Number.isSafeInteger(runId) && runId > 0 ? this.getRunCardUsage(runId) : [];
    if (battles.length === 0) {
      const report = degraded(0);
      this.contributionCache.set(cacheKey, { atMs: now, data: report });
      return report;
    }
    const aggregates = this.aggregateBattles(battles);
    if (aggregates.length === 0) {
      const report = degraded(battles.length);
      this.contributionCache.set(cacheKey, { atMs: now, data: report });
      return report;
    }

    const deckMetaByName = new Map<string, { type: string; description: string; rarity: string }>();
    const nameToId = new Map<string, string>();
    const record = this.readRunLearning(runId);
    const deckCards = Array.isArray(record?.report.deckCards) ? record!.report.deckCards : [];
    for (const raw of deckCards) {
      if (!raw || typeof raw !== 'object') continue;
      const name = normalizePlaystyleCardName(raw.name);
      if (!name) continue;
      const type = String(raw.type ?? '').trim();
      const description = String(raw.description ?? '').trim();
      const rarity = String(raw.rarity ?? '').trim();
      if (!deckMetaByName.has(name)) deckMetaByName.set(name, { type, description, rarity });
      const id = cardKey(raw.id);
      if (id && !nameToId.has(name)) nameToId.set(name, id);
    }

    const aggByName = new Map<string, Sts2CombatCardAggregate>();
    const aggByKey = new Map<string, Sts2CombatCardAggregate>();
    for (const agg of aggregates) {
      const baseName = normalizePlaystyleCardName(agg.name);
      if (baseName && !aggByName.has(baseName)) aggByName.set(baseName, agg);
      if (agg.cardId && !aggByKey.has(agg.cardId)) aggByKey.set(agg.cardId, agg);
    }
    const totalDamage = aggregates.reduce((sum, agg) => sum + Math.max(0, agg.damageContribution), 0);
    const rankByKey = new Map<string, number>();
    [...aggregates]
      .sort((a, b) => b.damageContribution - a.damageContribution)
      .forEach((agg, idx) => {
        if (agg.damageContribution > 0) rankByKey.set(agg.cardId, idx + 1);
      });

    const results: Sts2PlaystyleContributionResult[] = [];
    for (const name of names) {
      const agg = aggByName.get(name)
        ?? aggByKey.get(nameToId.get(name) ?? '')
        ?? aggByKey.get(cardKey(name));
      const meta = deckMetaByName.get(name);
      const type = String(meta?.type || agg?.type || '');
      const description = String(meta?.description || '');
      const role = classifyPlaystyleCardRole({ name, type, description });
      if (!agg) {
        results.push({
          card: name,
          role,
          passed: false,
          reason: 'not_observed',
          plays: 0,
          draws: 0,
          play_rate: null,
          held_battles: 0,
          played_battles: 0,
          damage_contribution: 0,
          damage_share: 0,
          damage_rank: null,
        });
        continue;
      }
      const plays = agg.plays;
      const draws = agg.draws;
      const heldBattles = agg.heldBattles;
      const playedBattles = agg.playedBattles;
      const playRate = draws > 0 ? Math.round((plays / draws) * 1000) / 1000 : null;
      const heldRatio = heldBattles > 0 ? playedBattles / heldBattles : 0;
      const damage = Math.max(0, agg.damageContribution);
      const damageShare = totalDamage > 0 ? damage / totalDamage : 0;
      const damageRank = damage > 0 ? (rankByKey.get(agg.cardId) ?? null) : null;

      let passed = false;
      let reason = '';
      if (role === 'exempt') {
        const typeLower = type.toLowerCase();
        const isPowerOrExhaust = typeLower.includes('power') || agg.exhausts > 0 || /消耗/u.test(description);
        const byPlayRate = draws > 0 && plays / draws >= PLAYSTYLE_EXEMPT_PLAY_RATE_MIN;
        const byHeld = isPowerOrExhaust && heldBattles > 0 && heldRatio >= PLAYSTYLE_EXEMPT_HELD_RATIO_MIN;
        passed = byPlayRate || byHeld;
        reason = passed
          ? (byPlayRate ? 'exempt_play_rate_ok' : 'exempt_held_ratio_ok')
          : (draws >= 2 && plays === 0 ? 'exempt_dead_draw' : 'exempt_low_play_rate');
      } else {
        const nonDead = (draws > 0 && plays / draws >= PLAYSTYLE_DAMAGE_PLAY_RATE_MIN)
          || (heldBattles > 0 && heldRatio >= PLAYSTYLE_DAMAGE_HELD_RATIO_MIN);
        const carried = damage > 0 && (damageShare >= PLAYSTYLE_DAMAGE_SHARE_MIN
          || (damageRank !== null && damageRank <= PLAYSTYLE_DAMAGE_TOP_RANK));
        passed = nonDead && carried;
        reason = passed
          ? 'damage_ok'
          : (!nonDead ? 'damage_dead_draw' : 'damage_low_contribution');
      }
      results.push({
        card: name,
        role,
        passed,
        reason,
        plays,
        draws,
        play_rate: playRate,
        held_battles: heldBattles,
        played_battles: playedBattles,
        damage_contribution: round2(damage),
        damage_share: Math.round(damageShare * 10000) / 10000,
        damage_rank: damageRank,
      });
    }

    const report: Sts2PlaystyleContributionReport = {
      runId,
      has_battle_detail: true,
      battles: battles.length,
      total_damage: round2(totalDamage),
      results,
    };
    this.contributionCache.set(cacheKey, { atMs: now, data: report });
    return report;
  }

  /**
   * 按 `(game_character, run_mode, ascension_level)` 聚合历史完结对局中的自家求解器单卡胜率与基准胜率。
   * 排除基础打击/防御、诅咒、状态牌与无类型衍生令牌，兼容 v2 `impacts.cards` 与 v1 `cards`，带 60s 内存缓存。
   */
  getSolverCardWinRateStats(opts: {
    character?: string | null;
    runMode?: string | null;
    ascension?: number | null;
    act?: number | null;
  }): Sts2SolverCardWinRateSnapshot | null {
    const charKey = normalizeSts2GameCharacter(opts.character);
    if (!charKey || charKey === 'ALL') return null;
    const modeKey = normalizeSts2RunMode(opts.runMode ?? 'standard') ?? 'standard';
    const asc = typeof opts.ascension === 'number' && Number.isFinite(opts.ascension) ? opts.ascension : 0;
    const targetAct: 1 | 2 | 3 | null = opts.act === 1 || opts.act === 2 || opts.act === 3 ? opts.act : null;
    const cacheKey = `${charKey}|${modeKey}|${asc}|act=${targetAct ?? 'all'}`;
    const now = Date.now();
    const cached = this.solverCardWinRateCache.get(cacheKey);
    if (cached && now - cached.atMs < SOLVER_CARD_WR_CACHE_TTL_MS) {
      return cached.data;
    }

    const runRows = this.db.prepare(`
      SELECT run_id, outcome, report_json, created_at
      FROM sts2_run_learning
      WHERE character_id = ?
      ORDER BY created_at DESC, run_id DESC
    `).all(this.characterId) as Array<{ run_id: number; outcome: string; report_json: string; created_at?: string }>;

    const matchedRunOutcome = new Map<number, 'victory' | 'loss'>();
    const matchedRunEndAct = new Map<number, number>();
    const matchedRunRank = new Map<number, number>();
    let matchedRank = 0;
    for (const row of runRows) {
      const report = safeJsonParse<Record<string, unknown> | null>(row.report_json, null);
      if (!report) continue;
      const rChar = normalizeSts2GameCharacter(report.character);
      if (rChar !== charKey) continue;
      const rMode = normalizeSts2RunMode(report.gameMode ?? report.runMode ?? report.playMode ?? 'standard') ?? 'standard';
      if (rMode !== modeKey) continue;
      const rAsc = typeof report.ascension === 'number' && Number.isFinite(report.ascension) ? report.ascension : 0;
      if (rAsc !== asc) continue;
      matchedRunOutcome.set(row.run_id, row.outcome === 'victory' ? 'victory' : 'loss');
      const endActRaw = Number(report.act ?? report.endAct ?? 0);
      matchedRunEndAct.set(row.run_id, Number.isFinite(endActRaw) ? endActRaw : 0);
      matchedRunRank.set(row.run_id, matchedRank);
      matchedRank += 1;
    }

    if (matchedRunOutcome.size === 0) {
      this.solverCardWinRateCache.set(cacheKey, { atMs: now, data: null });
      return null;
    }

    const battleRows = this.db.prepare(`
      SELECT run_id, payload_json
      FROM sts2_card_usage_battles
      WHERE character_id = ?
        AND status = 'complete'
        AND coverage = 'complete'
    `).all(this.characterId) as Array<{ run_id: number; payload_json: string }>;

    const battlesByRun = new Map<number, Sts2UsageBattle[]>();
    for (const row of battleRows) {
      if (!matchedRunOutcome.has(row.run_id)) continue;
      const battle = safeJsonParse<Sts2UsageBattle | null>(row.payload_json, null);
      if (!battle) continue;
      let list = battlesByRun.get(row.run_id);
      if (!list) {
        list = [];
        battlesByRun.set(row.run_id, list);
      }
      list.push(battle);
    }

    const trackActSurvival = targetAct === 1 || targetAct === 2;
    let totalRuns = 0;
    let totalWins = 0;
    let weightedTotalRuns = 0;
    let weightedTotalWins = 0;
    let weightedTotalActSurvived = 0;
    const cardAgg = new Map<string, {
      cardId: string; name: string; runs: number; wins: number;
      weightedRuns: number; weightedWins: number; weightedActSurvived: number;
    }>();
    const relicAgg = new Map<string, {
      relicId: string; runs: number; wins: number;
      weightedRuns: number; weightedWins: number; weightedActSurvived: number;
    }>();

    for (const [runId, battles] of battlesByRun.entries()) {
      const outcome = matchedRunOutcome.get(runId);
      if (!outcome) continue;
      const maxBattleAct = battles.reduce((max, b) => Math.max(max, b.context?.act ?? 0), 0);
      const maxAct = Math.max(matchedRunEndAct.get(runId) ?? 0, maxBattleAct);

      let scopedBattles: Sts2UsageBattle[];
      if (targetAct !== null) {
        if (!battles.some(b => (b.context?.act ?? 0) >= targetAct)) continue;
        scopedBattles = battles.filter(b => (b.context?.act ?? 0) > 0 && (b.context?.act ?? 0) <= targetAct);
      } else {
        scopedBattles = battles;
      }

      const weight = sts2SolverRunRecencyWeight(matchedRunRank.get(runId) ?? 0);
      totalRuns += 1;
      weightedTotalRuns += weight;
      const isWin = outcome === 'victory';
      const survivedAct = trackActSurvival && (isWin || maxAct > targetAct!);
      if (isWin) {
        totalWins += 1;
        weightedTotalWins += weight;
      }
      if (survivedAct) {
        weightedTotalActSurvived += weight;
      }

      const seenRelicsInRun = new Set<string>();
      const deckMeta = new Map<string, { name?: string; type?: string; rarity?: string }>();
      for (const b of scopedBattles) {
        for (const ridRaw of b.context?.relicIds ?? []) {
          const rid = normalizeSolverRelicId(ridRaw);
          if (rid) seenRelicsInRun.add(rid);
        }
        for (const d of b.context?.deck ?? []) {
          const cid = cardKey(d.id);
          if (cid) {
            deckMeta.set(cid, {
              name: d.name ?? undefined,
              type: d.type ?? undefined,
              rarity: d.rarity ?? undefined,
            });
          }
        }
      }

      const seenInRun = new Map<string, string>();
      for (const b of scopedBattles) {
        const rawCards = (Array.isArray(b.impacts?.cards) && b.impacts.cards.length > 0)
          ? b.impacts.cards
          : (Array.isArray(b.cards) ? b.cards : []);
        for (const c of rawCards) {
          const cid = cardKey(c.cardId);
          if (!cid || seenInRun.has(cid)) continue;
          const dMeta = deckMeta.get(cid);
          const rawName = String((c as { name?: string }).name ?? dMeta?.name ?? cid).replace(/\++$/u, '').trim();
          const type = (c as { type?: string }).type ?? dMeta?.type;
          const rarity = (c as { rarity?: string }).rarity ?? dMeta?.rarity;
          const inDeck = deckMeta.has(cid);
          if (isExcludedSolverCard(cid, rawName, type, rarity, inDeck)) continue;
          seenInRun.set(cid, rawName || cid);
        }
      }

      for (const [cid, name] of seenInRun.entries()) {
        let entry = cardAgg.get(cid);
        if (!entry) {
          entry = { cardId: cid, name, runs: 0, wins: 0, weightedRuns: 0, weightedWins: 0, weightedActSurvived: 0 };
          cardAgg.set(cid, entry);
        }
        entry.runs += 1;
        entry.weightedRuns += weight;
        if (isWin) {
          entry.wins += 1;
          entry.weightedWins += weight;
        }
        if (survivedAct) entry.weightedActSurvived += weight;
      }

      for (const rid of seenRelicsInRun) {
        let rEntry = relicAgg.get(rid);
        if (!rEntry) {
          rEntry = { relicId: rid, runs: 0, wins: 0, weightedRuns: 0, weightedWins: 0, weightedActSurvived: 0 };
          relicAgg.set(rid, rEntry);
        }
        rEntry.runs += 1;
        rEntry.weightedRuns += weight;
        if (isWin) {
          rEntry.wins += 1;
          rEntry.weightedWins += weight;
        }
        if (survivedAct) rEntry.weightedActSurvived += weight;
      }
    }

    if (totalRuns === 0) {
      this.solverCardWinRateCache.set(cacheKey, { atMs: now, data: null });
      return null;
    }

    const round2 = (v: number) => Math.round(v * 100) / 100;
    const baselineWr = round2((weightedTotalWins / weightedTotalRuns) * 100);
    const baselineActWr = trackActSurvival
      ? round2((weightedTotalActSurvived / weightedTotalRuns) * 100)
      : undefined;
    const cards = new Map<string, Sts2SolverCardWinRateItem>();
    for (const [cid, entry] of cardAgg.entries()) {
      const wr = round2((entry.weightedWins / entry.weightedRuns) * 100);
      const actWr = trackActSurvival ? round2((entry.weightedActSurvived / entry.weightedRuns) * 100) : undefined;
      cards.set(cid, {
        cardId: cid,
        name: entry.name,
        runs: entry.runs,
        wins: entry.wins,
        wr,
        wrDelta: round2(wr - baselineWr),
        ...(actWr !== undefined && baselineActWr !== undefined ? {
          actWr,
          actWrDelta: round2(actWr - baselineActWr),
        } : {}),
      });
    }

    const relics = new Map<string, Sts2SolverRelicWinRateItem>();
    for (const [rid, entry] of relicAgg.entries()) {
      const wr = round2((entry.weightedWins / entry.weightedRuns) * 100);
      const actWr = trackActSurvival ? round2((entry.weightedActSurvived / entry.weightedRuns) * 100) : undefined;
      relics.set(rid, {
        relicId: rid,
        runs: entry.runs,
        wins: entry.wins,
        wr,
        wrDelta: round2(wr - baselineWr),
        ...(actWr !== undefined && baselineActWr !== undefined ? {
          actWr,
          actWrDelta: round2(actWr - baselineActWr),
        } : {}),
      });
    }

    const snapshot: Sts2SolverCardWinRateSnapshot = {
      character: charKey,
      runMode: modeKey,
      ascension: asc,
      totalRuns,
      wins: totalWins,
      baselineWr,
      ...(baselineActWr !== undefined ? { baselineActWr } : {}),
      cards,
      relics,
    };
    this.solverCardWinRateCache.set(cacheKey, { atMs: now, data: snapshot });
    return snapshot;
  }
}
