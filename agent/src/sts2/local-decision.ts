/**
 * STS2 Cortico 原生局内决策引擎（Minimal Priors + 按需本地查证）。
 * 跳过 Neighbor 硬编码构筑估算与投影表，仅提供真实紧凑状态、本地历史经验及开局委托，
 * 允许模型在必要时通过 `action: "query"` 按需调取本地百科、C# 源码与战斗出牌统计。
 */
import type { Sts2AdvisorReport } from './advisor.ts';
import { sts2CardNameZh } from './card-name-index.ts';
import type { Sts2CombatSummary } from './agent-loop.ts';
import type { Sts2UsageQueryContext } from './card-usage-types.ts';
import type { Sts2ChoiceCandidate, Sts2EventFollowUp, Sts2EventFollowUpKind, Sts2PendingPotionReward, Sts2RouteDecisionContext } from './cognitive-choice.ts';
import {
  applySts2CardDictionary,
  compactSts2StateForCognitive,
  hasSts2EventCardPrediction,
  projectSts2PromptState,
  resolveSts2ChoiceReasoningEffort,
  type Sts2CardDictionary,
} from './cognitive-choice.ts';
import {
  cleanSts2CardDescription, formatSts2CardCost,
  getSts2Act, getSts2Character, getSts2Floor, getSts2GameMode, getSts2RunAscension,
  getSts2SelectedCardIndexes, isSts2CardUpgradable, isSts2DreadMode, isSts2RekindlableRelic, normalizeSts2CardId,
  resolveSts2NormalPoolInfo, translateSts2CardType,
} from './state-utils.ts';
import type { Sts2SeedAssistanceConfig, Sts2LlmSessionCacheConfig } from './config.ts';
import {
  buildSts2SessionCacheKey,
  defaultSts2SessionCache,
  resolveSts2SessionCacheConfig,
  type Sts2SessionCache,
} from './session-cache.ts';
import {
  buildLocalCrystalSphereComparison,
  buildLocalTransformComparison,
  projectLocalCrystalSphereCandidates,
} from './local-decision-comparisons.ts';
import {
  compactSts2CSharpSource,
  normalizeBuildCharacterKey,
  type Sts2BuildEntityRef,
  type Sts2BuildModule,
  type Sts2CommunityScene,
  type Sts2CommunitySignal,
  type Sts2CommunitySlice,
  type Sts2EnchantHookInfo,
  type Sts2LocalKnowledge,
} from './local-knowledge.ts';
import type { Sts2PromptCompleter, Sts2PromptMessage } from './local-model.ts';
import type {
  Sts2LocalStore,
  Sts2PendingTeachingCheck,
  Sts2RunContinuity,
  Sts2SolverCardWinRateItem,
  Sts2SolverCardWinRateSnapshot,
  Sts2WinningBuild,
} from './local-store.ts';
import {
  compactSts2CombatCard,
  isStarterOrJunkCardForPlaystyle,
  sts2PlaystyleActivityWeight,
} from './local-store.ts';
import { isShallowSts2Lesson } from './local-learning.ts';
import { isStaleStatCardFor, staleStatCardNoteFor } from './stale-stat-cards.ts';
import type { Sts2Simulation } from './sim-client.ts';
import {
  clearLocalEventNextPlan,
  clearLocalPotionFollowUp,
  consumeLocalEventNextPlan,
  consumeLocalPotionFollowUp,
  isSts2RestSmithOption,
  isSts2ShopRemovalCategory,
  readLocalEventPlanNotice,
  readLocalEventPlanProgress,
  resolvePendingLocalRelicOrderStep,
  resolvePendingLocalRestSiteStep,
  resolvePendingLocalShopStep,
  retainLocalEventPlanForEvent,
  tryStoreLocalEventNextPlan,
  tryStoreLocalPotionFollowUp,
  validateAndStoreLocalRelicOrderPlan,
  validateAndStoreLocalRestSitePlan,
  validateAndStoreLocalShopPlan,
} from './local-shop-plan.ts';
import { describeEventPlanStepKind, inferEventPlanStepKinds } from './event-plan-steps.ts';
import { isSts2EternalCard } from './routine-removal.ts';
import {
  formatSts2BossBriefs,
  resolveSts2BossBriefs,
} from './boss-briefs.ts';
import type { Sts2CardState, Sts2GameState, Sts2RelicState } from './types.ts';
import { isPlaybookRuleApplicableToState } from './playbook.ts';
import { collectSts2TacticalSkills } from './tactical-skills.ts';
import { buildSts2RestValues, hasSts2MiniatureTent } from './routine-rest.ts';
import { formatSts2RouteSummary, summarizeSts2MapShops, summarizeSts2Route } from './route-summary.ts';
import { formatSts2RoutePace } from './route-options.ts';
import { mapNodes, mapPosition, mapPositionKey, ordinaryMapChildren } from './map-traversal.ts';
import { buildSts2SceneRule, isSts2CommunityStatsEnabled, STS2_DECISION_REASON_MAX_CHARS } from './decision-scenes.ts';
import {
  buildSts2UpgradeDiffFromCard,
  buildSts2UpgradeDiffFromPreview,
  type Sts2UpgradeDiff,
} from './upgrade-diff.ts';

export interface Sts2RecentCombatRecord {
  act: number;
  floor: number;
  combatType: string;
  enemies: string[];
  hpBefore?: number;
  hpAfter?: number;
  hpLost?: number;
  netHpChange?: number;
  potionsBefore?: number;
  potionsAfter?: number;
  potionsUsed?: number;
}

export interface LocalSts2DecisionInput {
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
  conversation?: { platform: 'qq'; kind: 'group' | 'private'; external_id: string };
  usageContext?: Sts2UsageQueryContext | null;
  requestedSeed?: string;
  seedAssistance?: Sts2SeedAssistanceConfig;
  /** 奖励页满槽药水：并入同一次 card_reward 决策一起处理。 */
  pendingPotions?: Sts2PendingPotionReward[];
  defaultReasoningEffort?: 'low' | 'medium' | 'high';
  /** 重试时抬高一次输出预算：带思考链的长决策不应因单次截断直接暂停。 */
  retryBudgetBoost?: boolean;
  broadcastPersonaPrompt?: string;
  /** 本局已经向群聊播报过的经验/群友建议 ID 集合，用于避免重复播报。 */
  announcedLearningIds?: ReadonlySet<string>;
  signal?: AbortSignal;
}

export interface Sts2AppliedLearning {
  id: string;
  source: 'audience' | 'self' | 'teaching_check';
  summary: string;
  isNewAnnouncement: boolean;
  /** 若可定位到提出建议的具体群友，附带其展示昵称供播报点名。 */
  speaker?: string;
}

export interface LocalSts2DecisionDeps {
  store?: Sts2LocalStore;
  knowledge?: Sts2LocalKnowledge;
  completer: Sts2PromptCompleter;
  fetchImpl?: typeof fetch;
  /** 关闭决策期流派注入（active_builds 与 build_synergy），仅用于消融实验；不影响 character_playstyle（由 STS2_PLAYSTYLE_INJECTION_MODE 独立控制）。 */
  disableBuildInjection?: boolean;
  /** 牌风 character_playstyle 注入模式（来自部署配置 worlds.sts2.playstyleInjectionMode）；环境变量 STS2_PLAYSTYLE_INJECTION_MODE 优先。 */
  playstyleInjectionMode?: Sts2PlaystyleInjectionMode;
  /** 同幕有界多轮会话缓存配置（来自 worlds.sts2.llm.sessionCache）。 */
  sessionCache?: Sts2LlmSessionCacheConfig;
  /** 会话隔离标识（如 `${baseURL}|${model}`），防止切换模型或端点后复用旧历史。 */
  sessionScope?: string;
  /** 可选外部注入会话账本（主要用于单元测试隔离）。 */
  sessionCacheStore?: Sts2SessionCache;
}

export function isSts2BuildInjectionDisabled(deps?: Pick<LocalSts2DecisionDeps, 'disableBuildInjection'>): boolean {
  if (deps?.disableBuildInjection === true) return true;
  const raw = String(process.env.STS2_DISABLE_BUILD_INJECTION ?? '').trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

export interface LocalSts2DecisionOutcome {
  status: 'ok' | 'invalid_choice' | 'invalid_selection';
  choice: {
    index: number;
    indices?: number[];
    reason: string;
    decision_id?: string;
    follow_up?: Sts2EventFollowUp | null;
    keep_potions?: boolean;
    potion_replacements?: Array<{ potion_index: number; discard_slot: number }>;
    playbook?: string;
    broadcast?: string;
  } | null;
  appliedLearning?: Sts2AppliedLearning;
  validation_error?: string;
  /** 决策耗时与上下文体积，用于区分「模型慢」与「网络/查证慢」。 */
  telemetry?: { elapsed_ms: number; prompt_chars: number; query_rounds: number; queries?: string[] };
}

const VALID_FOLLOW_UP_KINDS = new Set<Sts2EventFollowUpKind>([
  'card_upgrade', 'card_enchant', 'card_removal', 'card_transform',
]);

/** 输出预算：thinking 的推理 token 计入 max_tokens，低档也要给结论留出空间。 */
const DECISION_OUTPUT_TOKENS = { low: 4096, medium: 6144, high: 8192 } as const;
const RETRY_BUDGET_BOOST_TOKENS = 2048;

export function decisionOutputBudget(
  effort: 'low' | 'medium' | 'high' | undefined,
  retryBoost = false,
): number {
  const base = DECISION_OUTPUT_TOKENS[effort ?? 'medium'];
  return retryBoost ? base + RETRY_BUDGET_BOOST_TOKENS : base;
}

const MULTI_SELECT_DECISIONS = new Set([
  'card_select', 'card_upgrade', 'card_removal', 'card_transform', 'card_enchant',
]);

const PLAYSTYLE_ROUTE_DECISIONS = new Set(['map_route_plan', 'rest_site']);
const PLAYSTYLE_DECISIONS = new Set([
  'card_reward', 'shop', 'event', 'neow', 'ancient',
  'boss_relic', 'treasure_relic', 'relic_select', 'card_select',
  'crystal_sphere',
  'map_route_plan', 'rest_site',
]);

/**
 * 牌风进局内决策的唤醒门槛（全部由代码确定性判定，只看当前牌库）：
 * - 牌库已持有 ≥2 张不同 core_cards 才唤醒；不再用当前候选去匹配流派，0/1 拼图不唤醒；
 * - glue（润滑件）不参与唤醒；
 * - 同时命中多条时按「牌库匹配度（matched_in_deck 数量）> 熟练度 > 胜场 > 近期活跃度」排序；
 * - 最多展示 1 条 winning_build，只给机制（engine）与失败教训（last_failure），不给候选对答案、不列购物清单。
 */

export type Sts2PlaystyleInjectionMode = 'conditional' | 'full' | 'off';

function parseSts2PlaystyleInjectionMode(raw: unknown): Sts2PlaystyleInjectionMode | undefined {
  const value = String(raw ?? '').trim().toLowerCase();
  if (!value) return undefined;
  if (value === 'full') return 'full';
  if (value === 'off' || value === 'false' || value === '0' || value === 'disabled') return 'off';
  if (value === 'conditional' || value === 'true' || value === '1' || value === 'on' || value === 'enabled') return 'conditional';
  return undefined;
}

/**
 * 读取牌风注入模式：环境变量 STS2_PLAYSTYLE_INJECTION_MODE 优先，其次部署配置
 * worlds.sts2.playstyleInjectionMode，都未设置时默认 conditional。
 */
export function getSts2PlaystyleInjectionMode(configMode?: string): Sts2PlaystyleInjectionMode {
  return parseSts2PlaystyleInjectionMode(process.env.STS2_PLAYSTYLE_INJECTION_MODE)
    ?? parseSts2PlaystyleInjectionMode(configMode)
    ?? 'conditional';
}

function normalizePlaystyleMatchToken(raw: string): string {
  return String(raw ?? '')
    .replace(/\++$/u, '')
    .replace(/[\s《》「」"'()（）:：\-—·]+/gu, '')
    .toLowerCase();
}

function collectPlaystyleDeckTokens(state: Sts2GameState): Set<string> {
  const tokens = new Set<string>();
  for (const card of state.player?.deck ?? []) {
    const name = normalizePlaystyleMatchToken(card.name ?? '');
    if (name.length >= 2) tokens.add(name);
  }
  for (const relic of state.player?.relics ?? []) {
    const name = normalizePlaystyleMatchToken(relic.name ?? '');
    if (name.length >= 2) tokens.add(name);
  }
  return tokens;
}


interface PreparedWinningBuild {
  build: Sts2WinningBuild;
  coreCards: string[];
  ownedPieces: string[];
  proficiency: number;
  lastFailure?: string;
}

function normalizePlaystyleCoreName(raw: string): string {
  return String(raw ?? '').replace(/\++$/u, '').trim();
}

/** 熟练度（0–100）：已成型对局里的胜率，losses 只含「已成型却输在 Boss」的局。 */
function buildWinningBuildProficiency(build: Pick<Sts2WinningBuild, 'wins' | 'losses'>): number {
  const wins = Math.max(0, build.wins);
  const losses = Math.max(0, build.losses ?? 0);
  if (wins + losses <= 0) return 0;
  return Math.round((wins / (wins + losses)) * 100);
}

function cardTokenInSet(card: string, tokens: ReadonlySet<string>): boolean {
  const token = normalizePlaystyleMatchToken(card);
  return token.length >= 2 && tokens.has(token);
}

/** 败因只在匹配当前幕或当前 Boss 时附带（事实型描述，不含指令文案）。 */
function matchesCurrentFailure(
  build: Pick<Sts2WinningBuild, 'last_failure' | 'last_failure_act' | 'last_failure_boss'>,
  input: LocalSts2DecisionInput,
  actBossTargets: readonly string[],
): boolean {
  const currentAct = getSts2Act(input.state);
  const normBoss = normalizePlaystyleMatchToken(build.last_failure_boss ?? '');
  const targets = actBossTargets.map(normalizePlaystyleMatchToken).filter(t => t.length >= 2);
  if (normBoss.length >= 2) {
    if (targets.some(t => t === normBoss || t.includes(normBoss) || normBoss.includes(t))) return true;
  }
  if (typeof build.last_failure_act === 'number' && currentAct !== null && build.last_failure_act === currentAct) return true;
  if (normBoss.length === 0 && !build.last_failure_act) {
    const text = normalizePlaystyleMatchToken(build.last_failure ?? '');
    if (text.length >= 2 && targets.some(t => text.includes(t))) return true;
  }
  return false;
}

/**
 * 决策期牌风构筑剪裁（牌库识别，不看候选）：
 * - 唤醒门槛：当前牌库已持有 ≥2 张不同 core_cards 才唤醒；0/1 拼图不唤醒；
 * - 排序：牌库匹配度（matched_in_deck 数量）> 熟练度 > 胜场 > 近期活跃度；
 * - 最多选出 1 条 winning_build；
 * requireMatch=false（full 模式）时跳过唤醒门槛，仅按牌库匹配度展示。
 */
function prepareDecisionWinningBuilds(opts: {
  builds: readonly Sts2WinningBuild[];
  store?: Sts2LocalStore;
  recentRunIds: readonly number[];
  deckTokens: ReadonlySet<string>;
  requireMatch: boolean;
  input: LocalSts2DecisionInput;
  actBossTargets: readonly string[];
}): PreparedWinningBuild[] {
  const prepared: PreparedWinningBuild[] = [];
  for (const build of opts.builds) {
    let coreCards: string[] = [];
    for (const raw of build.core_cards ?? []) {
      const card = normalizePlaystyleCoreName(raw);
      if (!card || isStarterOrJunkCardForPlaystyle(card) || coreCards.includes(card)) continue;
      coreCards.push(card);
    }
    if (coreCards.length === 0) continue;
    if (build.wins === 1 && opts.store && build.last_run_id) {
      // 1 胜条目的核心卡按本局真实贡献度复核，防止旧数据里的偶发牌误唤醒。
      const report = opts.store.validatePlaystyleCardContribution(build.last_run_id, coreCards);
      if (report.has_battle_detail) {
        const passedNames = new Set(report.results.filter(r => r.passed).map(r => r.card));
        coreCards = coreCards.filter(card => passedNames.has(card));
      }
    }
    if (coreCards.length === 0) continue;

    const ownedPieces = coreCards.filter(card => cardTokenInSet(card, opts.deckTokens));
    if (opts.requireMatch && ownedPieces.length < 2) continue;

    const losses = build.losses ?? 0;
    const lastFailure = losses > 0 && build.last_failure
      && matchesCurrentFailure(build, opts.input, opts.actBossTargets)
      ? build.last_failure
      : undefined;

    prepared.push({
      build: { ...build, core_cards: coreCards },
      coreCards,
      ownedPieces,
      proficiency: buildWinningBuildProficiency(build),
      ...(lastFailure ? { lastFailure } : {}),
    });
  }
  return prepared.sort((a, b) =>
    b.ownedPieces.length - a.ownedPieces.length
    || b.proficiency - a.proficiency
    || b.build.wins - a.build.wins
    || sts2PlaystyleActivityWeight(b.build.last_run_id, opts.recentRunIds)
      - sts2PlaystyleActivityWeight(a.build.last_run_id, opts.recentRunIds)
    || (b.build.last_run_id ?? 0) - (a.build.last_run_id ?? 0)).slice(0, 1);
}

const CONCISE_OUTPUT_DECISIONS = new Set([
  'potion_replace', 'treasure', 'treasure_relic', 'relic', 'relic_select', 'bundle', 'map_route',
]);

const MAX_LOCAL_QUERY_ROUNDS = 1;
const MAX_LOCAL_REPAIR_ROUNDS = 2;

const SYSTEM_INSTRUCTIONS = `你负责《杀戮尖塔2》局外核心决策，目标是在当前规则与资源约束下提高整局通关机会。
事实边界：唯一依据是当前状态、候选列表、实际战况与查证取得的版本化资料；经验、试行计划与攻略仅作先验，须按当前局势核验，不编造未给出的数值或假设未生效效果。若存在 run_request，在合法前提下优先落实玩家明确条件。
规则与上下文：必须严格遵守用户输入 JSON 中的 scene_rule 与 special_rule（约束力等同系统指令）。continuity（current_plan / playbook）与 tactical_skills 供延续参考，冲突时说明改线代价；continuity.current_plan.pivot_history 是本局主轴切换轨迹，转线时须计入沉没成本；teaching_checks 只作未验证提示；标「已失效」且不可复燃的一次性遗物不再计入效果，可复燃遗物仍按其说明与营地「添火」选项评估。

只输出单个合法 JSON 对象（禁止 Markdown 代码块与额外解释）：
1. 常规决策直接一次输出 choose；牌面、upgrade_diff、candidate_mechanics、event_source、boss_briefs 与当前场景状态已写明的信息直接决策，禁止为已暴露内容、陪跑备选或常规营地（rest_site）发 query。仅当存在面板未写明的衍生牌数值、隐藏触发边界或描述歧义且会影响最终选择时，才允许发 1 轮并行 query（最多 1 轮、每轮最多 4 项），输出：
   {"action":"query","queries":["INFLAME","source:PowerCmd"]}
   前缀：无前缀或 knowledge: 查百科/构筑；source: 查 C# 源码（类名、类名.方法名或 .cs 路径）；combat: 查本局真实出牌与贡献统计；seed: 仅指定种子败局重试时按需查预测（普通局勿用）。
2. 依据充分时输出最终选择（先写出 gap 再定 index）：
   {"action":"choose","gap":"20字以内当前头号短板（如缺直伤破1幕滑溜Boss/厚牌库缺过牌）","index":0,"reason":"120字以内简体中文核心取舍理由（精炼直给，不重复铺陈）"}
   可选字段：
   - "comparisons": 仅在多候选极其接近、需要显式权衡时才输出（最多 3 条、每条 30 字以内直陈净收益与代价）；常规明显决策或输入含 concise_output: true 时直接省略（concise_output: true 时 reason 控制在 60 字以内）。
   - "indices": 多选页（max > 1）一次选定有序序号数组（首项等于 index，可提前结束传 [-1]）；普通商店（非 blitz）、多遗物领取页（treasure_relic）与持微型帐篷的营地（rest_site 且 has_miniature_tent=true）一次规划整次顺序（商店仅末尾可放离开，营地做完即走可放 -1；商店没有真正值得买的就只给离开项，留钱去下家商店看遗物或好牌是正常选择，不必把金币花完）。
   - "follow_up": 按场景可选填后续目标（reason 必填）：{"kind":"card_upgrade|card_removal|card_transform|card_enchant","target_card_instance_id":"卡牌ID或卡名"}；事件页或水晶球（crystal_sphere）已知多组卡牌奖励时可用 {"kind":"card_reward","target_card_groups":[["卡名"],[]],"reason":"简短理由"} 预填队列（跳过传 []）。
   - "reward_follow_up": 仅 event 明确送特定药水且药水栏已满时填写 {"replace_slot":0,"potion_name":"药水名","reason":"简短理由"}（-1 表示全部不拿；送多瓶需替换多格时用 "replace_slots":[1,0]，其余同名药水自动跳过）。
   - "playbook": 核心构筑成型、转折或跨幕/隔 8–10 层时，覆写 1 句（90字以内）「核心：xxx｜短板：xxx｜警惕：xxx」。
   - "applied_learning_id": 仅当 playbook_rules、entity_notes、reference_experiences 或 teaching_checks 的触发前提与策略都真实匹配当前局面、且本次确实照此执行时才填其精确 id；只是沾了同名卡牌/遗物/事件、触发前提不成立（如规则针对给钱/一次性组件而当下全是持续效果件）、实际选择相反、或仅依据公开规则操作，一律省略。
   - "broadcast": 直播时可选 1 句自然短句（80字以内，不含内部编号），只聊当下操作与反应；禁编造未确认的跨牌/遗物叠加数值，撞上 winning_build/last_failure 时可自然带出一句个人反应。`;

/**
 * 假商人（商人？？？）专项说明。游戏侧 `FakeMerchant.FoulPotionThrown` 的真实后果：
 * 不换金币，立刻进入战斗；胜利给「假商人的地毯」+ 货架上所有尚未购买的遗物；战败即本局结束。
 * 只在「商店决策 + 假商人房间 + 尚未开战」时注入，避免污染其它决策的提示词。
 */
export const STS2_FAKE_MERCHANT_RULES = `【假商人（商人？？？）专项】
候选里出现「向商人投掷污浊药水并触发战斗」时，游戏已判定此刻可以投掷：它不兑换金币，而是立即进入战斗。
胜利可得：事件专属遗物「假商人的地毯」，以及货架上所有尚未购买的遗物；战败即本局结束。
权衡：先按当前生命、牌组强度与该幕敌人强度估算这一战能否低损通过，再与「直接离开、留着金币与药水」比较；只有收益明显高于战斗代价时才投掷。投掷不可撤销，之后也不能再向该商人兑换金币。`;

/** 牌组或本页候选里真的出现灾厄牌时，才补「阈值即死」判据，避免每页都付这份提示词成本。 */
function hasSts2DoomContext(state: Sts2GameState, candidates?: Sts2ChoiceCandidate[]): boolean {
  const texts: string[] = [];
  for (const card of state.player?.deck ?? []) texts.push(card.name ?? '', card.description ?? '');
  for (const card of state.card_reward?.cards ?? []) texts.push(card.name ?? '', card.description ?? '');
  for (const candidate of candidates ?? []) texts.push(candidate.label);
  return texts.some(text => text.includes('灾厄'));
}

/** 组装一次局外决策的系统提示词：默认包含场景判据供外部或测试查看；传 omitDynamicRules 时只输出静态可缓存前缀。 */
export function buildLocalDecisionInstructions(input: {
  decision: string;
  state: Sts2GameState;
  broadcastPersonaPrompt?: string;
  omitDynamicRules?: boolean;
}): string {
  const persona = input.broadcastPersonaPrompt?.trim();
  if (input.omitDynamicRules) {
    return [
      SYSTEM_INSTRUCTIONS,
      persona ? `【broadcast 口吻补充（仅约束可选 broadcast 字段，不影响游戏决策）】\n${persona}` : '',
    ].filter(Boolean).join('\n\n');
  }
  const fakeMerchant = input.decision === 'shop'
    && input.state.state_type === 'fake_merchant'
    && input.state.fake_merchant?.started_fight !== true;
  return [
    SYSTEM_INSTRUCTIONS,
    buildSts2SceneRule(input.decision, {
      act: getSts2Act(input.state),
      hasDoomContext: hasSts2DoomContext(input.state),
      includeCommunityStats: isSts2CommunityStatsEnabled(),
    }) ?? '',
    fakeMerchant ? STS2_FAKE_MERCHANT_RULES : '',
    persona ? `【broadcast 口吻补充（仅约束可选 broadcast 字段，不影响游戏决策）】\n${persona}` : '',
  ].filter(Boolean).join('\n\n');
}

/** 决策理由入库上限：逐候选比较与结论一起保留，供后续决策与经验沉淀回读。 */
const COMPARISON_LINE_MAX_CHARS = 120;
const MAX_COMPARISON_LINES = 6;

function clampText(raw: string, max: number): string {
  const cleaned = raw.replace(/\s+/gu, ' ').trim();
  const chars = Array.from(cleaned);
  if (chars.length <= max) return cleaned;
  return `${chars.slice(0, Math.max(0, max - 1)).join('')}…`;
}

function clampWireReason(raw: string): string {
  return clampText(raw, STS2_DECISION_REASON_MAX_CHARS);
}

/**
 * 提取开局委托中的真实局内玩法约束：去掉群聊外壳与纯开局口令/催促问句，
 * 避免原始群友昵称和“你恐惧愚者呢”这类开局消息在整局每层被反复当成实时提问回复。
 */
export function projectSts2RunRequestForPrompt(raw: Record<string, unknown> | null | undefined): string | null {
  if (!raw) return null;
  const source = typeof raw.authored_text === 'string' && raw.authored_text.trim()
    ? raw.authored_text
    : typeof raw.text === 'string'
      ? raw.text
      : '';
  if (!source.trim()) return null;
  const cleaned = source
    .replace(/^#\S+\s*\[(?:群|私聊)[^\]]*\]\s*[^:\n]{1,60}:\s*/u, '')
    .replace(/@[^\s(（]+(?:\(你\))?\s*/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!cleaned) return null;
  const residual = cleaned
    .replace(/种子\s*[A-Za-z0-9_-]+/giu, ' ')
    .replace(/a\d+|进阶\d*|恐惧|极速|标准|普通|直播|自主|solo|stream/giu, ' ')
    .replace(/铁甲战士|铁甲|战士|红爹|静默猎手|猎手|绿皮|故障机器人|机器人|机煲|鸡煲|亡灵契约师|亡灵|骨妹|储君|王子|愚者/gu, ' ')
    .replace(/开|来|打|玩|播|接管|继续|再开|重开|你|帮我|给我|一把|一局|把|局|个新局/gu, ' ')
    .replace(/[呢吗吧啊呀哦了的？?!！。，,\s]/gu, '');
  if (Array.from(residual).length < 2) return null;
  return cleaned.slice(0, 200);
}

/** 组合数：只用于首回合上手率的精确超几何计算，牌组规模下不会溢出。 */
function chooseCount(n: number, k: number): number {
  if (k < 0 || k > n) return 0;
  let result = 1;
  for (let i = 1; i <= k; i += 1) result = (result * (n - k + i)) / i;
  return result;
}

/** 首回合（前 5 张）至少抽到 1 张该卡的概率：1 - C(N-5,k)/C(N,k)。 */
export function sts2OpeningHandRate(deckSize: number, copies: number): number {
  if (!Number.isFinite(deckSize) || deckSize <= 0) return 0;
  const n = Math.floor(deckSize), k = Math.max(0, Math.floor(copies));
  if (k <= 0) return 0;
  if (n <= 5 || k > n) return 1;
  return 1 - chooseCount(n - 5, k) / chooseCount(n, k);
}

/** 抓入前后的首回合上手率变化，按百分点取整；字段名在场景规则里标注为「首回合上手率」。 */
export function formatSts2OpeningHandRate(deckSize: number, copies: number): string {
  const before = Math.round(sts2OpeningHandRate(deckSize, copies) * 100);
  const after = Math.round(sts2OpeningHandRate(deckSize + 1, copies + 1) * 100);
  return `${before}→${after}%`;
}

export interface Sts2EventEconomy {
  /** 仅在明确扣血 ≥ 当前生命、或扣上限 ≥ 最大生命时输出。 */
  lethal?: true;
  net_hp?: number;
  net_gold?: number;
}

/** 事件文本出现这些词就说明数值不唯一，整条省略，不猜区间。 */
const EVENT_AMBIGUITY = /随机|可能|之一|或/u;

function collectNumbers(pattern: RegExp, text: string): number[] {
  const values: number[] = [];
  for (const match of text.matchAll(new RegExp(pattern.source, `${pattern.flags}g`))) {
    const value = Number(match[1]);
    if (Number.isFinite(value)) values.push(value);
  }
  return [...new Set(values)];
}

/**
 * 事件选项的确定性生命/金币净变化。只认明确写出的固定数值：
 * 同类出现多个不同数值、出现随机/可选措辞或百分比上限与固定上限并存时整条省略。
 */
export function describeSts2EventEconomy(
  text: string | undefined,
  hp: number,
  maxHp: number,
): Sts2EventEconomy | undefined {
  const raw = String(text ?? '').replace(/\s+/gu, '');
  if (!raw || EVENT_AMBIGUITY.test(raw)) return undefined;
  if (!Number.isFinite(hp) || !Number.isFinite(maxHp) || maxHp <= 0) return undefined;

  const hpLoss = collectNumbers(/(?:失去|减少)(\d+)点?生命(?:值)?/u, raw);
  const hpGain = collectNumbers(/(?:回复|恢复)(\d+)点?生命(?:值)?/u, raw);
  const goldGain = collectNumbers(/获得(\d+)(?:枚)?金币/u, raw);
  const goldLoss = collectNumbers(/(?:失去|支付|消耗)(\d+)(?:枚)?金币/u, raw);
  const maxPercent = collectNumbers(/(?:失去|减少|降低)最大生命值的?(\d+)%/u, raw);
  const maxFlat = collectNumbers(/(?:失去|减少|降低)(\d+)点?最大生命值/u, raw);

  // 同类多个不同取值、或百分比与固定上限并存时，净变化不唯一。
  for (const list of [hpLoss, hpGain, goldGain, goldLoss, maxPercent, maxFlat]) {
    if (list.length > 1) return undefined;
  }
  if (maxPercent.length && maxFlat.length) return undefined;

  const maxHpLoss = maxPercent.length ? Math.floor((maxHp * maxPercent[0]) / 100) : maxFlat[0];
  const hpDelta = (hpGain[0] ?? 0) - (hpLoss[0] ?? 0) - (maxHpLoss ?? 0);
  const goldDelta = (goldGain[0] ?? 0) - (goldLoss[0] ?? 0);

  const economy: Sts2EventEconomy = {};
  if ((hpLoss[0] ?? 0) >= hp || (maxHpLoss ?? 0) >= maxHp) economy.lethal = true;
  if (hpDelta !== 0) economy.net_hp = hpDelta;
  if (goldDelta !== 0) economy.net_gold = goldDelta;
  return Object.keys(economy).length ? economy : undefined;
}

/**
 * 逐候选比较：接受字符串数组、{index|target, note|text|verdict} 数组，或序号到说明的对象。
 * 缺失或结构不符时返回 undefined，不触发格式自修。
 */
export function normalizeSts2Comparisons(raw: unknown): string[] | undefined {
  const rows: string[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string') {
        if (item.trim()) rows.push(clampText(item, COMPARISON_LINE_MAX_CHARS));
        continue;
      }
      if (!item || typeof item !== 'object') continue;
      const row = item as Record<string, unknown>;
      const target = row.index ?? row.target ?? row.candidate ?? row.option;
      const note = row.note ?? row.text ?? row.verdict ?? row.compare ?? row.reason;
      if (typeof note !== 'string' || !note.trim()) continue;
      const prefix = target === undefined || target === null ? '' : `${String(target)} `;
      rows.push(clampText(`${prefix}${note}`, COMPARISON_LINE_MAX_CHARS));
    }
  } else if (raw && typeof raw === 'object') {
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof value !== 'string' || !value.trim()) continue;
      rows.push(clampText(`${key} ${value}`, COMPARISON_LINE_MAX_CHARS));
    }
  }
  return rows.length ? rows.slice(0, MAX_COMPARISON_LINES) : undefined;
}

/** 结论与比较共用同一个入库预算：优先完整保留结论，剩余预算按条填入比较段。 */
function composeReason(conclusion: string, comparisons?: string[]): string {
  const tail = clampText(conclusion, STS2_DECISION_REASON_MAX_CHARS);
  if (!comparisons?.length) return tail;
  const tailWithPrefix = `结论：${tail}`;
  const remaining = STS2_DECISION_REASON_MAX_CHARS - Array.from(tailWithPrefix).length;
  // 留给“比较：…。”的开销至少需要能放下一条有效比较
  const kept: string[] = [];
  let used = Array.from('比较：。').length;
  for (const row of comparisons) {
    const sep = kept.length ? 1 : 0;
    const len = Array.from(row).length;
    if (used + sep + len > remaining) break;
    kept.push(row);
    used += sep + len;
  }
  if (!kept.length) return tail;
  return `比较：${kept.join('；')}。${tailWithPrefix}`;
}

function parseJsonObject(raw: string): Record<string, unknown> {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/iu, '').replace(/\s*```$/u, '').trim();
  const val = JSON.parse(cleaned);
  if (!val || typeof val !== 'object' || Array.isArray(val)) {
    throw new Error('回复不是 JSON 对象');
  }
  return val as Record<string, unknown>;
}

function collectActBossTargets(input: LocalSts2DecisionInput): { bossIds: string[]; bossNames: string[] } {
  const bossIds: string[] = [];
  const bossNames: string[] = [];
  const pushId = (v: unknown) => {
    if (typeof v === 'string' && v.trim()) bossIds.push(v.trim());
  };
  const pushName = (v: unknown) => {
    if (typeof v === 'string' && v.trim()) bossNames.push(v.trim());
  };
  for (const b of input.actBosses ?? []) {
    pushId(b.id);
    pushName(b.name);
  }
  const mapAny = input.state.map as { boss?: { id?: string; name?: string }; bosses?: Array<{ id?: string; name?: string }> } | undefined;
  pushId(mapAny?.boss?.id);
  pushName(mapAny?.boss?.name);
  for (const b of mapAny?.bosses ?? []) {
    pushId(b?.id);
    pushName(b?.name);
  }
  const runAny = input.state.run as { boss?: string; boss_name?: string; dominion?: { id?: string; name?: string } } | undefined;
  pushName(runAny?.boss);
  pushName(runAny?.boss_name);
  pushId(runAny?.dominion?.id);
  pushName(runAny?.dominion?.name);
  const encAny = input.state.encounter_progress as { boss?: string } | undefined;
  pushName(encAny?.boss);
  return { bossIds: [...new Set(bossIds)], bossNames: [...new Set(bossNames)] };
}

/**
 * 选牌与商店页的当前幕底 Boss：只下发名字与幕次。
 * 这两类页面拿不到 `state.map`（实测 2420/2420 与 1138/1138 条无 map 键），
 * 靠 world.ts 缓存的 `currentActBoss` 透传；不下发机制简报，避免每页重复 200+ 字。
 */
function buildActBossSummary(input: LocalSts2DecisionInput): { act: number; names: string[] } | undefined {
  if (input.decision !== 'card_reward' && input.decision !== 'shop' && input.decision !== 'rest_site') return undefined;
  const { bossNames } = collectActBossTargets(input);
  const names = [...new Set(bossNames.map(name => name.trim()).filter(Boolean))].slice(0, 2);
  if (!names.length) return undefined;
  return { act: getSts2Act(input.state), names };
}

function isRestSiteNearBoss(input: LocalSts2DecisionInput): boolean {
  if (input.decision !== 'rest_site') return false;
  const remaining = input.routeContext?.remainingNodeTypes;
  if (Array.isArray(remaining) && remaining.length > 0) {
    const restCountAfter = remaining.slice(1).filter(t => /rest|campfire/iu.test(t)).length;
    if (restCountAfter === 0) return true;
    const bossIdx = remaining.findIndex(t => /boss/iu.test(t));
    if (bossIdx >= 0 && bossIdx <= 2) return true;
  }
  const act = getSts2Act(input.state) ?? 1;
  const floor = getSts2Floor(input.state) ?? 0;
  return (act === 1 && floor >= 13) || (act === 2 && floor >= 29) || (act === 3 && floor >= 44);
}

/**
 * 机制词条的匹配文本分组：
 * - primary：当前决策焦点（候选、事件选项/预测、选牌目标与待施加附魔、临近首领营地的首领）；
 * - background：手牌、牌组与随身遗物，避免背景牌挤掉当前选项焦点。
 */
function collectMechanicMatchGroups(input: LocalSts2DecisionInput): { primary: string[]; background: string[] } {
  const primary: string[] = [];
  const background: string[] = [];
  if (isRestSiteNearBoss(input) || input.decision === 'map_route_plan') {
    const { bossIds, bossNames } = collectActBossTargets(input);
    primary.push(...bossIds, ...bossNames);
  }
  for (const candidate of input.candidates) {
    primary.push(candidate.label);
    if (candidate.description) primary.push(candidate.description);
  }
  const selection = input.state.card_select;
  if (selection) {
    primary.push(
      selection.prompt ?? '',
      selection.enchant_id ?? '',
      selection.enchant_truth_source ?? '',
      selection.selection_screen_identity ?? '',
    );
    const enchantmentId = selection.enchantment_state?.Id;
    if (typeof enchantmentId === 'string') primary.push(enchantmentId);
    for (const card of selection.cards ?? []) primary.push(card.id ?? '', card.name ?? '', card.description ?? '');
  }
  if (input.state.event) {
    primary.push(input.state.event.event_id ?? '', input.state.event.event_name ?? '');
  }
  for (const option of input.state.event?.options ?? []) {
    primary.push(option.title ?? '', option.description ?? '', option.text ?? '');
    const predicted = option.predicted;
    if (typeof predicted === 'string') primary.push(predicted);
    else if (Array.isArray(predicted)) primary.push(...predicted.filter((item): item is string => typeof item === 'string'));
  }
  for (const card of input.state.player?.hand ?? []) {
    background.push(card.name ?? '', card.description ?? '');
  }
  for (const card of input.state.player?.deck ?? []) {
    background.push(card.id ?? '', card.name ?? '');
    for (const ench of card.enchantments ?? []) {
      if (typeof ench === 'string') {
        background.push(ench);
      } else if (ench && typeof ench === 'object') {
        background.push(String(ench.id ?? ''), String(ench.localized_name ?? ''));
      }
    }
  }
  for (const relic of input.state.player?.relics ?? []) {
    background.push(relic.name ?? '', relic.id ?? '', relic.description ?? '');
  }
  return {
    primary: primary.filter(text => text.trim().length > 0),
    background: background.filter(text => text.trim().length > 0),
  };
}

/** 从 `card_select` 状态与候选动作中提取附魔 ID。 */
function resolveSelectionEnchantId(
  state: Sts2GameState,
  candidates: readonly Sts2ChoiceCandidate[],
): string {
  const selection = state.card_select;
  if (!selection) return '';
  const actionEnchantId = [
    ...(Array.isArray((selection as { actions?: unknown[] }).actions)
      ? (selection as { actions: Array<Record<string, unknown>> }).actions
      : []),
    ...candidates.flatMap(c =>
      Array.isArray(c.actions) ? (c.actions as unknown as Array<Record<string, unknown>>) : []),
  ]
    .map(a => a?.EnchantId ?? a?.enchant_id)
    .find((v): v is string => typeof v === 'string' && v.trim().length > 0);
  const raw = selection.enchant_id ?? selection.enchantment_state?.Id ?? actionEnchantId;
  return typeof raw === 'string' ? raw.trim() : '';
}

/**
 * 附魔选牌页按 `enchant_id` 直接取该附魔的源码 Hook 语义，自动带进当次上下文；
 * 事件页（如《自助指南》）及选牌/商店/遗物候选若涉及附魔或给附魔的遗物，同样自动推送 Hook 语义。
 */
function collectEnchantSemantics(
  input: LocalSts2DecisionInput,
  knowledge?: Sts2LocalKnowledge,
  candidatesForEntities?: Sts2ChoiceCandidate[],
): string[] {
  if (input.state.card_select) {
    const enchantId = resolveSelectionEnchantId(input.state, candidatesForEntities ?? input.candidates);
    if (enchantId) return knowledge?.describeEnchantSemantics?.(enchantId) ?? [];
  }
  if (input.decision === 'event') {
    const texts = [
      ...input.candidates.map(c => c.label),
      ...(input.state.event?.options ?? []).map(o => `${o.title ?? ''} ${o.description ?? ''}`.trim()),
    ].filter(t => /附魔|enchant/iu.test(t));
    if (texts.length) {
      return knowledge?.describeMentionedEnchantSemantics?.(texts) ?? [];
    }
  }
  if (
    ['card_reward', 'shop', 'treasure_relic', 'boss_relic', 'relic_select', 'relic_reward'].includes(input.decision)
    && knowledge?.describeEntityEnchantSemantics
  ) {
    const cands = candidatesForEntities ?? input.candidates;
    const relicIds: string[] = [];
    const cardIds: string[] = [];
    const enchantIds: string[] = [];
    const texts: string[] = [];

    for (const c of cands) {
      if (c.index < 0) continue;
      for (const cid of c.cardIds ?? []) cardIds.push(cid);
      const relicInfo = resolveCandidateRelicInfo(input.decision, input.state, c);
      if (relicInfo?.relicId) relicIds.push(relicInfo.relicId);
      const combined = `${c.label ?? ''} ${c.description ?? ''}`.trim();
      if (/附魔|enchant/iu.test(combined)) texts.push(combined);
    }
    for (const rc of input.state.card_reward?.cards ?? []) {
      if (rc.id) cardIds.push(rc.id);
      const ench = (rc as { enchantment?: { id?: string; Id?: string; name?: string } }).enchantment;
      const eid = ench?.id ?? ench?.Id;
      if (typeof eid === 'string' && eid.trim()) enchantIds.push(eid.trim());
      if (typeof ench?.name === 'string' && ench.name.trim()) texts.push(`附魔 ${ench.name.trim()}`);
    }
    if (relicIds.length || cardIds.length || enchantIds.length || texts.length) {
      return knowledge.describeEntityEnchantSemantics({ relicIds, cardIds, enchantIds, texts });
    }
  }
  return [];
}

/** 为选牌奖励、商店及遗物决策收集候选实体源码机制（能力牌、打出条件受限牌、复杂稀有牌与候选遗物）。 */
function collectCandidateMechanics(
  input: LocalSts2DecisionInput,
  effectiveCandidates: Sts2ChoiceCandidate[],
  knowledge?: Sts2LocalKnowledge,
): string | undefined {
  if (!knowledge?.getCandidateMechanicContext) return undefined;
  if (input.decision === 'crystal_sphere') {
    const sphereCards = input.state.crystal_sphere?.sequence_prediction?.cards ?? [];
    if (!sphereCards.length) return undefined;
    // 水晶球候选牌较多，按 稀有/能力 > 罕见 > 其他 排序去重，避免白卡占满 3400 字符上限。
    const priority = (card: { rarity?: string; type?: string }) => {
      const rare = /^Rare$/iu.test(String(card.rarity ?? ''));
      const power = /^Power$/iu.test(String(card.type ?? ''));
      const uncommon = /^Uncommon$/iu.test(String(card.rarity ?? ''));
      if (rare || power) return 0;
      if (uncommon) return 1;
      return 2;
    };
    const sorted = [...sphereCards].sort((a, b) => priority(a) - priority(b));
    const cardIds: string[] = [];
    const seen = new Set<string>();
    for (const card of sorted) {
      const id = String(card.id ?? '').trim();
      if (!id) continue;
      const key = id.toUpperCase();
      if (seen.has(key)) continue;
      seen.add(key);
      cardIds.push(id);
    }
    return cardIds.length ? knowledge.getCandidateMechanicContext({ cardIds, maxChars: 3400 }) : undefined;
  }
  if (input.decision === 'card_upgrade' || input.decision === 'rest_site') {
    const rawCards = input.decision === 'card_upgrade'
      ? (input.state.card_select?.cards ?? [])
      : (input.state.player?.deck ?? []).filter(card => {
          if (!isSts2CardUpgradable(card)) return false;
          const baseName = String(card.name ?? '').replace(/\++$/u, '').trim();
          const cardType = String(card.type ?? '');
          if (/^(?:Curse|Status)$/iu.test(cardType)) return false;
          if (/^(?:打击|防御|strike|defend|进阶之灾|呼唤|凋萎)$/iu.test(baseName)) return false;
          return true;
        });
    if (!rawCards.length) return undefined;
    const priority = (card: { rarity?: string; type?: string }) => {
      const rare = /^Rare$/iu.test(String(card.rarity ?? ''));
      const power = /^Power$/iu.test(String(card.type ?? ''));
      const uncommon = /^Uncommon$/iu.test(String(card.rarity ?? ''));
      if (rare || power) return 0;
      if (uncommon) return 1;
      return 2;
    };
    const sorted = [...rawCards].sort((a, b) => priority(a) - priority(b));
    const cardIds: string[] = [];
    const seen = new Set<string>();
    for (const card of sorted) {
      const id = String(card.id ?? '').trim();
      if (!id) continue;
      const key = id.toUpperCase();
      if (seen.has(key)) continue;
      seen.add(key);
      cardIds.push(id);
    }
    return cardIds.length ? knowledge.getCandidateMechanicContext({ cardIds, maxChars: 2400 }) : undefined;
  }
  const isCardOffer = input.decision === 'card_reward' || input.decision === 'shop';
  const isRelicOffer = input.decision === 'shop' || RELIC_ONLY_DECISIONS.has(input.decision);
  const isEventOffer = input.decision === 'event' || input.decision === 'neow';
  if (!isCardOffer && !isRelicOffer && !isEventOffer) return undefined;

  const cardIds: string[] = [];
  const relicIds: string[] = [];
  const relicNames: string[] = [];
  if (isEventOffer && input.state.event) {
    const ev = input.state.event;
    const isAncient = ev.is_ancient === true || input.decision === 'neow';
    const ancientDirectRelicIds = new Set<string>();
    const collectPredObj = (obj: Record<string, unknown>) => {
      for (const key of ['card_id', 'cardId', 'id']) {
        if (typeof obj[key] === 'string' && !obj.relic_id && (key !== 'id' || typeof obj.type === 'string' || typeof obj.cost === 'number')) {
          cardIds.push(obj[key] as string);
        }
      }
      for (const key of ['relic_id', 'relicId', 'RelicId']) {
        if (typeof obj[key] === 'string') relicIds.push(obj[key] as string);
      }
      for (const key of ['relic_name', 'relicName', 'RelicName']) {
        if (typeof obj[key] === 'string' && obj[key].trim()) relicNames.push(obj[key] as string);
      }
      for (const listKey of ['Cards', 'cards']) {
        if (Array.isArray(obj[listKey])) {
          for (const item of obj[listKey] as Array<Record<string, unknown>>) {
            if (item && typeof item === 'object' && typeof item.id === 'string') cardIds.push(item.id);
          }
        }
      }
      for (const listKey of ['Relics', 'relics']) {
        if (Array.isArray(obj[listKey])) {
          for (const item of obj[listKey] as Array<Record<string, unknown>>) {
            if (typeof item === 'string') relicIds.push(item);
            else if (item && typeof item === 'object') {
              if (typeof item.id === 'string') relicIds.push(item.id);
              else if (typeof item.name === 'string') relicNames.push(item.name);
            }
          }
        }
      }
      for (const singleKey of ['Card', 'card']) {
        const single = obj[singleKey] as Record<string, unknown> | undefined;
        if (single && typeof single === 'object' && typeof single.id === 'string') cardIds.push(single.id);
      }
      for (const singleKey of ['Relic', 'relic']) {
        const single = obj[singleKey] as Record<string, unknown> | undefined;
        if (single && typeof single === 'object') {
          if (typeof single.id === 'string') relicIds.push(single.id);
          else if (typeof single.name === 'string') relicNames.push(single.name);
        }
      }
    };
    for (const opt of ev.options ?? []) {
      const extra = opt as unknown as Record<string, unknown>;
      const directRelicId = typeof extra.relic_id === 'string'
        ? extra.relic_id
        : (extra.relic && typeof (extra.relic as { id?: unknown }).id === 'string' ? (extra.relic as { id: string }).id : undefined);
      if (directRelicId) {
        // 先古事件的直属选项遗物已由 event_source 展开，这里仅补充非先古事件直属遗物
        if (isAncient) ancientDirectRelicIds.add(directRelicId.trim().replace(/^RELIC[.:]/iu, '').toUpperCase());
        else relicIds.push(directRelicId);
      }
      if (typeof extra.card_id === 'string') cardIds.push(extra.card_id);
      if (typeof extra.cardId === 'string') cardIds.push(extra.cardId);
      if (Array.isArray(extra.predicted_structured)) {
        for (const p of extra.predicted_structured) {
          if (p && typeof p === 'object') collectPredObj(p as Record<string, unknown>);
        }
      }
      if (Array.isArray(extra.follow_up_predictions)) {
        for (const p of extra.follow_up_predictions) {
          if (p && typeof p === 'object') collectPredObj(p as Record<string, unknown>);
        }
      }
      if (extra.ancient_prediction) {
        const list = Array.isArray(extra.ancient_prediction) ? extra.ancient_prediction : [extra.ancient_prediction];
        for (const p of list) {
          if (p && typeof p === 'object') collectPredObj(p as Record<string, unknown>);
        }
      }
    }
    if (Array.isArray(ev.ancient_prediction)) {
      for (const p of ev.ancient_prediction) {
        if (p && typeof p === 'object') collectPredObj(p as Record<string, unknown>);
      }
    }
    if (ancientDirectRelicIds.size > 0) {
      for (let i = relicIds.length - 1; i >= 0; i -= 1) {
        const norm = relicIds[i]!.trim().replace(/^RELIC[.:]/iu, '').toUpperCase();
        if (ancientDirectRelicIds.has(norm)) relicIds.splice(i, 1);
      }
    }
  }
  for (const c of effectiveCandidates) {
    if (c.index < 0) continue;
    if (isCardOffer) {
      const isRelicOrPotion = /[（(](?:relic|potion|removal|remove|service)[，,）)]/iu.test(c.label);
      if (!isRelicOrPotion) {
        for (const cid of c.cardIds ?? []) cardIds.push(cid);
      }
      if (input.decision === 'card_reward') {
        const rc = input.state.card_reward?.cards?.[c.index]
          ?? input.state.card_reward?.cards?.find(item => item.index === c.index);
        if (rc?.id) cardIds.push(rc.id);
      }
    }
    if (isRelicOffer) {
      const relicInfo = resolveCandidateRelicInfo(input.decision, input.state, c);
      if (relicInfo?.relicId) relicIds.push(relicInfo.relicId);
      else if (relicInfo?.name) relicNames.push(relicInfo.name);
    }
  }
  if (!cardIds.length && !relicIds.length && !relicNames.length) return undefined;
  const maxChars = input.decision === 'shop' ? 3400 : input.decision === 'card_reward' ? 2800 : 3200;
  return knowledge.getCandidateMechanicContext({ cardIds, relicIds, relicNames, maxChars });
}

/** 根据当前局面自动补充容易与直觉冲突的底层机制事实（瓦皮承伤结算时机、自动回手与拉伸等）。 */
function collectContextMechanicNotes(
  input: LocalSts2DecisionInput,
  knowledge?: Sts2LocalKnowledge,
): string[] {
  const notes: string[] = [];
  const hasWuppyRelic = (input.state.player?.relics ?? []).some(
    r => String(r.id || '').toUpperCase() === 'WUPPY' || String(r.name || '').includes('瓦皮'),
  );
  const mentionsWuppyInChoiceOrEvent = input.candidates.some(c => /瓦皮|wuppy/iu.test(c.label))
    || String(input.state.event?.event_id || '').toUpperCase().includes('WUPPY')
    || String(input.state.event?.event_name || input.state.event?.name || '').includes('瓦皮')
    || (input.state.event?.options ?? []).some(o => `${o.title ?? ''}${o.description ?? ''}`.includes('瓦皮'));

  if ((hasWuppyRelic && input.decision === 'rest_site') || mentionsWuppyInChoiceOrEvent) {
    notes.push(
      '【瓦皮机制纠偏（源自 WuppysLoyaltyPower.ModifyPreBlockDamageTarget）】瓦皮吸收攻击伤害的判定发生在玩家自身格挡结算之前，玩家打出的任何格挡都无法保护瓦皮，敌人攻击会直接按全额实打实扣减瓦皮血量；且瓦皮完全无法抵挡《呼唤》《凋萎》《腐朽》等非攻击掉血。因此 1 点瓦皮血量的实际生存价值显著低于 1 点玩家本体生命（本体生命能享受格挡、虚弱和减伤遗物保护）。营地比较「回复瓦皮」与「休息（回本体血）」或「锻造」时，绝不能按 30 > 22 的表面数字对比，整体优先给自己「休息」回血或「锻造」核心牌；仅当本体血线已很充裕且无急需强化的核心牌时才考虑回复瓦皮。',
    );
  }
  if (input.decision === 'rest_site') {
    const hasKindle = (input.state.rest_site?.options ?? []).some(
      option => String(option.id ?? '').trim().toUpperCase() === 'KINDLE',
    );
    if (hasKindle) {
      const candle = (input.state.player?.relics ?? []).find(relic => isSts2RekindlableRelic(relic));
      const desc = String(candle?.description ?? '');
      // 遗物原文已完整说明回费、消耗与复燃时不再重复；仅描述缺失关键机制时补一条极简提示。
      const descExplains = /回合开始|每回合/u.test(desc)
        && /能量|energy/iu.test(desc)
        && /(?:战斗|充能)/u.test(desc)
        && /添火|休息处|营地|复燃/u.test(desc);
      if (!descExplains) {
        notes.push('【添火机制】为南瓜蜡烛添加5层充能：每层使后续每场战斗每回合+1能量，每场战斗结束消耗1层；充能耗尽后遗物失效，仍可在营地再次添火复燃。');
      }
    }
  }
  // 词条文件里的机制纠偏：焦点选项优先于手牌/牌组/遗物背景，未命中不占提示词。
  const matchGroups = collectMechanicMatchGroups(input);
  notes.push(...(knowledge?.selectMechanicNotes(
    [...matchGroups.primary, ...matchGroups.background],
    matchGroups.primary,
  ) ?? []));
  return notes;
}

/** 从候选标签中提取完整实体名（保留名称内部空格，如「哇 触碰+」；仅在括号、冒号或破折号处截断）。 */
function extractCandidateHeadName(label: string): string {
  return String(label ?? '')
    .split(/[（(：:]|\s+[-–—]\s+/u)[0]
    .trim();
}

/** 为商店（含假商人）卡牌候选补齐 cardIds、费用/星耗与清理后的效果描述。 */
function enrichShopCardCandidates(
  state: Sts2GameState,
  candidates: Sts2ChoiceCandidate[],
): Sts2ChoiceCandidate[] {
  const shop = state.state_type === 'fake_merchant' ? state.fake_merchant?.shop : state.shop;
  if (!shop) return candidates;
  type ShopCardInfo = {
    cardId?: string;
    name: string;
    price?: number;
    cost?: unknown;
    starCost?: unknown;
    type?: unknown;
    description?: unknown;
  };
  const pool: ShopCardInfo[] = [];
  for (const item of shop.items ?? []) {
    if (item.category !== 'card') continue;
    const name = String(item.card_name ?? item.name ?? '').trim();
    if (!name) continue;
    pool.push({
      cardId: item.card_id,
      name,
      price: item.price,
      cost: item.card_cost,
      starCost: item.card_star_cost,
      type: item.card_type,
      description: item.card_description ?? item.description,
    });
  }
  for (const item of shop.cards ?? []) {
    const name = String(item.card?.name ?? item.name ?? '').trim();
    if (!name) continue;
    pool.push({
      cardId: item.card?.id,
      name,
      price: item.cost,
      cost: item.card?.cost,
      starCost: item.card?.star_cost,
      type: item.card?.type,
      description: item.card?.description,
    });
  }
  type ShopRelicPotionInfo = {
    name: string;
    price?: number;
    description?: unknown;
  };
  const relicPool: ShopRelicPotionInfo[] = [];
  const potionPool: ShopRelicPotionInfo[] = [];
  for (const item of shop.items ?? []) {
    if (item.category === 'relic') {
      const name = String(item.relic_name ?? item.name ?? '').trim();
      if (name) relicPool.push({ name, price: item.price, description: item.relic_description ?? item.description });
    } else if (item.category === 'potion') {
      const name = String(item.potion_name ?? item.name ?? '').trim();
      if (name) potionPool.push({ name, price: item.price, description: item.potion_description ?? item.description });
    }
  }
  for (const r of shop.relics ?? []) {
    const name = String(r.relic?.name ?? r.name ?? '').trim();
    if (name) relicPool.push({ name, price: r.cost, description: r.relic?.description });
  }
  for (const p of shop.potions ?? []) {
    const name = String(p.potion?.name ?? p.name ?? '').trim();
    if (name) potionPool.push({ name, price: p.cost, description: p.potion?.description });
  }
  if (!pool.length && !relicPool.length && !potionPool.length) return candidates;

  const appendShopDesc = (c: Sts2ChoiceCandidate, targetPool: ShopRelicPotionInfo[]): Sts2ChoiceCandidate => {
    if (!targetPool.length || c.label.includes('：')) return c;
    const headName = extractCandidateHeadName(c.label);
    const priceMatch = c.label.match(/(\d+)\s*金币/u);
    const labelPrice = priceMatch ? Number(priceMatch[1]) : undefined;
    const matchedItem = (labelPrice !== undefined
      ? targetPool.find(item => item.name === headName && item.price === labelPrice)
      : undefined)
      ?? targetPool.find(item => item.name === headName);
    const desc = cleanSts2CardDescription(matchedItem?.description);
    if (!desc) return c;
    let label = `${cleanSts2CardDescription(c.label)}：${desc}`;
    if (label.length > 260) label = `${label.slice(0, 257)}...`;
    return { ...c, label };
  };

  return candidates.map(c => {
    if (c.index < 0) return c;
    const isCardCandidate = /[（(]card[，,]/iu.test(c.label) || Boolean(c.cardIds?.length);
    if (!isCardCandidate) {
      if (/[（(]relic[，,]/iu.test(c.label)) return appendShopDesc(c, relicPool);
      if (/[（(]potion[，,]/iu.test(c.label)) return appendShopDesc(c, potionPool);
      return c;
    }
    const baseName = extractCandidateHeadName(c.label).replace(/\++$/u, '').trim();
    const priceMatch = c.label.match(/(\d+)\s*金币/u);
    const labelPrice = priceMatch ? Number(priceMatch[1]) : undefined;
    const cidUpper = c.cardIds?.[0]?.trim().toUpperCase();
    const matched = (cidUpper ? pool.find(p => p.cardId?.trim().toUpperCase() === cidUpper) : undefined)
      ?? (labelPrice !== undefined
        ? pool.find(p => p.name.replace(/\++$/u, '').trim() === baseName && p.price === labelPrice)
        : undefined)
      ?? pool.find(p => p.name.replace(/\++$/u, '').trim() === baseName);
    if (!matched) return c;

    const cardIds = c.cardIds?.length ? c.cardIds : (matched.cardId ? [matched.cardId] : undefined);
    let label = cleanSts2CardDescription(c.label);
    if (!label.includes('：')) {
      const costLabel = formatSts2CardCost(matched.cost, matched.starCost);
      const typeCn = translateSts2CardType(matched.type);
      const meta = [costLabel, typeCn].filter(Boolean).join(' ');
      const desc = cleanSts2CardDescription(matched.description);
      const suffix = `${meta ? ` (${meta})` : ''}${desc ? `：${desc}` : ''}`;
      if (suffix) label = `${label}${suffix}`;
      if (label.length > 260) label = `${label.slice(0, 257)}...`;
    }
    return { ...c, label, ...(cardIds ? { cardIds } : {}) };
  });
}

/**
 * 剥离策略观察模板前导套话与尾部免责声明后再截断，避免核心结论被 140 字上限截掉。
 */
export function compactStrategyLesson(raw: string, maxChars = 140): string {
  const cleaned = String(raw ?? '')
    .replace(/^【杀戮尖塔2策略观察(?:｜[^】]*)?】\s*/u, '')
    .replace(/\s*(?:来源对局|置信度)：[\s\S]*$/u, '')
    .trim();
  if (!cleaned) return '';
  const understandingIdx = cleaned.indexOf('当前理解：');
  if (understandingIdx >= 0) {
    const condRaw = cleaned.slice(0, understandingIdx).replace(/^适用条件：/u, '').trim();
    const tail = cleaned.slice(understandingIdx + '当前理解：'.length)
      .replace(/\s*(?:反例|观察证据)：[\s\S]*$/u, '')
      .trim();
    if (tail) {
      const prefix = condRaw ? `${clampText(condRaw, 45)} → ` : '';
      return clampText(`${prefix}${tail}`, maxChars);
    }
  }
  return clampText(cleaned, maxChars);
}

const SHOP_OUTLOOK_DECISIONS = new Set([
  'shop', 'event', 'neow', 'ancient', 'boss_relic', 'relic_select', 'treasure_relic', 'relic_reward',
]);

/**
 * 商店商品是否已是升级态。真实载荷键为 `card_is_upgraded` / `card_upgrades`
 * （实测 shop.items 420/420 无 `is_upgraded` / `upgrades`），旧键仅作兼容。
 */
function isShopItemCardUpgraded(item: unknown): boolean {
  if (!item || typeof item !== 'object') return false;
  const raw = item as {
    card_is_upgraded?: unknown; card_upgrades?: unknown;
    is_upgraded?: unknown; upgrades?: unknown;
  };
  if (raw.card_is_upgraded === true || raw.is_upgraded === true) return true;
  const upgrades = typeof raw.card_upgrades === 'number' ? raw.card_upgrades
    : typeof raw.upgrades === 'number' ? raw.upgrades : 0;
  return upgrades > 0;
}

/**
 * 选牌/商店候选若会生成「保留+不可打出」状态牌（如《悲伤》），客观汇总牌库已有的同源产废牌与手牌清理手段，
 * 避免模型因缺过牌/误判“只进手牌不稀释牌堆”而叠加导致手牌死锁。
 */
function resolveCandidateHandClogCheck(
  state: Sts2GameState,
  candidate: Sts2ChoiceCandidate,
  referencedCards: ReadonlyArray<ReferencedCardInfo> | undefined,
  offeredCard: { description?: string } | undefined,
): Record<string, unknown> | undefined {
  const combined = cleanSts2CardDescription(`${offeredCard?.description ?? ''} ${candidate.label ?? ''}`);
  const generatesSadness = /加入[^。]*?悲伤|变化为悲伤/u.test(combined)
    || (referencedCards ?? []).some(ref =>
      ref.id.toUpperCase() === 'SADNESS'
      || ((ref.keywords ?? []).includes('保留') && (ref.keywords ?? []).includes('不能被打出')));
  if (!generatesSadness) return undefined;

  const deck = Array.isArray(state.player?.deck) ? state.player.deck : [];
  const existingProducers: string[] = [];
  const handPurgeSources: string[] = [];
  for (const card of deck) {
    const name = String(card.name ?? '').trim();
    const desc = cleanSts2CardDescription(String(card.description ?? ''));
    if (!name || !desc) continue;
    const isExhaust = /消耗/u.test(desc)
      || (Array.isArray(card.keywords) && card.keywords.some(k => /消耗|Exhaust/iu.test(String(k))));
    if (/加入[^。]*?悲伤|变化为悲伤/u.test(desc)) {
      existingProducers.push(`${name}(${isExhaust ? '消耗' : '可循环'})`);
      continue;
    }
    const isHandPurge = /消耗[^。]*?(?:手牌|悲伤)/u.test(desc)
      || /将[^。]*?手牌[^。]*?(?:悲伤|状态牌|牌)[^。]*?变化为|变化[^。]*?手牌/u.test(desc)
      || /(?:弃置|丢弃|弃掉)[^。]*?(?:手牌|\d+\s*张牌|所有手牌|全部手牌)/u.test(desc);
    if (isHandPurge) {
      handPurgeSources.push(name);
    }
  }

  if (existingProducers.length === 0 && handPurgeSources.length > 0) return undefined;
  return {
    existing_producers: existingProducers,
    hand_purge_sources: handPurgeSources,
    ...(existingProducers.length >= 1 && handPurgeSources.length === 0
      ? { warning: `悲伤带「保留+不能打出」会永久占用10张手牌上限；牌库已有${existingProducers.length}张产悲伤牌且手牌清理手段为0，继续叠加在长线战极易爆牌死锁。` }
      : {}),
  };
}

/**
 * 为路线规划提供客观的营地锻造需求事实：
 * 仅在持有神化（全局升级）或非基础牌均已升级时下发，避免在无需敲牌时仍把火堆高估为强化刚需。
 */
function buildCampfireSmithContext(state: Sts2GameState): Record<string, unknown> | undefined {
  const deck = Array.isArray(state.player?.deck) ? state.player.deck : [];
  if (!deck.length) return undefined;

  let apotheosis: 'upgraded' | 'unupgraded' | undefined;
  let upgradableNonBasic = 0;
  let hasCloneEnchant = false;

  for (const card of deck) {
    const rawId = String(card.id ?? '').trim().replace(/^CARD[.:]/iu, '').toUpperCase();
    const rawName = String(card.name ?? '').trim();
    const isUpgraded = card.is_upgraded === true
      || (typeof card.upgrades === 'number' && card.upgrades > 0)
      || /\+$/u.test(rawName);
    if (rawId === 'APOTHEOSIS' || /^神化\+*$/u.test(rawName)) {
      if (isUpgraded) apotheosis = 'upgraded';
      else if (!apotheosis) apotheosis = 'unupgraded';
    }
    const isBasic = card.rarity === 'Basic'
      || /^(?:STRIKE|DEFEND)(?:_|$)/iu.test(rawId)
      || /^(?:打击|防御)\+*$/u.test(rawName);
    if (!isBasic && isSts2CardUpgradable(card)) {
      upgradableNonBasic += 1;
    }
    if ((card.enchantments ?? []).some(e => /CLONE|克隆/iu.test(`${e.id ?? ''} ${e.localized_name ?? ''}`))) {
      hasCloneEnchant = true;
    }
  }

  if (!apotheosis && upgradableNonBasic > 0) return undefined;

  const activeCampfireActions: string[] = [];
  for (const relic of state.player?.relics ?? []) {
    const rid = String(relic.id ?? '').trim().replace(/^RELIC[.:]/iu, '').toUpperCase();
    if (rid === 'SHOVEL') activeCampfireActions.push('铲子(挖掘遗物)');
    else if (rid === 'GIRYA' && (typeof relic.counter !== 'number' || relic.counter < 3)) {
      activeCampfireActions.push('壶铃(举重+力量)');
    } else if (rid === 'MEAT_CLEAVER') activeCampfireActions.push('切肉刀(烹饪)');
    else if (rid === 'PUMPKIN_CANDLE') activeCampfireActions.push('南瓜蜡烛(添火)');
  }
  if (hasCloneEnchant) activeCampfireActions.push('克隆(复制带克隆牌)');

  let note: string;
  if (apotheosis && activeCampfireActions.length > 0) {
    note = `已持固有神化${apotheosis === 'upgraded' ? '+' : ''}（后续无锻造刚需），但营地仍有专属行动（${activeCampfireActions.join('、')}），结合该行动与精英收益权衡。`;
  } else if (apotheosis === 'upgraded') {
    note = '已持固有神化+（首回合1费全局升级全牌），后续营地无锻造刚需、主要作回血缓冲；血线与药水充裕时优先接有营地间隔的精英换遗物。';
  } else if (apotheosis === 'unupgraded') {
    note = '已持固有神化（2费，敲1次减为1费后即全局升级），至多只需1处营地敲神化，其余营地无锻造刚需、主要作回血缓冲。';
  } else if (activeCampfireActions.length > 0) {
    note = `非基础牌均已升级，但营地仍有专属行动（${activeCampfireActions.join('、')}），结合该行动与精英收益权衡。`;
  } else {
    note = '非基础牌均已升级，营地无关键锻造需求、主要作回血缓冲；血药充裕时优先接有营地间隔的精英。';
  }

  return {
    ...(apotheosis ? { apotheosis } : {}),
    upgradable_non_basic_cards: upgradableNonBasic,
    ...(activeCampfireActions.length ? { special_campfire_actions: activeCampfireActions } : {}),
    note,
  };
}

/** 客观揭示后续商店余量：供花钱、用资源换钱或涉金币遗物参考，不强迫为花钱而抓牌。 */
function buildShopOutlook(input: LocalSts2DecisionInput): Record<string, unknown> | undefined {
  if (!SHOP_OUTLOOK_DECISIONS.has(input.decision)) return undefined;
  const act = getSts2Act(input.state) ?? 1;
  const isFinalAct = act >= 3;
  const remaining = input.routeContext?.remainingNodeTypes;
  const remainingShopsOnRoute = Array.isArray(remaining)
    ? remaining.filter(t => t.trim().toLowerCase() === 'shop').length
    : (typeof input.state.shop_spending?.remaining_planned_shops === 'number'
      ? input.state.shop_spending.remaining_planned_shops
      : undefined);
  const remainingUnknownsOnRoute = Array.isArray(remaining)
    ? remaining.filter(t => ['unknown', 'event'].includes(t.trim().toLowerCase())).length
    : undefined;

  let mapReachableShopsMax: number | undefined;
  let mapShopSummary: ReturnType<typeof summarizeSts2MapShops>;
  const map = input.state.map;
  const nodes = map ? mapNodes(map) : [];
  if (map && nodes.length > 0) {
    const curPos = map.current_position ?? (map as { current_coord?: { x?: number; y?: number; col?: number; row?: number } }).current_coord;
    const starts: Array<{ x: number; y: number }> = [];
    if (Array.isArray(map.next_options) && map.next_options.length > 0) {
      for (const opt of map.next_options) starts.push(mapPosition(opt));
    } else if (curPos) {
      const curKey = mapPositionKey(mapPosition(curPos));
      const curNode = nodes.find(n => mapPositionKey(mapPosition(n)) === curKey);
      if (curNode) {
        for (const child of ordinaryMapChildren(curNode)) starts.push(child);
      }
    }
    const maxList = starts
      .map(s => summarizeSts2Route(map, s)?.shop.max)
      .filter((v): v is number => typeof v === 'number');
    if (maxList.length > 0) {
      mapReachableShopsMax = Math.max(...maxList);
      if (mapReachableShopsMax > 0) {
        mapShopSummary = summarizeSts2MapShops(map, starts);
      }
    } else if (curPos) {
      const curKey = mapPositionKey(mapPosition(curPos));
      if (curKey && nodes.some(n => mapPositionKey(mapPosition(n)) === curKey)) {
        mapReachableShopsMax = 0;
      }
    }
  }

  const isLastShopFlag = input.state.shop_spending?.is_last_shop === true;
  if (
    remainingShopsOnRoute === undefined
    && mapReachableShopsMax === undefined
    && !isLastShopFlag
  ) {
    return undefined;
  }

  const noMoreMapShopsInRun = isFinalAct && (
    isLastShopFlag
    || mapReachableShopsMax === 0
    || (remainingShopsOnRoute === 0 && mapReachableShopsMax === undefined)
  );

  const remainingRestSitesOnRoute = Array.isArray(remaining)
    ? remaining.filter(type => type.toLowerCase().replace(/_/g, '') === 'restsite').length
    : undefined;
  const nextPlannedNode = Array.isArray(remaining) && remaining.length > 0 ? remaining[0] : undefined;

  const floor = getSts2Floor(input.state) ?? 1;
  const noEarlyShop = act === 1 && floor <= 3 && Boolean(mapShopSummary) && !mapShopSummary?.earlyShopBest;
  const twoShopBest = mapShopSummary?.twoShopBest;
  const multiShopCostNote = isFinalAct && twoShopBest
    && (twoShopBest.max_rest < twoShopBest.overall_max_rest || twoShopBest.min_monsters >= twoShopBest.overall_min_monsters + 2)
    ? `终幕单店常态消化约400–550金；本图走2店路线最多${twoShopBest.max_rest}营/最少${twoShopBest.min_monsters}战（全图可达${twoShopBest.overall_max_rest}营/${twoShopBest.overall_min_monsters}战），若因路线代价高实际只进1店，超出单店消费额的大额金币无法变现。`
    : undefined;

  return {
    is_final_act: isFinalAct,
    ...(remainingShopsOnRoute !== undefined ? { remaining_shops_on_route: remainingShopsOnRoute } : {}),
    ...(remainingRestSitesOnRoute !== undefined ? { remaining_rest_sites_on_route: remainingRestSitesOnRoute } : {}),
    ...(nextPlannedNode ? { next_planned_node: nextPlannedNode } : {}),
    ...(remainingUnknownsOnRoute !== undefined ? { remaining_unknowns_on_route: remainingUnknownsOnRoute } : {}),
    ...(mapReachableShopsMax !== undefined ? { map_reachable_shops_max: mapReachableShopsMax } : {}),
    ...(mapShopSummary?.earliestShopSteps !== null && mapShopSummary?.earliestShopSteps !== undefined
      ? { earliest_shop_steps: mapShopSummary.earliestShopSteps }
      : {}),
    ...(mapShopSummary?.reachableShopRows.length
      ? { reachable_shop_rows: mapShopSummary.reachableShopRows }
      : {}),
    ...(mapShopSummary?.earlyShopBest
      ? { early_shop_before_mid_act: mapShopSummary.earlyShopBest }
      : {}),
    ...(noEarlyShop ? { no_early_shop: true } : {}),
    ...(twoShopBest ? { two_shop_route_best: twoShopBest } : {}),
    ...(multiShopCostNote ? { multi_shop_cost_note: multiShopCostNote } : {}),
    ...(noMoreMapShopsInRun ? { no_more_map_shops_in_run: true } : {}),
  };
}

/** 商店纯客观预算汇总：提前帮模型算清买与删的可用金币余量，避免加减算错。 */
function buildShopBudgetSummary(state: Sts2GameState): Record<string, unknown> | undefined {
  const shop = state.state_type === 'fake_merchant' ? state.fake_merchant?.shop : state.shop;
  if (!shop) return undefined;
  const gold = state.player?.gold ?? 0;
  const items = Array.isArray(shop.items) ? shop.items : [];
  const removalItem = items.find(i =>
    (i.category === 'card_removal' || i.category === 'remove_card')
    && i.is_stocked !== false,
  );
  const removalCost = typeof removalItem?.price === 'number' ? removalItem.price
    : typeof shop.card_removal_cost === 'number' ? shop.card_removal_cost : null;
  const affordableItems = items.filter(i =>
    i !== removalItem && i.is_stocked !== false && i.can_afford !== false && typeof i.price === 'number' && i.price <= gold,
  );
  const canAffordRemoval = removalCost !== null && gold >= removalCost;
  return {
    gold,
    affordable_items_count: affordableItems.length,
    ...(removalCost !== null ? {
      removal_cost: removalCost,
      can_afford_removal: canAffordRemoval,
      ...(canAffordRemoval ? { gold_after_removal: gold - removalCost } : {}),
    } : {}),
  };
}

/** 历史理由只留结论：比较段是过程记录，结论才是后续决策要延续的信息。 */
export const CONTINUITY_REASON_MAX_CHARS = 160;

function summarizeDecisionReason(raw: unknown, max = CONTINUITY_REASON_MAX_CHARS): string {
  const text = String(raw ?? '').replace(/\s+/gu, ' ').trim();
  if (!text) return '';
  const conclusionAt = text.lastIndexOf('结论：');
  return clampText(conclusionAt >= 0 ? text.slice(conclusionAt) : text, max);
}

/** continuity 的提示词投影：存在 playbook 时只保留最近 3 步并将单条理由压至 60 字以内，避免长流水抢占注意力。 */
export function projectSts2ContinuityForPrompt(continuity: Sts2RunContinuity): Record<string, unknown> {
  const plan = continuity.current_plan;
  const hasPlaybook = Boolean(plan?.playbook?.summary?.trim());
  const rawHistory = hasPlaybook ? continuity.history.slice(-3) : continuity.history;
  const reasonMax = hasPlaybook ? 60 : CONTINUITY_REASON_MAX_CHARS;
  return {
    history: rawHistory.map(row => ({
      act: row.act,
      floor: row.floor,
      decision_type: row.decision_type,
      choice: clampText(row.choice, 80),
      reason: summarizeDecisionReason(row.reason, reasonMax),
    })),
    ...(plan ? {
      current_plan: {
        ...(plan.as_of ? { as_of: plan.as_of } : {}),
        ...(plan.playbook ? { playbook: { act: plan.playbook.act, updated_floor: plan.playbook.updated_floor, summary: clampText(plan.playbook.summary, 120) } } : {}),
        ...(plan.route ? { route: { ...plan.route, summary: clampText(plan.route.summary, 80), reason: summarizeDecisionReason(plan.route.reason) } } : {}),
        ...(plan.build ? { build: { ...plan.build, summary: clampText(plan.build.summary, 80), reason: summarizeDecisionReason(plan.build.reason) } } : {}),
        ...(plan.pivot_history?.length ? {
          pivot_history: plan.pivot_history.slice(-3).map(row => ({
            floor: row.floor,
            from: clampText(row.from, 40),
            to: clampText(row.to, 40),
          })),
        } : {}),
        ...(plan.recent_revisions?.length ? {
          recent_revisions: plan.recent_revisions.map(row => ({ floor: row.floor, summary: clampText(row.summary, 80) })),
        } : {}),
      },
    } : {}),
  };
}

/** 教学检查里的原始群聊引用只用于人工追溯，不进提示词；QQ 号仅剥离标记本身，保留后续正文。 */
const TEACHING_QUOTE_CUT = /\[引用|引用\s*#/iu;

function stripTeachingNoise(raw: string): string {
  const text = String(raw ?? '');
  const cut = text.search(TEACHING_QUOTE_CUT);
  return (cut >= 0 ? text.slice(0, cut) : text)
    .replace(/[（(]\s*qq\s*[:：]\s*\d+\s*[)）]/giu, '')
    .replace(/qq\s*[:：]\s*\d+/giu, '')
    .replace(/\s+/gu, ' ')
    .trim();
}

/** 教学检查的提示词投影：只留状态与提炼后的检查要点。 */
export function projectSts2TeachingChecksForPrompt(
  rows: Sts2PendingTeachingCheck[],
  announcedLearningIds?: ReadonlySet<string>,
): Array<Record<string, unknown>> {
  return rows.map(row => ({
    id: row.issue_id,
    status: row.status,
    ...(row.speaker ? { speaker: row.speaker } : {}),
    question: clampText(stripTeachingNoise(row.question), 80),
    hypothesis: clampText(stripTeachingNoise(row.hypothesis), 120),
    ...(stripTeachingNoise(row.next_check) ? { next_check: clampText(stripTeachingNoise(row.next_check), 80) } : {}),
    ...(Number.isSafeInteger(row.act) ? { act: row.act } : {}),
    ...(Number.isSafeInteger(row.floor) ? { floor: row.floor } : {}),
    ...(announcedLearningIds?.has(row.issue_id) ? { already_announced: true } : {}),
  }));
}

const RELIC_ONLY_DECISIONS = new Set(['boss_relic', 'relic_select', 'treasure_relic', 'relic_reward']);
const SPIRE_CODEX_RELIC_DECISIONS = new Set([...RELIC_ONLY_DECISIONS, 'shop', 'event', 'neow', 'ancient']);
const BUILD_SYNERGY_DECISIONS = new Set([
  'card_reward', 'reward', 'shop', 'boss_relic', 'relic_select', 'neow', 'ancient', 'event', 'crystal_sphere',
]);

interface ActiveBuildSummary {
  name: string;
  matched: string[];
  missing_key: string[];
  summary: string;
}

function normalizeBuildEntityId(raw?: string): string {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  const tail = s.includes('.') ? s.slice(s.lastIndexOf('.') + 1) : s;
  return tail.replace(/^(CARD|RELIC)\./i, '').trim().toUpperCase();
}

function normalizeBuildEntityName(raw?: string): string {
  return String(raw ?? '').replace(/\++$/u, '').trim();
}

function summarizeBuildReason(reason?: string): string {
  const clean = String(reason ?? '').replace(/\s+/gu, ' ').trim();
  if (!clean) return '';
  return clean.length > 60 ? `${clean.slice(0, 59)}…` : clean;
}

const NON_GAME_ENTITY_TITLES = new Set(['杀戮尖塔2', '杀戮尖塔']);

function extractBracketedEntities(text: string): string[] {
  const entities: string[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(/《([^》\n]{1,24})》/gu)) {
    const clean = normalizeBuildEntityName(match[1]);
    if (!clean || NON_GAME_ENTITY_TITLES.has(clean) || seen.has(clean)) continue;
    seen.add(clean);
    entities.push(clean);
  }
  return entities;
}

function collectEntityNoteTargetNames(state: Sts2GameState, candidates: Sts2ChoiceCandidate[]): Set<string> {
  const names = new Set<string>();
  const addName = (raw?: string) => {
    const clean = normalizeBuildEntityName(raw);
    if (clean) names.add(clean);
  };
  for (const relic of state.player?.relics ?? []) addName(relic.name);
  for (const c of candidates) {
    if (c.index < 0) continue;
    const head = extractCandidateHeadName(c.label);
    if (head) addName(head);
  }
  addName(state.event?.event_name);
  addName(state.event?.name);
  for (const opt of state.event?.options ?? []) addName(opt.title);
  const runAny = state.run as { boss?: string; boss_name?: string; dominion?: { name?: string } } | undefined;
  addName(runAny?.boss);
  addName(runAny?.boss_name);
  addName(runAny?.dominion?.name);
  const mapAny = state.map as { boss?: { name?: string }; bosses?: Array<{ name?: string }> } | undefined;
  addName(mapAny?.boss?.name);
  for (const boss of mapAny?.bosses ?? []) addName(boss?.name);
  const encAny = state.encounter_progress as { enemy?: string; boss?: string; boss_name?: string } | undefined;
  addName(encAny?.enemy);
  addName(encAny?.boss);
  addName(encAny?.boss_name);
  return names;
}

function collectContextEntityNames(state: Sts2GameState, candidates: Sts2ChoiceCandidate[]): Set<string> {
  const names = new Set<string>();
  const addName = (raw?: string) => {
    const clean = normalizeBuildEntityName(raw);
    if (clean) names.add(clean);
  };
  for (const card of state.player?.deck ?? []) addName(card.name);
  for (const relic of state.player?.relics ?? []) addName(relic.name);
  for (const c of candidates) {
    if (c.index < 0) continue;
    const head = extractCandidateHeadName(c.label);
    if (head) addName(head);
  }
  const combat = state.combat as { enemies?: Array<{ name?: string }> } | undefined;
  for (const enemy of combat?.enemies ?? []) addName(enemy.name);
  const runAny = state.run as { boss?: string; boss_name?: string; dominion?: { name?: string } } | undefined;
  addName(runAny?.boss);
  addName(runAny?.boss_name);
  addName(runAny?.dominion?.name);
  const mapAny = state.map as { boss?: { name?: string }; bosses?: Array<{ name?: string }> } | undefined;
  addName(mapAny?.boss?.name);
  for (const boss of mapAny?.bosses ?? []) addName(boss?.name);
  const encAny = state.encounter_progress as { enemy?: string; boss?: string; boss_name?: string } | undefined;
  addName(encAny?.enemy);
  addName(encAny?.boss);
  addName(encAny?.boss_name);
  return names;
}

/** 收集牌库中持有卡牌的规范化名称（含升级改名后的原名归并），供整局特解型 operator 规则持续注入。 */
function collectDeckEntityNames(state: Sts2GameState): Set<string> {
  const names = new Set<string>();
  const addName = (raw?: string) => {
    const clean = normalizeBuildEntityName(raw);
    if (clean) names.add(clean);
  };
  for (const card of state.player?.deck ?? []) {
    addName(card.name);
    const id = String(card.id ?? '').trim();
    if (id) {
      const zh = sts2CardNameZh(id);
      if (zh) addName(zh);
    }
    const rawName = String(card.name ?? '');
    if (id.toUpperCase().includes('DINGY_DAGGER') || rawName.includes('精致匕首') || rawName.includes('无瑕匕首')) {
      names.add('黯淡匕首');
    }
  }
  return names;
}

function isTextEntityRelevant(text: string, contextEntities: Set<string>): boolean {
  const mentioned = extractBracketedEntities(text);
  if (mentioned.length === 0) return true;
  return mentioned.some(name => contextEntities.has(name));
}

function matchesEntityRef(ref: Sts2BuildEntityRef, idSet: Set<string>, nameSet: Set<string>): boolean {
  const idKey = normalizeBuildEntityId(ref.id);
  if (idKey && idSet.has(idKey)) return true;
  if (!idKey || idSet.size === 0) {
    const nameKey = normalizeBuildEntityName(ref.name);
    if (nameKey && nameSet.has(nameKey)) return true;
  }
  return false;
}

function collectModuleRelicRefs(mod: Sts2BuildModule): Sts2BuildEntityRef[] {
  const refs: Sts2BuildEntityRef[] = [...(mod.directional_relics ?? [])];
  const seenIds = new Set(refs.map(r => normalizeBuildEntityId(r.id)).filter(Boolean));
  for (const rawId of mod.strategy_parameters?.directional_relics ?? []) {
    const idKey = normalizeBuildEntityId(rawId);
    if (idKey && !seenIds.has(idKey)) {
      seenIds.add(idKey);
      refs.push({ id: idKey, kind: 'relics', name: idKey });
    }
  }
  return refs;
}

const GENERIC_BUILD_MODULE_NAMES = new Set([
  '过渡输出', '物理过渡', '防御精选', '终端输出', '无色超模', '无色补强',
  '无色补强联动', '加费体系', '终端成型', '致死性恐惧百搭', '斗篷万金油', '引雷针万用',
  '防杀体系', '虚弱覆盖', '运转体系', '运转复用', '消耗循环',
  '我们仨防杀铜墙', '中和虚弱覆盖',
]);

function isValidBuildModule(mod: Sts2BuildModule): boolean {
  if (GENERIC_BUILD_MODULE_NAMES.has(mod.name)) return false;
  if ((mod.core?.length ?? 0) === 0) return false;
  if (mod.strategy_parameters?.weights?.[0] === 0) return false;
  return true;
}

function resolveActiveBuildMatcher(
  decision: string,
  state: Sts2GameState,
  character: string,
  knowledge?: Sts2LocalKnowledge,
): {
  activeBuilds: ActiveBuildSummary[];
  getCandidateSynergy: (candidate: Sts2ChoiceCandidate) => string[] | undefined;
} | undefined {
  if (!BUILD_SYNERGY_DECISIONS.has(decision) || !knowledge?.listBuildModules) return undefined;
  const modules = knowledge.listBuildModules(character).filter(isValidBuildModule);
  if (!modules.length) return undefined;

  const deckIds = new Set<string>();
  const deckNames = new Set<string>();
  for (const card of state.player?.deck ?? []) {
    const idKey = normalizeSts2CardId(card.id) || normalizeBuildEntityId(card.id);
    if (idKey) deckIds.add(idKey);
    const nameKey = normalizeBuildEntityName(card.name);
    if (nameKey) deckNames.add(nameKey);
  }

  const relicIds = new Set<string>();
  const relicNames = new Set<string>();
  for (const relic of state.player?.relics ?? []) {
    const idKey = normalizeBuildEntityId(relic.id);
    if (idKey) relicIds.add(idKey);
    const nameKey = normalizeBuildEntityName(relic.name);
    if (nameKey) relicNames.add(nameKey);
  }

  const analyzed = modules.map(mod => {
    const core = mod.core ?? [];
    const supports = mod.supports ?? [];
    const relics = collectModuleRelicRefs(mod);

    const matchedCore = core.filter(ref => matchesEntityRef(ref, deckIds, deckNames));
    const missingCore = core.filter(ref => !matchesEntityRef(ref, deckIds, deckNames));
    const matchedRelics = relics.filter(ref => matchesEntityRef(ref, relicIds, relicNames));
    const missingRelics = relics.filter(ref => !matchesEntityRef(ref, relicIds, relicNames));
    const matchedSupports = supports.filter(ref => matchesEntityRef(ref, deckIds, deckNames));
    const missingSupports = supports.filter(ref => !matchesEntityRef(ref, deckIds, deckNames));

    return {
      mod,
      core,
      supports,
      relics,
      coreHits: matchedCore.length,
      relicHits: matchedRelics.length,
      supportHits: matchedSupports.length,
      buildScore: matchedCore.length * 2 + matchedRelics.length * 2 + matchedSupports.length,
      weight0: mod.strategy_parameters?.weights?.[0] ?? 0,
      matchedNames: [...new Set([...matchedCore, ...matchedRelics, ...matchedSupports].map(r => r.name).filter(Boolean))],
      missingNames: [...new Set([...missingCore, ...missingRelics, ...missingSupports].map(r => r.name).filter(Boolean))].slice(0, 4),
    };
  });

  const rankedRaw = analyzed
    .filter(item => item.mod.type === 'build' && (item.coreHits >= 1 || item.relicHits >= 1 || item.supportHits >= 2))
    .sort((a, b) => (b.buildScore - a.buildScore) || (b.coreHits - a.coreHits) || (b.relicHits - a.relicHits) || (b.supportHits - a.supportHits) || (b.weight0 - a.weight0))
    .slice(0, 2);
  // 主轴显著成型后，屏蔽弱沾边副轴，避免给异轴卡牌误贴「核心」或「联动:xxx」标签诱发混轴。
  const primaryFormed = rankedRaw.length === 2
    && rankedRaw[0].matchedNames.length >= 3
    && (rankedRaw[0].coreHits >= 2 || rankedRaw[0].supportHits >= 3);
  const secondaryWeak = rankedRaw.length === 2 && (
    rankedRaw[1].coreHits === 0
    || (
      rankedRaw[0].buildScore > rankedRaw[1].buildScore
      && rankedRaw[0].matchedNames.length >= rankedRaw[1].matchedNames.length + 2
    )
    || (
      rankedRaw[0].coreHits >= rankedRaw[1].coreHits + 2
      && rankedRaw[0].matchedNames.length >= rankedRaw[1].matchedNames.length + 2
    )
  );
  const ranked = (primaryFormed && secondaryWeak) ? [rankedRaw[0]] : rankedRaw;
  const suppressedBuilds = (primaryFormed && secondaryWeak) ? [rankedRaw[1]] : [];

  const synergyModules = analyzed
    .filter(item => item.mod.type === 'synergy' && (item.coreHits > 0 || item.relicHits > 0 || item.supportHits > 0))
    .sort((a, b) => (b.coreHits - a.coreHits) || (b.supportHits - a.supportHits) || (b.weight0 - a.weight0));

  const currentAct = getSts2Act(state) ?? 1;
  const validBuilds = analyzed.filter(item => item.mod.type === 'build' && item.core.length > 0);
  const canSuggestStarter = ranked.length === 0 && currentAct <= 2 && validBuilds.length > 0;
  if (!ranked.length && !synergyModules.length && !canSuggestStarter) return undefined;

  const activeBuilds: ActiveBuildSummary[] = ranked.map(item => ({
    name: item.mod.name,
    matched: item.matchedNames,
    missing_key: item.missingNames,
    summary: summarizeBuildReason(item.mod.reasons?.[0]),
  }));

  const getCandidateSynergy = (candidate: Sts2ChoiceCandidate): string[] | undefined => {
    if (candidate.index < 0) return undefined;
    const candIds = new Set<string>();
    const candNames = new Set<string>();
    for (const cid of candidate.cardIds ?? []) {
      const idKey = normalizeSts2CardId(cid) || normalizeBuildEntityId(cid);
      if (idKey) candIds.add(idKey);
    }
    const labelBase = normalizeBuildEntityName(extractCandidateHeadName(candidate.label));
    if (labelBase) candNames.add(labelBase);

    const relicInfo = resolveCandidateRelicInfo(decision, state, candidate);
    if (relicInfo?.relicId) {
      const rKey = normalizeBuildEntityId(relicInfo.relicId);
      if (rKey) candIds.add(rKey);
    }
    if (relicInfo?.name) {
      const rName = normalizeBuildEntityName(relicInfo.name);
      if (rName) candNames.add(rName);
    }

    if (decision === 'event') {
      const opt = (state.event?.options ?? []).find((o, idx) => (o.index ?? idx) === candidate.index) as
        | { card_id?: string; cardId?: string; card?: { id?: string; name?: string } }
        | undefined;
      const optCardId = opt?.card_id ?? opt?.cardId ?? opt?.card?.id;
      if (optCardId) {
        const cKey = normalizeSts2CardId(optCardId) || normalizeBuildEntityId(optCardId);
        if (cKey) candIds.add(cKey);
      }
      if (opt?.card?.name) {
        const cName = normalizeBuildEntityName(opt.card.name);
        if (cName) candNames.add(cName);
      }
    }

    if (candIds.size === 0 && candNames.size === 0) return undefined;
    const tags: string[] = [];
    const seenTags = new Set<string>();
    const pushTag = (tag: string) => {
      if (tags.length < 3 && !seenTags.has(tag)) {
        seenTags.add(tag);
        tags.push(tag);
      }
    };
    for (const item of ranked) {
      if (item.core.some(ref => matchesEntityRef(ref, candIds, candNames))) pushTag(`${item.mod.name}·核心`);
      if (item.relics.some(ref => matchesEntityRef(ref, candIds, candNames))) pushTag(`${item.mod.name}·定向遗物`);
      if (item.supports.some(ref => matchesEntityRef(ref, candIds, candNames))) pushTag(`${item.mod.name}·配合`);
    }
    if (canSuggestStarter) {
      for (const item of validBuilds) {
        if (item.core.some(ref => matchesEntityRef(ref, candIds, candNames))) pushTag(`${item.mod.name}·建轴起点`);
      }
    }
    const matchesBuildItem = (item: typeof analyzed[number]) =>
      item.core.some(ref => matchesEntityRef(ref, candIds, candNames))
      || item.supports.some(ref => matchesEntityRef(ref, candIds, candNames))
      || item.relics.some(ref => matchesEntityRef(ref, candIds, candNames));
    const isSuppressedOffAxis = suppressedBuilds.some(matchesBuildItem) && !ranked.some(matchesBuildItem);
    if (!isSuppressedOffAxis) {
      for (const item of synergyModules) {
        const hasDeckCoreOrRelic = item.coreHits > 0 || item.relicHits > 0;
        const hasDeckSupport = item.supportHits > 0;
        const candHitsSupport = item.supports.some(ref => matchesEntityRef(ref, candIds, candNames));
        const candHitsCore = item.core.some(ref => matchesEntityRef(ref, candIds, candNames));
        if ((hasDeckCoreOrRelic && candHitsSupport) || (hasDeckSupport && candHitsCore)) {
          pushTag(`联动:${item.mod.name}`);
        }
      }
    }
    return tags.length ? tags : undefined;
  };

  return { activeBuilds, getCandidateSynergy };
}

type CommunityRateField = 'pick_rate' | 'buy_rate' | 'smith_rate';

/** 社区切片档位：insufficient（n<100）也照常下发，只是不带百分位、只作「有多冷」的参考。 */
type CommunitySliceState = 'ok' | 'low' | 'insufficient';

interface ProjectedCommunity {
  pick_rate?: number;
  buy_rate?: number;
  smith_rate?: number;
  /** 同一页候选内的敲率密集排名（1 = 最高）与参与排名的张数；只表达相对位置。 */
  smith_rank?: number;
  smith_rank_total?: number;
  act_wr_delta?: number;
  run_wr_delta?: number;
  /** 基于同职业同幕同场景大样本（>=300）内部百分位的两头轻量定性锚点。 */
  signal?: Sts2CommunitySignal;
  /** 自家求解器同职业同难度同幕样本局数（n >= 15 时注入）。 */
  solver_runs?: number;
  /** 贝叶斯收缩融合整局胜率差（Act 1 k=40，Act 2/3 k=30，n >= 15 时注入）。 */
  blended_wr_delta?: number;
  /** 贝叶斯收缩融合过本幕存活率差（Act 1 k=40，Act 2 k=30，n >= 15 时注入）。 */
  blended_act_wr_delta?: number;
  /** 同一张牌已升级形态的抓取切片，用来看「价值是否随投入放大」。 */
  pick_plus?: {
    rate: number;
    act_wr_delta?: number;
    run_wr_delta?: number;
    samples: number;
    state: CommunitySliceState;
  };
  /** 标记统计口径；已有同名牌（owned_in_deck >= 1）时注明社区胜率仅反映首张均值。 */
  stats_scope?: 'first_copy_avg';
  /** 统计来源口径：卡牌缺少 pick 切片时回落到商店 buy 切片，buy_rate 不可当作抓取率。 */
  stats_basis?: 'shop_buy_fallback';
  /** 下一幕社区切片：跨幕胜率明显下滑或幕末阶段透出，帮助识别后期贬值的过渡牌。 */
  next_act?: {
    act: number;
    rate: number;
    act_wr_delta?: number;
    run_wr_delta?: number;
    samples: number;
    state: CommunitySliceState;
  };
  samples?: number;
  state?: CommunitySliceState;
  /** 切片样本不足（state !== ok 或 samples < 300）：不产出定性锚点。 */
  low_sample?: true;
  /**
   * 跨职业牌：该牌属于其他职业卡池（值为其本职业池键，如 `regent`）。
   * 数值仍保留作参考，但统计来自本职业构筑，当前职业缺少其专属机制时不能照搬。
   */
  cross_class_from?: string;
  /** 口径说明：旧统计被临时屏蔽时的纯中性占位（无任何数值字段），或跨职业牌的自判适配提示（数值保留）。 */
  note?: string;
}

/** 职业池键 → 中文职业名（只用于跨职业牌的提示文案）。 */
const CROSS_CLASS_POOL_NAMES: Readonly<Record<string, string>> = {
  ironclad: '铁甲战士',
  silent: '静默猎手',
  defect: '故障机器人',
  necrobinder: '亡灵契约师',
  regent: '储君',
  fool: '愚者',
};

function crossClassCommunityNote(pool: string): string {
  const name = CROSS_CLASS_POOL_NAMES[pool] ?? pool;
  return `跨职业牌（${name}卡池）：统计来自该牌本职业构筑，若其效果依赖本职业专属资源则当前职业未必能发挥，仅作弱参考，须按本职业机制与牌组判断是否适配`;
}

interface TopSmithCandidateItem {
  name: string;
  smith_rate?: number;
  act_wr_delta?: number;
  run_wr_delta?: number;
  state?: CommunitySliceState;
  upgrade_diff?: Sts2UpgradeDiff;
  /** 旧敲率被临时屏蔽时的纯中性占位说明。 */
  note?: string;
  /** 跨职业牌：该牌属于其他职业卡池（值为其本职业池键），统计仅作弱参考。 */
  cross_class_from?: string;
}

const SOLVER_SHRINKAGE_K = 30;
const SOLVER_MIN_RUNS = 15;
/** 社区切片的最低样本量：低于此值或 state !== 'ok' 时，不输出同池百分位并标注 low_sample。 */
const COMMUNITY_MIN_SAMPLES = 300;

/** 切片是否属于低样本：state 非 ok，或样本量不足。state 与 samples 都缺失时无从判断，按可用处理。 */
function isLowSampleCommunitySlice(slice: { state?: string; samples?: number }): boolean {
  if (slice.state !== undefined && slice.state !== 'ok') return true;
  return typeof slice.samples === 'number' && slice.samples < COMMUNITY_MIN_SAMPLES;
}

/**
 * 强化页候选的敲率排名：同一页内按 smith_rate 做密集排名（1 = 最高）。
 * 只把原始 rate 变成同页可比的相对位置，不改判定、不设门槛；同率并列同一名次。
 */
function applySmithRank(candidates: Array<Record<string, unknown>>): void {
  const rateOf = (dto: Record<string, unknown>): number | undefined => {
    const community = dto.community as ProjectedCommunity | undefined;
    return typeof community?.smith_rate === 'number' ? community.smith_rate : undefined;
  };
  const unique = [...new Set(candidates.map(rateOf).filter((rate): rate is number => rate !== undefined))]
    .sort((a, b) => b - a);
  if (unique.length < 2) return;
  for (const dto of candidates) {
    const community = dto.community as ProjectedCommunity | undefined;
    const rate = rateOf(dto);
    if (!community || rate === undefined) continue;
    community.smith_rank = unique.indexOf(rate) + 1;
    community.smith_rank_total = unique.length;
  }
}

function attachSolverRelicBlend<T extends object>(
  stats: T,
  relicId: string,
  solverSnapshot?: Sts2SolverCardWinRateSnapshot | null,
): T & { solver_runs?: number; solver_wr_delta?: number; solver_act_wr_delta?: number; blended_lift?: number } {
  const normalizedKey = String(relicId ?? '').trim().replace(/^RELIC\./iu, '').toUpperCase();
  if (!normalizedKey || !solverSnapshot?.relics) return stats;
  const solverRelic = solverSnapshot.relics.get(normalizedKey);
  if (!solverRelic || solverRelic.runs < SOLVER_MIN_RUNS) return stats;
  const s = stats as {
    solo_dread?: { lift?: unknown };
    character_a10?: { lift?: unknown };
    solo_a10?: { lift?: unknown };
  };
  const primaryLift = typeof s.solo_dread?.lift === 'number' && Number.isFinite(s.solo_dread.lift)
    ? s.solo_dread.lift
    : (typeof s.character_a10?.lift === 'number' && Number.isFinite(s.character_a10.lift)
      ? s.character_a10.lift
      : (typeof s.solo_a10?.lift === 'number' && Number.isFinite(s.solo_a10.lift) ? s.solo_a10.lift : undefined));
  const blendedLift = primaryLift !== undefined
    ? Math.round(
      (((solverRelic.runs / (solverRelic.runs + SOLVER_SHRINKAGE_K)) * solverRelic.wrDelta)
        + ((SOLVER_SHRINKAGE_K / (solverRelic.runs + SOLVER_SHRINKAGE_K)) * primaryLift)) * 100,
    ) / 100
    : undefined;
  return {
    ...stats,
    solver_runs: solverRelic.runs,
    solver_wr_delta: solverRelic.wrDelta,
    ...(typeof solverRelic.actWrDelta === 'number' ? { solver_act_wr_delta: solverRelic.actWrDelta } : {}),
    ...(blendedLift !== undefined ? { blended_lift: blendedLift } : {}),
  };
}

function projectCommunitySlice(
  slice: Sts2CommunitySlice,
  rateField: CommunityRateField,
  act: number,
  solverStats?: Pick<Sts2SolverCardWinRateItem, 'runs' | 'wrDelta' | 'actWrDelta'>,
  ownedInDeck = 0,
): ProjectedCommunity {
  const crossClassFrom = slice.cross_class_from;
  // 第 1 幕以较高收缩系数 k=40 并配合过幕率双维融合；第 2/3 幕 k=30。
  const shrinkageK = act === 1 ? 40 : SOLVER_SHRINKAGE_K;
  const hasSolverBlend = !crossClassFrom
    && act >= 1
    && (rateField === 'pick_rate' || rateField === 'buy_rate')
    && solverStats !== undefined
    && solverStats.runs >= SOLVER_MIN_RUNS
    && typeof slice.run_wr_delta === 'number';
  const blendedWrDelta = hasSolverBlend
    ? Math.round(
      (((solverStats!.runs / (solverStats!.runs + shrinkageK)) * solverStats!.wrDelta)
        + ((shrinkageK / (solverStats!.runs + shrinkageK)) * slice.run_wr_delta!)) * 100,
    ) / 100
    : undefined;
  const hasSolverActBlend = !crossClassFrom
    && (act === 1 || act === 2)
    && (rateField === 'pick_rate' || rateField === 'buy_rate')
    && solverStats !== undefined
    && solverStats.runs >= SOLVER_MIN_RUNS
    && typeof solverStats.actWrDelta === 'number'
    && typeof slice.act_wr_delta === 'number';
  const blendedActWrDelta = hasSolverActBlend
    ? Math.round(
      (((solverStats!.runs / (solverStats!.runs + shrinkageK)) * solverStats!.actWrDelta!)
        + ((shrinkageK / (solverStats!.runs + shrinkageK)) * slice.act_wr_delta!)) * 100,
    ) / 100
    : undefined;
  const lowSample = isLowSampleCommunitySlice(slice);
  // 牌库已持有的复抓候选不再亮绿灯：省略 strong（first_copy_avg 只反映首张），dilution_risk 照常保留防复抓弱牌。
  const suppressStrongSignal = ownedInDeck >= 1 && slice.signal === 'strong';
  return {
    [rateField]: slice.rate,
    ...(typeof slice.act_wr_delta === 'number' ? { act_wr_delta: slice.act_wr_delta } : {}),
    ...(typeof slice.run_wr_delta === 'number' ? { run_wr_delta: slice.run_wr_delta } : {}),
    ...(slice.signal && !suppressStrongSignal && !crossClassFrom ? { signal: slice.signal } : {}),
    ...(hasSolverBlend || hasSolverActBlend ? {
      solver_runs: solverStats!.runs,
      ...(blendedWrDelta !== undefined ? { blended_wr_delta: blendedWrDelta } : {}),
      ...(blendedActWrDelta !== undefined ? { blended_act_wr_delta: blendedActWrDelta } : {}),
    } : {}),
    ...(lowSample && (rateField !== 'smith_rate' || slice.state === 'insufficient') ? { low_sample: true as const } : {}),
    ...(typeof slice.samples === 'number' ? { samples: slice.samples } : {}),
    ...(slice.state ? { state: slice.state } : {}),
    ...(crossClassFrom ? { cross_class_from: crossClassFrom, note: crossClassCommunityNote(crossClassFrom) } : {}),
  };
}

interface BundleCardCommunityItem {
  id: string;
  name: string;
  owned_in_deck?: number;
  community?: ProjectedCommunity;
}

/** 统一计算单张选牌/商店/强化/卡包卡牌的社区统计、商店回退、求解器融合、复抓降级与跨幕/升级对照。 */
function projectCardCommunityForDraft(opts: {
  knowledge?: LocalSts2DecisionDeps['knowledge'];
  cardId?: string;
  cardName?: string;
  character: string;
  act: number;
  floor: number;
  scene: Sts2CommunityScene;
  isUpgraded: boolean;
  ownedInDeck: number;
  blendSolver: boolean;
  solverSnapshot?: Sts2SolverCardWinRateSnapshot | null;
}): ProjectedCommunity | undefined {
  const {
    knowledge, cardId, cardName, character, act, floor,
    scene, isUpgraded, ownedInDeck, blendSolver, solverSnapshot,
  } = opts;
  if (!cardId) return undefined;
  if (isStaleStatCardFor(knowledge, cardId, cardName ?? '')) {
    return { note: staleStatCardNoteFor(knowledge) };
  }
  if (!knowledge?.getCommunityCardSlice) return undefined;

  let slice = knowledge.getCommunityCardSlice({
    cardId,
    character,
    act,
    scene,
    isUpgraded,
  });
  let sliceScene: Sts2CommunityScene = scene;
  let sliceRateField: CommunityRateField = scene === 'shop'
    ? 'buy_rate'
    : scene === 'card_upgrade'
      ? 'smith_rate'
      : 'pick_rate';
  let statsBasis: ProjectedCommunity['stats_basis'];
  // 无色牌等卡池在 Untapped 只有商店 buy 切片、没有 card_reward pick 切片：
  // 缺少 pick 时只读回落到同幕商店 buy 口径，保留 buy_rate 字段名并标注来源，绝不伪装成 pick_rate/rate。
  if (!slice && scene === 'card_reward') {
    const buyFallback = knowledge.getCommunityCardSlice({
      cardId,
      character,
      act,
      scene: 'shop',
      isUpgraded,
    });
    if (buyFallback) {
      slice = buyFallback;
      sliceScene = 'shop';
      sliceRateField = 'buy_rate';
      statsBasis = 'shop_buy_fallback';
    }
  }
  if (!slice) return undefined;

  const solverCardKey = normalizeSts2CardId(cardId);
  const solverCard = blendSolver && solverCardKey
    ? solverSnapshot?.cards.get(solverCardKey)
    : undefined;
  const community = projectCommunitySlice(slice, sliceRateField, act, solverCard, ownedInDeck);
  if (statsBasis) {
    community.stats_basis = statsBasis;
    const fallbackNote = 'stats_basis=shop_buy_fallback：buy_rate 为商店花金币购买口径（非抓取率），白嫖或低代价获取时性价比更高';
    community.note = community.note ? `${community.note}；${fallbackNote}` : fallbackNote;
  }

  if (scene === 'card_reward' || scene === 'shop') {
    if (ownedInDeck >= 1) {
      community.stats_scope = 'first_copy_avg';
    }
    if (act < 3) {
      const nextSlice = knowledge.getCommunityCardSlice({
        cardId,
        character,
        act: act + 1,
        scene: sliceScene,
        isUpgraded,
      });
      if (nextSlice && (nextSlice.state === 'ok' || nextSlice.samples >= 300)) {
        const allowMajorDropWarn = act >= 2 || floor >= 11;
        const hasMajorDrop = allowMajorDropWarn
          && typeof slice.run_wr_delta === 'number'
          && typeof nextSlice.run_wr_delta === 'number'
          && nextSlice.run_wr_delta <= slice.run_wr_delta - 3.0;
        const lateActChanged = ((act === 1 && floor >= 11) || (act === 2 && floor >= 27))
          && (nextSlice.rate !== slice.rate || nextSlice.run_wr_delta !== slice.run_wr_delta);
        const currentThin = slice.state === 'insufficient';
        if (currentThin || hasMajorDrop || lateActChanged) {
          community.next_act = {
            act: act + 1,
            rate: nextSlice.rate,
            ...(typeof nextSlice.act_wr_delta === 'number' ? { act_wr_delta: nextSlice.act_wr_delta } : {}),
            ...(typeof nextSlice.run_wr_delta === 'number' ? { run_wr_delta: nextSlice.run_wr_delta } : {}),
            samples: nextSlice.samples,
            state: nextSlice.state,
          };
        }
      }
    }
  }

  if (scene === 'card_reward' && sliceRateField === 'pick_rate' && !isUpgraded) {
    const plus = knowledge.getCommunityCardSlice({
      cardId,
      character,
      act,
      scene: 'card_reward',
      isUpgraded: true,
      onlyUpgraded: true,
    });
    if (plus) {
      community.pick_plus = {
        rate: plus.rate,
        ...(typeof plus.act_wr_delta === 'number' ? { act_wr_delta: plus.act_wr_delta } : {}),
        ...(typeof plus.run_wr_delta === 'number' ? { run_wr_delta: plus.run_wr_delta } : {}),
        samples: plus.samples,
        state: plus.state,
      };
    }
  }

  return community;
}

interface ReferencedCardInfo {
  id: string;
  name: string;
  rarity?: string;
  note?: string;
  cost?: string;
  keywords?: string[];
  text?: string;
  upgraded?: {
    cost?: string;
    keywords?: string[];
    text: string;
  };
}

interface RawKeywordCardLike {
  entity_type?: string;
  card_id?: string;
  cardId?: string;
  card_name?: string;
  name?: string;
  description?: string;
}

/**
 * 提取候选项关联卡牌（事件产出的变化/衍生/赠予牌、或选牌/商店卡面 keywords 中引用的衍生/变化目标牌），
 * 并从源码索引补全费用、关键词与牌面效果，避免本地决策因 Mod 悬停提示缺费用而误判。
 */
function resolveCandidateReferencedCards(
  decision: string,
  state: Sts2GameState,
  candidate: Sts2ChoiceCandidate,
  knowledge?: Sts2LocalKnowledge,
): ReferencedCardInfo[] | undefined {
  if (candidate.index < 0) return undefined;

  const collected: Array<{ id: string; name?: string; description?: string }> = [];
  const seen = new Set<string>();
  const pushCard = (rawId?: unknown, rawName?: unknown, rawDesc?: unknown) => {
    if (typeof rawId !== 'string') return;
    const id = normalizeSts2CardId(rawId);
    if (!id || seen.has(id)) return;
    seen.add(id);
    collected.push({
      id,
      ...(typeof rawName === 'string' && rawName.trim() ? { name: rawName.trim() } : {}),
      ...(typeof rawDesc === 'string' && rawDesc.trim() ? { description: rawDesc.trim() } : {}),
    });
  };

  const collectKeywords = (rawKeywords: unknown, excludeSelfId?: string) => {
    if (!Array.isArray(rawKeywords)) return;
    for (const kw of rawKeywords) {
      if (!kw || typeof kw !== 'object') continue;
      const item = kw as RawKeywordCardLike;
      const rawId = item.card_id ?? item.cardId;
      if (typeof rawId !== 'string') continue;
      if (item.entity_type && item.entity_type !== 'Card') continue;
      const norm = normalizeSts2CardId(rawId);
      if (!norm || (excludeSelfId && norm === excludeSelfId)) continue;
      pushCard(norm, item.card_name ?? item.name, item.description);
    }
  };

  if (decision === 'event') {
    const opt = resolveEventOptionForCandidate(state, candidate).eventOpt as
      | (Record<string, unknown> & {
        text_key?: string;
        option_id?: string;
        title?: string;
        description?: string;
        text?: string;
        relic_id?: string;
        relic_description?: string;
        card_id?: string;
        cardId?: string;
        card?: { id?: string; name?: string };
        keywords?: unknown;
        predicted?: string[] | string;
        predicted_structured?: Array<Record<string, unknown>>;
      })
      | undefined;

    collectKeywords(opt?.keywords);
    for (const cid of candidate.cardIds ?? []) pushCard(cid);
    const optCardId = opt?.card_id ?? opt?.cardId ?? opt?.card?.id;
    if (typeof optCardId === 'string') pushCard(optCardId, opt?.card?.name);

    const predictions = Array.isArray((state.event as { ancient_prediction?: unknown } | undefined)?.ancient_prediction)
      ? ((state.event as { ancient_prediction: Array<Record<string, unknown>> }).ancient_prediction)
      : [];
    for (const pred of predictions) {
      const keyMatch = (opt?.text_key && (pred.SourceOptionTextKey === opt.text_key || pred.text_key === opt.text_key))
        || (opt?.option_id && (pred.SourceOptionTextKey === opt.option_id || pred.text_key === opt.option_id))
        || (opt?.relic_id && (pred.relic_id === opt.relic_id || pred.id === opt.relic_id));
      if (!keyMatch) continue;
      if (typeof pred.card_id === 'string') pushCard(pred.card_id, pred.card_name);
      if (typeof pred.cardId === 'string') pushCard(pred.cardId, pred.card_name);
    }

    // 选项已自带结构化卡牌预测时，仅从每张预测卡的关键词收集衍生/引用卡（如灼伤、灵魂），
    // 不再用全文匹配截 4 张本体卡，避免高亮部分预测牌而漏掉其余关键牌。
    const structuredPreds = Array.isArray(opt?.predicted_structured) ? opt.predicted_structured : [];
    const predictedCardEntries: Array<Record<string, unknown>> = [];
    for (const pred of structuredPreds) {
      if (!pred || typeof pred !== 'object') continue;
      const cards = Array.isArray(pred.Cards) ? pred.Cards : Array.isArray(pred.cards) ? pred.cards : [];
      for (const c of cards) {
        if (c && typeof c === 'object') predictedCardEntries.push(c as Record<string, unknown>);
      }
      const single = pred.Card ?? pred.card;
      if (single && typeof single === 'object') predictedCardEntries.push(single as Record<string, unknown>);
    }
    if (predictedCardEntries.length > 0) {
      for (const card of predictedCardEntries) {
        const selfId = typeof card.id === 'string' ? normalizeSts2CardId(card.id) : undefined;
        collectKeywords(card.keywords, selfId);
      }
    } else if (collected.length === 0 && knowledge) {
      const predictedText = Array.isArray(opt?.predicted)
        ? opt.predicted.filter((item): item is string => typeof item === 'string').join(' ')
        : typeof opt?.predicted === 'string'
          ? opt.predicted
          : '';
      const matchSource = [
        candidate.label,
        candidate.description,
        opt?.title,
        opt?.description,
        opt?.text,
        opt?.relic_description,
        predictedText,
      ]
        .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
        .join(' ');
      if (matchSource) {
        for (const item of knowledge.matchEntities(matchSource, 6).items) {
          if (item.kind === 'cards') pushCard(item.id, item.title);
        }
      }
    }
  } else {
    const selfId = candidate.cardIds?.[0] ? normalizeSts2CardId(candidate.cardIds[0]) : undefined;
    if (decision === 'card_reward') {
      const rewardCards = state.card_reward?.cards as Array<Record<string, unknown>> | undefined;
      const rawCard = rewardCards?.[candidate.index] ?? rewardCards?.find(c => c.index === candidate.index);
      collectKeywords(rawCard?.keywords, selfId);
    } else if (decision === 'shop') {
      const shopItems = state.shop?.items as Array<Record<string, unknown>> | undefined;
      // 候选 index 是投影后的候选序号（可能插入了「移除一张卡牌」或过滤了买不起的商品），
      // 与 state.shop.items 的原始 index 并不对齐；必须按 card_id / 卡名精准回查商品。
      const headName = extractCandidateHeadName(candidate.label).replace(/\++$/u, '').trim();
      const rawItem = (selfId
        ? shopItems?.find(item => typeof item.card_id === 'string' && normalizeSts2CardId(item.card_id) === selfId)
        : undefined)
        ?? (headName
          ? shopItems?.find(item => {
              const itemName = String(item.card_name ?? item.name ?? '').replace(/\++$/u, '').trim();
              return Boolean(itemName) && itemName === headName;
            })
          : undefined);
      const itemCardId = typeof rawItem?.card_id === 'string' ? normalizeSts2CardId(rawItem.card_id) : selfId;
      collectKeywords(rawItem?.keywords, itemCardId);
    } else {
      const selectCards = state.card_select?.cards as Array<Record<string, unknown>> | undefined;
      const rawCard = selectCards?.[candidate.index] ?? selectCards?.find(c => c.index === candidate.index);
      const cardSelfId = typeof rawCard?.id === 'string' ? normalizeSts2CardId(rawCard.id) : selfId;
      collectKeywords(rawCard?.keywords, cardSelfId);
    }
  }

  if (collected.length === 0) return undefined;

  const results: ReferencedCardInfo[] = [];
  for (const item of collected.slice(0, 4)) {
    const basePreview = knowledge?.getCardPreview?.(item.id);
    const fallbackPreview = !basePreview ? knowledge?.getCardUpgradePreview?.(item.id) : undefined;
    const base = basePreview?.base ?? fallbackPreview?.base;
    const upgraded = basePreview?.upgraded ?? fallbackPreview?.upgraded;
    const fallbackDesc = item.description;
    const rawText = base?.text && !base.text.includes('没有中文描述') ? base.text : (fallbackDesc ?? base?.text);
    if (!base && !rawText) continue;

    const rarity = knowledge?.getCardRarity?.(item.id);
    const isAncientCard = Boolean(rarity) && /^Ancient$/iu.test(rarity!);
    const info: ReferencedCardInfo = {
      id: basePreview?.id ?? item.id,
      name: basePreview?.title || item.name || item.id,
      ...(rarity ? { rarity } : {}),
      ...(base?.cost ? { cost: base.cost } : {}),
      ...(base?.keywords?.length ? { keywords: base.keywords } : {}),
      ...(rawText ? { text: rawText } : {}),
      ...(isAncientCard ? { note: '先古牌(Ancient)不在普通卡牌奖励池，无法从常规选牌获得，按独有上限计' } : {}),
    };
    const baseKeywords = base?.keywords ?? [];
    const upgradedKeywords = upgraded?.keywords ?? [];
    const keywordsChanged = upgradedKeywords.length !== baseKeywords.length
      || upgradedKeywords.some((kw, idx) => kw !== baseKeywords[idx]);
    if (upgraded && (upgraded.cost !== base?.cost || keywordsChanged || (upgraded.text && upgraded.text !== rawText))) {
      info.upgraded = {
        ...(upgraded.cost && upgraded.cost !== base?.cost ? { cost: upgraded.cost } : {}),
        ...(keywordsChanged ? { keywords: upgradedKeywords } : {}),
        text: upgraded.text,
      };
    }
    results.push(info);
  }
  return results.length > 0 ? results : undefined;
}

/**
 * 营地「锻造」候选：牌组里所有可升级的牌按「牌名 + 升级态」去重后全量给出。
 * 牌组不带 `upgrade_*`，强化前后事实从源码索引回落；社区 smith_rate 只用于排序。
 *
 * 不做数量截断：同页 smith_rate 的极差常常只有十几点（真实牌组里 5% 与 7% 的差别
 * 落在噪声区间内），按它截断会把真正值得敲的核心牌砍出营地视野。
 */
function resolveRestSiteTopSmithCandidates(
  state: Sts2GameState,
  candidate: Sts2ChoiceCandidate,
  character: string,
  act: number,
  knowledge: Sts2LocalKnowledge | undefined,
  includeCommunityStats = true,
): TopSmithCandidateItem[] | undefined {
  if (candidate.index < 0) return undefined;
  const restOpt = (state.rest_site?.options ?? []).find((o, idx) => (o.index ?? idx) === candidate.index);
  const hint = `${restOpt?.id ?? ''} ${restOpt?.name ?? ''} ${candidate.label}`;
  if (!/smith|upgrade|锻造|升级/iu.test(hint)) return undefined;

  const deck = Array.isArray(state.player?.deck) ? state.player.deck : [];
  const seenKeys = new Set<string>();
  const scored: TopSmithCandidateItem[] = [];
  for (const card of deck) {
    if (!isSts2CardUpgradable(card)) continue;
    const rawId = String(card.id ?? '').trim();
    const name = String(card.name ?? '').trim();
    if (!rawId || !name) continue;
    // 同名同升级态只占一个坑：避免 3 张打击挤满列表，也不把「打击」与「打击+」「黯淡匕首+1/+2」混成一个。
    const upgradeLevel = typeof card.upgrades === 'number' && card.upgrades > 0
      ? card.upgrades
      : (card.is_upgraded === true ? 1 : 0);
    const nameKey = `${name.replace(/\++$/u, '').trim()}|${upgradeLevel}`;
    if (seenKeys.has(nameKey)) continue;
    seenKeys.add(nameKey);

    // 名单内改过牌面的卡不取旧敲率（升级变化本身也变了）；牌照样列出，只靠 upgrade_diff 说话。
    const staleStats = isStaleStatCardFor(knowledge, rawId, name);
    const slice = (!includeCommunityStats || staleStats)
      ? undefined
      : knowledge?.getCommunityCardSlice?.({
        cardId: rawId,
        character,
        act,
        scene: 'card_upgrade',
        isUpgraded: false,
      });
    const diff = buildSts2UpgradeDiffFromPreview(knowledge?.getCardUpgradePreview?.(rawId));
    const multiUpgradable = card.is_upgradable === true && upgradeLevel > 0;
    // 屏蔽旧统计不等于把牌从敲位候选里删掉：无统计的 115 改动牌与可多次升级牌仍留在列表末尾。
    if (!slice && !diff && !staleStats && !multiUpgradable) continue;
    scored.push({
      name,
      ...(slice ? {
        smith_rate: slice.rate,
        ...(typeof slice.act_wr_delta === 'number' ? { act_wr_delta: slice.act_wr_delta } : {}),
        ...(typeof slice.run_wr_delta === 'number' ? { run_wr_delta: slice.run_wr_delta } : {}),
        state: slice.state,
        ...(slice.cross_class_from ? {
          cross_class_from: slice.cross_class_from,
          note: crossClassCommunityNote(slice.cross_class_from),
        } : {}),
      } : {}),
      // 牌仍列出，但旧敲率换成中性占位，避免空白被读成「没人愿意敲」。
      ...(staleStats
        ? { note: staleStatCardNoteFor(knowledge) }
        : (!slice?.cross_class_from && multiUpgradable && !diff ? { note: '可无限强化（每次锻造继续叠加伤害）' } : {})),
      ...(diff ? { upgrade_diff: diff } : {}),
    });
  }
  if (!scored.length) return undefined;
  // 只排序、不截断：社区统计只决定先后，不决定谁能进视野。
  scored.sort((a, b) =>
    (b.smith_rate ?? -1) - (a.smith_rate ?? -1)
    || Number(Boolean(b.upgrade_diff)) - Number(Boolean(a.upgrade_diff)));
  return scored;
}

interface CardEnchantScaling {
  mode: 'fixed' | 'conditional' | 'dynamic';
  segments?: number;
  maxSegments?: number;
  label: string;
}

interface EventEnchantCarrierItem {
  name: string;
  cost: string;
  count?: number;
  scaling: string;
  gain?: string;
}

function escapeRegexLiteral(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 解析卡牌对伤害/格挡按段加算或乘算附魔的触发段数（仅依赖客观卡牌类型与清洗后的描述文本）。 */
function analyzeCardEnchantScaling(
  card: Sts2CardState,
  kind: 'damage' | 'block',
): CardEnchantScaling | null {
  const desc = cleanSts2CardDescription(String(card.description ?? ''));
  if (kind === 'block') {
    if (!/格挡|Block/iu.test(desc)) return null;
    // 跨多回合固定多段（如“获得5点格挡。在接下来的2个回合开始时，获得5点格挡。”）
    const multiTurnZh = /在接下来的\s*(\d+)\s*个回合(?:开始时)?[，,]?\s*获得\s*\d+\s*点格挡/u.exec(desc);
    const multiTurnEn = /next\s+(\d+)\s+turns?[^.]*?gain\s+\d+\s+Block/iu.exec(desc);
    if (/获得\s*\d+\s*点格挡|Gain\s+\d+\s+Block/iu.test(desc) && (multiTurnZh || multiTurnEn)) {
      const extraTurns = Number(multiTurnZh?.[1] ?? multiTurnEn?.[1] ?? 0);
      if (extraTurns > 0) {
        const segments = 1 + extraTurns;
        return { mode: 'fixed', segments, label: `${segments}段格挡(含后${extraTurns}回合)` };
      }
    }
    // 本回合 + 下回合固定双段（如“获得11点格挡。在下一回合获得5点格挡。”）
    const hasNextTurn = /(?:在)?下[一个]?回合[，,]?\s*获得\s*\d+\s*点格挡/u.test(desc)
      || /next\s+turn[^.]*?gain\s+\d+\s+Block/iu.test(desc);
    if (/获得\s*\d+\s*点格挡|Gain\s+\d+\s+Block/iu.test(desc) && hasNextTurn) {
      return { mode: 'fixed', segments: 2, label: '2段格挡(本回合+下回合)' };
    }
    // 单次多次固定多段（如“获得5点格挡两次”）
    const repeatBlockZh = /获得\s*\d+\s*点格挡\s*(?:两次|(\d+)\s*次)/u.exec(desc);
    const repeatBlockEn = /Gain\s+\d+\s+Block\s+(?:twice|(\d+)\s+times)/iu.exec(desc);
    if (repeatBlockZh || repeatBlockEn) {
      const n = Number(repeatBlockZh?.[1] ?? repeatBlockEn?.[1] ?? 2);
      if (n >= 2) return { mode: 'fixed', segments: n, label: `${n}段格挡` };
    }
    // 条件多段（如“如果你在本回合中曾给予过灾厄，则额外获得2次格挡”）
    const condBlockZh = /如果[^。]*?额外获得\s*(?:(\d+)\s*次|一次|\d+\s*点)格挡/u.exec(desc);
    if (condBlockZh) {
      const extra = condBlockZh[1] ? Number(condBlockZh[1]) : 1;
      const maxSegments = 1 + extra;
      return { mode: 'conditional', maxSegments, label: `1~${maxSegments}段格挡(条件)` };
    }
    // 动态多段（如“消耗手牌中所有非攻击牌，每张获得5点格挡”）
    if (/每(?:张|有|消耗|打出)[^。]*?(?:获得\s*\d+\s*点格挡|额外获得格挡)/u.test(desc)) {
      return { mode: 'dynamic', label: '动态多段格挡' };
    }
    return { mode: 'fixed', segments: 1, label: '1段格挡' };
  }

  // kind === 'damage'
  if ((card.type && card.type !== 'Attack') || (!/伤害|Damage/iu.test(desc) && card.type !== 'Attack')) {
    return null;
  }
  const fixedZh = /造成\s*\d+\s*点伤害\s*(?:两次|(\d+)\s*次)/u.exec(desc);
  const fixedEn = /deal\s+\d+\s+damage\s+(?:twice|(\d+)\s+times)/iu.exec(desc);
  if (fixedZh || fixedEn) {
    const n = Number(fixedZh?.[1] ?? fixedEn?.[1] ?? 2);
    if (n >= 2) return { mode: 'fixed', segments: n, label: `${n}段攻击` };
  }
  if (/造成\s*\d+\s*点伤害\s*X\s*次/iu.test(desc) || /deal\s+\d+\s+damage\s+X\s+times/iu.test(desc)) {
    return { mode: 'dynamic', label: 'X段攻击' };
  }
  const condAtkZh = /如果[^。]*?(?:攻击|命中|造成[^。]*?伤害)\s*(?:两次|(\d+)\s*次)/u.exec(desc);
  if (condAtkZh) {
    const n = condAtkZh[1] ? Number(condAtkZh[1]) : 2;
    if (n >= 2) return { mode: 'conditional', maxSegments: n, label: `1~${n}段攻击(条件)` };
  }
  if (/(?:每有|每张|每打出|每获得|每使用)[^。]*?(?:造成[^。]*?伤害|额外命中|额外造成一次伤害)/u.test(desc)) {
    return { mode: 'dynamic', label: '动态多段攻击' };
  }
  return { mode: 'fixed', segments: 1, label: '1段攻击' };
}

/** 根据附魔 Hook 语义、数值与卡牌触发段数格式化单次收益摘要。 */
function formatCardEnchantGain(
  enchant: Sts2EnchantHookInfo,
  amount: number | undefined,
  scaling: CardEnchantScaling,
  kind: 'damage' | 'block',
): string | undefined {
  const unit = kind === 'block' ? '格挡' : '伤害';
  const hook = kind === 'block' ? enchant.semantics.block_hook : enchant.semantics.damage_hook;
  const expr = kind === 'block' ? enchant.semantics.block_value : enchant.semantics.damage_value;
  const mult = kind === 'block' ? enchant.semantics.block_multiplier : enchant.semantics.multiplier;
  let text: string | undefined;

  if (hook === 'additive' && expr === 'base.Amount' && typeof amount === 'number' && amount > 0) {
    if (scaling.mode === 'fixed' && (scaling.segments ?? 1) >= 2) {
      text = `+${amount * scaling.segments!}${unit}(每段+${amount}×${scaling.segments}段)`;
    } else if (scaling.mode === 'fixed') {
      text = `+${amount}${unit}`;
    } else if (scaling.mode === 'conditional' && scaling.maxSegments) {
      text = `+${amount}~+${amount * scaling.maxSegments}${unit}(条件每段+${amount})`;
    } else if (scaling.mode === 'dynamic') {
      text = `每段+${amount}${unit}(随段数叠加)`;
    }
  } else if (hook === 'multiplicative' && typeof mult === 'number' && mult > 0) {
    if (scaling.mode !== 'fixed' || (scaling.segments ?? 1) >= 2) {
      text = `每段${unit}×${mult}(多段均生效)`;
    } else {
      text = `${unit}×${mult}`;
    }
  }

  if (!text) return undefined;
  return enchant.semantics.expires_after_card_play ? `${text}(仅首打生效)` : text;
}

/** 格式化载体费用（兼容储君星费，如 `0费+2星`）。 */
function formatCompactCarrierCost(card: Sts2CardState): string {
  const baseCost = card.cost === undefined || card.cost === null || String(card.cost).trim() === ''
    ? '?'
    : String(card.cost).trim();
  const starRaw = card.star_cost;
  const starNum = starRaw === undefined || starRaw === null || String(starRaw).trim() === ''
    ? 0
    : Number(starRaw);
  const costText = `${baseCost}费`;
  return Number.isFinite(starNum) && starNum > 0 ? `${costText}+${starNum}星` : costText;
}

function parseCarrierNumericCost(card: Sts2CardState): number {
  const n = Number(card.cost);
  return Number.isFinite(n) && n >= 0 ? n : 99;
}

/**
 * 事件页自选牌库附魔选项（如《自助指南》锋利2 vs 灵巧2）的合法载体摘要：
 * 把牌库里对应牌型且符合附魔条件（排除无格挡技能牌与已有附魔牌）的载体及多段触发收益直接列出，
 * 避免模型在低推理档位下漏扫“本回合+下回合格挡”这类隐式多段牌。
 */
function resolveEventEnchantCarriers(
  state: Sts2GameState,
  candidate: Sts2ChoiceCandidate,
  knowledge: Sts2LocalKnowledge | undefined,
): EventEnchantCarrierItem[] | undefined {
  if (candidate.index < 0 || !knowledge?.findMentionedEnchants) return undefined;
  const eventOpt = (state.event?.options ?? []).find((o, idx) => (o.index ?? idx) === candidate.index);
  const optionText = [candidate.label, eventOpt?.title, eventOpt?.description].filter(Boolean).join(' ');
  if (!optionText || !/附魔|enchant/iu.test(optionText)) return undefined;
  // 排除未来奖励牌附魔（不作用于当前牌库）
  if (/之后的.*卡牌奖励|第一次卡牌奖励/u.test(optionText)) return undefined;
  if (!/选择|附魔一张|附魔\d+张|牌组中|所有的[“"']?防御/u.test(optionText)) return undefined;

  const mentioned = knowledge.findMentionedEnchants([optionText]);
  const enchant = mentioned.find(item => Boolean(item.semantics.damage_hook || item.semantics.block_hook));
  if (!enchant) return undefined;
  const kind: 'damage' | 'block' = enchant.semantics.block_hook ? 'block' : 'damage';

  // 解析附魔层数/数值：先读选项文本，再回落关键词说明
  let amount: number | undefined;
  const titleMatch = new RegExp(`${escapeRegexLiteral(enchant.title)}\\s*(\\d+)`, 'u').exec(optionText);
  if (titleMatch) {
    amount = Number(titleMatch[1]);
  } else {
    const keywords = Array.isArray((eventOpt as { keywords?: Array<{ name?: string; description?: string }> } | undefined)?.keywords)
      ? (eventOpt as { keywords: Array<{ name?: string; description?: string }> }).keywords
      : [];
    const matchedKw = keywords.find(k => String(k.name ?? '').trim() === enchant.title);
    const kwMatch = /(\d+)\s*点/u.exec(String(matchedKw?.description ?? ''));
    if (kwMatch) amount = Number(kwMatch[1]);
  }

  // 解析牌型约束
  const onlyDefend = enchant.id === 'GOOPY' || /所有的[“"']?防御/u.test(optionText);
  const requiredType: 'Attack' | 'Skill' | 'Power' | null = onlyDefend
    ? null
    : /攻击牌|Attack/iu.test(optionText)
      ? 'Attack'
      : /技能牌|Skill/iu.test(optionText)
        ? 'Skill'
        : /能力牌|Power/iu.test(optionText)
          ? 'Power'
          : (kind === 'damage' ? 'Attack' : null);

  const deck = Array.isArray(state.player?.deck) ? state.player.deck : [];
  const grouped = new Map<string, {
    item: EventEnchantCarrierItem;
    count: number;
    scaling: CardEnchantScaling;
    isBasic: boolean;
    isGenericBasic: boolean;
    costNum: number;
  }>();

  for (const card of deck) {
    if ((card.enchantments?.length ?? 0) > 0) continue;
    const rawId = String(card.id ?? '').trim();
    const rawName = String(card.name ?? '').trim();
    if (!rawName) continue;
    if (onlyDefend) {
      if (!/^DEFEND(?:_|$)/iu.test(rawId) && !/^防御\+*$/u.test(rawName)) continue;
    } else if (requiredType && card.type && card.type !== requiredType) {
      continue;
    }
    const scaling = analyzeCardEnchantScaling(card, kind);
    if (!scaling) continue;

    const upgradeLevel = typeof card.upgrades === 'number' && card.upgrades > 0
      ? card.upgrades
      : (card.is_upgraded === true ? 1 : 0);
    const baseName = rawName.replace(/\++$/u, '').trim();
    const key = `${baseName}|${upgradeLevel}`;
    const existing = grouped.get(key);
    if (existing) {
      existing.count += 1;
      existing.item.count = existing.count;
      continue;
    }
    const isGenericBasic = /^(?:STRIKE|DEFEND)(?:_|$)/iu.test(rawId) || /^(?:打击|防御)\+*$/u.test(rawName);
    const isBasic = isGenericBasic || card.rarity === 'Basic';
    const gain = formatCardEnchantGain(enchant, amount, scaling, kind);
    grouped.set(key, {
      item: {
        name: rawName,
        cost: formatCompactCarrierCost(card),
        scaling: scaling.label,
        ...(gain ? { gain } : {}),
      },
      count: 1,
      scaling,
      isBasic,
      isGenericBasic,
      costNum: parseCarrierNumericCost(card),
    });
  }

  if (!grouped.size) return undefined;

  const rankTier = (s: CardEnchantScaling): number => {
    if (s.mode === 'fixed' && (s.segments ?? 1) >= 2) return 0;
    if (s.mode === 'conditional' || s.mode === 'dynamic') return 1;
    return 2;
  };
  const sorted = [...grouped.values()].sort((a, b) =>
    rankTier(a.scaling) - rankTier(b.scaling)
    || (b.scaling.segments ?? 0) - (a.scaling.segments ?? 0)
    || Number(a.isBasic) - Number(b.isBasic)
    || a.costNum - b.costNum
    || a.item.name.localeCompare(b.item.name, 'zh-CN'));

  const result: EventEnchantCarrierItem[] = [];
  let genericBasicCount = 0;
  for (const entry of sorted) {
    if (entry.isGenericBasic) {
      if (genericBasicCount >= 1) continue;
      genericBasicCount += 1;
    }
    result.push(entry.item);
  }
  return result.length ? result : undefined;
}

function collectStructuredPredictedRelics(
  source: unknown,
  knowledge?: LocalSts2DecisionDeps['knowledge'],
): Array<{ relicId: string; name?: string }> {
  if (!source || typeof source !== 'object') return [];
  const obj = source as Record<string, unknown>;
  const entries: unknown[] = [];
  if (Array.isArray(obj.predicted_structured)) entries.push(...obj.predicted_structured);
  if (Array.isArray(obj.ancient_prediction)) entries.push(...obj.ancient_prediction);
  else if (obj.ancient_prediction && typeof obj.ancient_prediction === 'object') entries.push(obj.ancient_prediction);
  const out: Array<{ relicId: string; name?: string }> = [];
  const seen = new Set<string>();
  for (const raw of entries) {
    if (!raw || typeof raw !== 'object') continue;
    const rec = raw as Record<string, unknown>;
    const type = String(rec.PredictionType ?? rec.type ?? '').trim();
    if (type !== 'RelicResult') continue;
    const rawName = typeof (rec.RelicName ?? rec.name) === 'string'
      ? String(rec.RelicName ?? rec.name).trim()
      : '';
    const rawId = typeof (rec.RelicId ?? rec.id) === 'string'
      ? String(rec.RelicId ?? rec.id).trim()
      : '';
    const relicId = rawId || (rawName ? (knowledge?.resolveRelicIdByName?.(rawName) ?? '') : '');
    if (!relicId) continue;
    const norm = relicId.trim().replace(/^RELIC[.:]/iu, '').toUpperCase();
    if (seen.has(norm)) continue;
    seen.add(norm);
    out.push({ relicId, ...(rawName ? { name: rawName } : {}) });
  }
  return out;
}

/** 预测里出现的惩罚牌（诅咒/状态）名字白名单：只做身份标注，不评严重度，严重度由模型自行判断。 */
const PENALTY_PREDICTION_CARD_NAME_RE = /^(?:悔恨|羞耻|疑虑|愧疚|痛苦|笨拙|受伤|腐朽|凡庸|虚空|伤口|粘液|灼伤|晕眩|苦恼|疼痛|寄生|缠绕|霉运|贪婪|执迷|愚行|绝望|罪恶|怀疑|折磨|悲伤|悲哀|剧痛|疾病|疯狂|诅咒|污秽)$/u;

type PredictedCardRole = 'reward' | 'upgrade' | 'downgrade' | 'transform' | 'penalty';

interface PredictedCardRecord {
  id: string;
  name: string;
  isUpgraded: boolean;
  penalty: boolean;
}

interface StructuredPredictionSet {
  cards: PredictedCardRecord[];
  bundles: Array<{ cards: PredictedCardRecord[] }>;
  relics: Array<{ relicId: string; name?: string }>;
  potionCount: number;
  hasTransformResultSet: boolean;
  hasPredictionText: boolean;
}

const EMPTY_STRUCTURED_PREDICTIONS: StructuredPredictionSet = {
  cards: [],
  bundles: [],
  relics: [],
  potionCount: 0,
  hasTransformResultSet: false,
  hasPredictionText: false,
};

function collectPredictionEntries(source: unknown): unknown[] {
  if (!source || typeof source !== 'object') return [];
  const obj = source as Record<string, unknown>;
  const entries: unknown[] = [];
  if (Array.isArray(obj.predicted_structured)) entries.push(...obj.predicted_structured);
  if (Array.isArray(obj.ancient_prediction)) entries.push(...obj.ancient_prediction);
  else if (obj.ancient_prediction && typeof obj.ancient_prediction === 'object') entries.push(obj.ancient_prediction);
  return entries;
}

function toPredictedCardRecord(rawCard: unknown): PredictedCardRecord | null {
  if (!rawCard || typeof rawCard !== 'object') return null;
  const card = rawCard as Record<string, unknown>;
  const id = typeof card.id === 'string' ? card.id.trim() : '';
  const name = typeof card.name === 'string' ? card.name.trim() : id;
  if (!id) return null;
  const isUpgraded = card.is_upgraded === true
    || (typeof card.upgrades === 'number' && card.upgrades > 0)
    || /\+$/u.test(name);
  const rarity = typeof card.rarity === 'string' ? card.rarity.trim().toLowerCase() : '';
  const type = typeof card.type === 'string' ? card.type.trim().toLowerCase() : '';
  const baseName = name.replace(/\++$/u, '').trim();
  const penalty = rarity === 'curse' || rarity === 'status'
    || type === 'curse' || type === 'status'
    || PENALTY_PREDICTION_CARD_NAME_RE.test(baseName);
  return { id, name, isUpgraded, penalty };
}

/**
 * 统一解析事件/先古选项的预测结构：CardResult、CardBundle（按包分组）、TransformResultSet（变化结果集）、
 * RelicResult、PotionResult 与纯文本 PredictionText。诅咒/状态牌保留并标 penalty，不从这里剔除。
 */
function collectStructuredPredictions(
  source: unknown,
  knowledge?: LocalSts2DecisionDeps['knowledge'],
): StructuredPredictionSet {
  const result: StructuredPredictionSet = {
    cards: [],
    bundles: [],
    relics: [],
    potionCount: 0,
    hasTransformResultSet: false,
    hasPredictionText: false,
  };
  const seenCards = new Set<string>();
  const seenRelics = new Set<string>();
  const pushCard = (rawCard: unknown, target: PredictedCardRecord[]) => {
    const card = toPredictedCardRecord(rawCard);
    if (!card) return;
    const key = `${card.id.toUpperCase()}#${card.isUpgraded ? '1' : '0'}`;
    if (seenCards.has(key)) return;
    seenCards.add(key);
    target.push(card);
  };
  for (const raw of collectPredictionEntries(source)) {
    if (!raw || typeof raw !== 'object') continue;
    const rec = raw as Record<string, unknown>;
    const type = String(rec.PredictionType ?? rec.type ?? '').trim();
    if (type === 'CardResult') {
      pushCard(rec.Card ?? rec.card, result.cards);
    } else if (type === 'CardBundle') {
      const cards = Array.isArray(rec.Cards) ? rec.Cards : Array.isArray(rec.cards) ? rec.cards : [];
      const bundleCards: PredictedCardRecord[] = [];
      for (const c of cards) pushCard(c, bundleCards);
      if (bundleCards.length > 0) result.bundles.push({ cards: bundleCards });
    } else if (type === 'TransformResultSet') {
      result.hasTransformResultSet = true;
      const cards = Array.isArray(rec.Cards) ? rec.Cards : Array.isArray(rec.cards) ? rec.cards : [];
      for (const c of cards) pushCard(c, result.cards);
    } else if (type === 'RelicResult') {
      const rawName = typeof (rec.RelicName ?? rec.name) === 'string'
        ? String(rec.RelicName ?? rec.name).trim()
        : '';
      const rawId = typeof (rec.RelicId ?? rec.id) === 'string'
        ? String(rec.RelicId ?? rec.id).trim()
        : '';
      const relicId = rawId || (rawName ? (knowledge?.resolveRelicIdByName?.(rawName) ?? '') : '');
      if (!relicId) continue;
      const norm = relicId.trim().replace(/^RELIC[.:]/iu, '').toUpperCase();
      if (seenRelics.has(norm)) continue;
      seenRelics.add(norm);
      result.relics.push({ relicId, ...(rawName ? { name: rawName } : {}) });
    } else if (type === 'PotionResult') {
      result.potionCount += 1;
    } else if (type === 'PredictionText') {
      result.hasPredictionText = true;
    }
  }
  return result;
}

type PredictionKind =
  | 'fixed_gain'
  | 'choose_k'
  | 'choose_bundle'
  | 'transform'
  | 'upgrade'
  | 'downgrade'
  | 'relic_gain'
  | 'potion_gain'
  | 'mixed'
  | 'unknown';

interface PredictionSemantics {
  kind: PredictionKind;
  choose_count?: number;
  choose_any?: boolean;
  skippable?: boolean;
  bundle_count?: number;
  bundle_size?: number;
  remove_count?: number;
  effects?: string[];
}

function parseZhNumber(raw: string): number {
  const trimmed = raw.trim();
  if (/^\d+$/u.test(trimmed)) return Math.max(1, Number(trimmed));
  const digits: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
  if (trimmed === '十') return 10;
  if (trimmed.startsWith('十') && trimmed.length === 2) return 10 + (digits[trimmed[1]!] ?? 0);
  if (trimmed.length === 2 && trimmed[1] === '十') return (digits[trimmed[0]!] ?? 1) * 10;
  return digits[trimmed] ?? 1;
}

/** 从选项文本里提取可读的代价/附赠标签（受伤、诅咒、失血、失金币、失药水、药水/遗物附赠等）。 */
function extractPredictionEffects(text: string): string[] {
  const out: string[] = [];
  const push = (label: string) => {
    if (label && !out.includes(label)) out.push(label);
  };
  const addCard = text.match(/将([一两二三四五六七八九十\d]*)张?([^，。；,]+?)加入你的牌组/u);
  if (addCard) {
    const count = parseZhNumber(addCard[1] || '1');
    const raw = addCard[2].trim();
    if (/受伤|诅咒|悔恨|羞耻|疑虑|愧疚|笨拙|腐朽|凡庸|虚空|伤口|粘液|灼伤|晕眩|苦恼|疼痛|寄生|缠绕|霉运|贪婪|执迷|愚行|绝望|罪恶|怀疑|折磨|悲伤|剧痛|疾病|疯狂/u.test(raw)) {
      push(`加入${count}张${raw}`);
    }
  }
  if (/额外将一对打击和防御/u.test(text)) push('额外加入1对打击和防御');
  const loseMaxHp = text.match(/失去\s*(\d+)\s*点最大生命/u);
  if (loseMaxHp) push(`失去${loseMaxHp[1]}点最大生命`);
  const loseHp = text.match(/失去\s*(\d+)\s*点生命/u);
  if (loseHp) push(`失去${loseHp[1]}点生命`);
  if (/失去所有金币/u.test(text)) push('失去所有金币');
  else {
    const loseGold = text.match(/(?:失去|支付)\s*(\d+)\s*(?:金币|金)/u);
    if (loseGold) push(`失去${loseGold[1]}金币`);
  }
  if (/失去[^，。；]*药水/u.test(text)) push('失去1瓶药水');
  const gainPotions = text.match(/([一两二三四五六七八九十\d]*)瓶随机药水/u);
  if (gainPotions) push(`获得${parseZhNumber(gainPotions[1] || '1')}瓶随机药水`);
  const gainPotionSlots = text.match(/([一两二三四五六七八九十\d]*)个药水栏位/u);
  if (gainPotionSlots) push(`获得${parseZhNumber(gainPotionSlots[1] || '1')}个药水栏位`);
  if (/移除[一两二三四五六七八九十\d]*张牌/u.test(text)) push('移除1张牌');
  if (/降级\s*[一两二三四五六七八九十\d]+\s*张/u.test(text) && /升级\s*[一两二三四五六七八九十\d]+\s*张/u.test(text)) {
    const down = text.match(/降级\s*([一两二三四五六七八九十\d]+)\s*张/u);
    if (down) push(`降级${parseZhNumber(down[1])}张牌`);
  }
  return out;
}

/**
 * 预测语义分类：不按遗物名特判，只按「预测结构 + 选项文案」推断获取方式。
 * 多张 CardResult 默认按多选一（缺省选 1，文案「选择 N 张」取 N），所以药水的未来等 3 选 1 会自然落成 choose_k。
 */
function inferPredictionSemantics(
  text: string,
  preds: StructuredPredictionSet,
): PredictionSemantics | undefined {
  const effects = extractPredictionEffects(text);
  const cardCount = preds.cards.length;
  const bundleCount = preds.bundles.length;
  const relicCount = preds.relics.length;
  const potionCount = preds.potionCount;
  if (cardCount === 0 && bundleCount === 0 && relicCount === 0 && potionCount === 0
    && !preds.hasPredictionText && effects.length === 0) {
    return undefined;
  }
  const base: PredictionSemantics = { kind: 'unknown' };
  if (effects.length > 0) base.effects = effects;
  const allCardsPenalty = cardCount > 0 && preds.cards.every(card => card.penalty);
  const isUpgradeText = /升级/u.test(text) && !/获得/u.test(text);
  const isDowngradeText = /降级/u.test(text) && !/获得/u.test(text);
  const isTransformText = preds.hasTransformResultSet || /变化|变形/u.test(text);

  if (isTransformText && cardCount > 0 && bundleCount === 0 && relicCount === 0) {
    let removeCount = cardCount;
    let explicitCount = false;
    const selectTransform = text.match(/选择\s*([一两二三四五六七八九十\d]+)\s*张牌?进行变化/u);
    const changeCount = text.match(/变化\s*([一两二三四五六七八九十\d]+)\s*张/u);
    if (selectTransform) {
      removeCount = parseZhNumber(selectTransform[1]);
      explicitCount = true;
    } else if (changeCount) {
      removeCount = parseZhNumber(changeCount[1]);
      explicitCount = true;
    }
    if (/变化所有/u.test(text)) removeCount = cardCount;
    if (/变化[^。]*和[^。]*张/u.test(text)) removeCount = cardCount;
    if (!explicitCount && /选择[^。；]*变化/u.test(text)) removeCount = 1;
    return { ...base, kind: 'transform', remove_count: Math.max(1, removeCount) };
  }

  if ((isUpgradeText || isDowngradeText) && cardCount > 0 && bundleCount === 0 && relicCount === 0) {
    const kind: PredictionKind = isUpgradeText ? 'upgrade' : 'downgrade';
    return { ...base, kind };
  }

  if (bundleCount > 0 && cardCount === 0 && relicCount === 0) {
    return {
      ...base,
      kind: 'choose_bundle',
      bundle_count: bundleCount,
      bundle_size: preds.bundles[0]?.cards.length,
    };
  }

  if (cardCount > 0 && bundleCount === 0 && relicCount === 0) {
    if (allCardsPenalty) return { ...base, kind: 'mixed' };
    if (cardCount === 1) return { ...base, kind: 'fixed_gain' };
    const chooseAny = /任意数量/u.test(text);
    const skippable = /可跳过|跳过|卡牌奖励/u.test(text);
    let chooseCount = 1;
    const fromChoose = text.match(/从\s*\d+\s*张[^。；]*?选择\s*([一两二三四五六七八九十\d]+)\s*张/u);
    const pickChoose = text.match(/(?:选择|选出|选)\s*([一两二三四五六七八九十\d]+)\s*张/u);
    if (fromChoose) chooseCount = parseZhNumber(fromChoose[1]);
    else if (pickChoose) chooseCount = parseZhNumber(pickChoose[1]);
    return {
      ...base,
      kind: 'choose_k',
      ...(chooseAny ? { choose_any: true } : { choose_count: Math.min(chooseCount, cardCount) }),
      ...(skippable ? { skippable: true } : {}),
    };
  }

  if (relicCount > 0) {
    if (cardCount > 0 && !allCardsPenalty) return { ...base, kind: 'mixed' };
    if (potionCount > 0 || bundleCount > 0) return { ...base, kind: 'mixed' };
    if (relicCount > 1 && /选择|挑/u.test(text)) return { ...base, kind: 'choose_k', choose_count: 1 };
    return { ...base, kind: 'relic_gain' };
  }

  if (potionCount > 0 && cardCount === 0 && bundleCount === 0) {
    return { ...base, kind: 'potion_gain' };
  }
  if (cardCount > 0 || bundleCount > 0) {
    return { ...base, kind: 'mixed' };
  }
  return base;
}

function resolveCandidateRelicInfo(
  decision: string,
  state: Sts2GameState,
  candidate: Sts2ChoiceCandidate,
  knowledge?: LocalSts2DecisionDeps['knowledge'],
): { relicId?: string; name?: string } | null {
  if (candidate.index < 0) return null;
  const rawName = extractCandidateHeadName(candidate.label);
  const candExtra = candidate as Sts2ChoiceCandidate & { relicIds?: string[]; relicId?: string };
  const explicitRelicId = candExtra.relicIds?.[0] ?? candExtra.relicId;
  if (explicitRelicId) return { relicId: explicitRelicId, name: rawName || undefined };

  if (decision === 'boss_relic' || decision === 'relic_select') {
    const relicSelect = (state as unknown as {
      relic_select?: { relics?: Array<Record<string, unknown>> };
    }).relic_select;
    const selectRelics = relicSelect?.relics ?? [];
    const relicNameOf = (item: Record<string, unknown>) =>
      String(item.name ?? (item.relic as { name?: unknown } | undefined)?.name ?? '').trim();
    const relicIdOf = (item: Record<string, unknown>) =>
      String(item.id ?? (item.relic as { id?: unknown } | undefined)?.id ?? '').trim();
    const matched = (rawName ? selectRelics.find(item => relicNameOf(item) === rawName) : undefined)
      ?? selectRelics[candidate.index];
    if (matched) {
      const name = relicNameOf(matched) || rawName || undefined;
      const relicId = relicIdOf(matched) || (name ? knowledge?.resolveRelicIdByName?.(name) : undefined);
      return {
        ...(relicId ? { relicId } : {}),
        ...(name ? { name } : {}),
      };
    }
  }

  if (decision === 'shop') {
    if (/离开商店|不购买|移除一张卡牌|删牌/u.test(candidate.label)
      || /[（(](?:card|potion|removal|remove|service)[，,）)]/iu.test(candidate.label)) {
      return null;
    }
    const isRelicLabeled = /[（(]relic[，,）)]/iu.test(candidate.label);
    const shop = state.state_type === 'fake_merchant' ? state.fake_merchant?.shop : state.shop;
    const shopItems = shop?.items ?? [];
    const shopSlot = candidate.actions?.find(action =>
      action.action === 'shop_purchase' && typeof action.index === 'number')?.index;
    // 商店候选 index 是投影后的顺序号（可能插入移除项/过滤买不起商品），与 shop.items 原始 index 不对齐；
    // 只按名称精准匹配，或按候选动作携带的真实商店槽位回查，禁止裸按候选 index 对商品 index。
    const matchedItem = (rawName
      ? shopItems.find(item => item.category === 'relic' && Boolean(item.relic_id) && item.relic_name?.trim() === rawName)
      : undefined)
      ?? (shopSlot !== undefined
        ? shopItems.find(item => item.category === 'relic' && Boolean(item.relic_id) && item.index === shopSlot)
        : undefined);
    if (matchedItem) {
      const predRelic = !matchedItem.relic_id
        ? collectStructuredPredictedRelics(matchedItem, knowledge)[0]
        : undefined;
      const relicId = matchedItem.relic_id || predRelic?.relicId;
      return {
        ...(relicId ? { relicId } : {}),
        name: matchedItem.relic_name ?? predRelic?.name ?? (rawName || undefined),
      };
    }
    const shopRelics = shop?.relics ?? [];
    const matchedLegacy = (rawName
      ? shopRelics.find(r => Boolean(r.relic?.id || (r.relic?.name ?? r.name)?.trim()) && (r.relic?.name ?? r.name)?.trim() === rawName)
      : undefined)
      ?? (shopSlot !== undefined
        ? shopRelics.find(r => Boolean(r.relic?.id || (r.relic?.name ?? r.name)?.trim()) && r.index === shopSlot)
        : undefined);
    if (matchedLegacy) {
      const legacyName = matchedLegacy.relic?.name ?? matchedLegacy.name ?? (rawName || undefined);
      const relicId = matchedLegacy.relic?.id ?? knowledge?.resolveRelicIdByName?.(legacyName);
      return { ...(relicId ? { relicId } : {}), name: legacyName };
    }
    if (isRelicLabeled) {
      const resolvedId = knowledge?.resolveRelicIdByName?.(rawName);
      return { ...(resolvedId ? { relicId: resolvedId } : {}), name: rawName || undefined };
    }
    return null;
  }

  if (RELIC_ONLY_DECISIONS.has(decision)) {
    const treasureRelics = state.treasure?.relics ?? [];
    const treasureRelic = (rawName ? treasureRelics.find(r => r.name?.trim() === rawName) : undefined)
      ?? treasureRelics.find((r, idx) => (r.index ?? idx) === candidate.index);
    if (treasureRelic) {
      const predRelic = !treasureRelic.id
        ? collectStructuredPredictedRelics(treasureRelic, knowledge)[0]
        : undefined;
      const name = treasureRelic.name ?? predRelic?.name ?? (rawName || undefined);
      const relicId = treasureRelic.id ?? predRelic?.relicId ?? knowledge?.resolveRelicIdByName?.(name);
      return { ...(relicId ? { relicId } : {}), name };
    }

    const rewardItems = state.rewards?.items ?? [];
    const rewardRelic = (rawName
      ? rewardItems.find(item => item.type === 'relic' && item.relic?.name?.trim() === rawName)
      : undefined)
      ?? rewardItems.find((item, idx) => item.type === 'relic' && (item.index ?? idx) === candidate.index);
    if (rewardRelic?.relic) {
      const predRelic = !rewardRelic.relic.id
        ? collectStructuredPredictedRelics(rewardRelic, knowledge)[0]
        : undefined;
      const name = rewardRelic.relic.name ?? predRelic?.name ?? (rawName || undefined);
      const relicId = rewardRelic.relic.id ?? predRelic?.relicId ?? knowledge?.resolveRelicIdByName?.(name);
      return { ...(relicId ? { relicId } : {}), name };
    }

    if (candidate.cardIds?.[0]) return { relicId: candidate.cardIds[0], name: rawName || undefined };
    if (rawName) {
      const resolvedId = knowledge?.resolveRelicIdByName?.(rawName);
      return { ...(resolvedId ? { relicId: resolvedId } : {}), name: rawName };
    }
    return null;
  }
  return null;
}

type EventOptionItem = NonNullable<NonNullable<Sts2GameState['event']>['options']>[number];

/** 定位候选对应的事件原始选项：优先按 index，未命中时对「观察：附魔打击/防御」这类展开项按唯一前缀回查。 */
function resolveEventOptionForCandidate(
  state: Sts2GameState,
  candidate: Sts2ChoiceCandidate,
): { eventOpt?: EventOptionItem; isExpandedPrediction: boolean } {
  if (candidate.index < 0) return { isExpandedPrediction: false };
  const options = state.event?.options ?? [];
  // 展开合成候选（如滑脚木桥的坚持 N 次、附魔打击/防御分支）的 index 是合成序号，
  // 优先用候选动作里绑定的原始选项序号回查；不能再按合成 index 或标题前缀硬猜。
  const boundOptionIndex = candidate.actions?.find(action =>
    action.action === 'choose_event_option' && typeof action.index === 'number')?.index;
  if (typeof boundOptionIndex === 'number') {
    const bound = options.find((opt, pos) => (opt.index ?? pos) === boundOptionIndex);
    if (bound) return { eventOpt: bound, isExpandedPrediction: boundOptionIndex !== candidate.index };
  }
  const byIndex = options.find((opt, pos) => (opt.index ?? pos) === candidate.index);
  if (byIndex) return { eventOpt: byIndex, isExpandedPrediction: false };

  const prefix = candidate.label.split(/[：:\-—]/u)[0]?.trim();
  if (!prefix) return { isExpandedPrediction: false };
  const byTitle = options.filter(opt => opt.title?.trim() === prefix);
  if (byTitle.length === 1) {
    return { eventOpt: byTitle[0], isExpandedPrediction: true };
  }
  return { isExpandedPrediction: false };
}

/** 解析 Spire Codex 事件选项 ID：支持滑桥展开计数与药水的未来按药水稀有度拆分。 */
function resolveSpireCodexEventOptionId(
  eventId: string | undefined,
  eventOpt: EventOptionItem | undefined,
  candidate: Sts2ChoiceCandidate,
): { optionId?: string; isExpandedPlan?: boolean } {
  const rawEv = eventId?.trim() ?? '';
  const eventKey = (rawEv.includes('.') ? rawEv.slice(rawEv.lastIndexOf('.') + 1) : rawEv)
    .replace(/^EVENT\./i, '')
    .trim()
    .toUpperCase();
  const rawOpt = String((eventOpt as { option_id?: unknown; id?: unknown } | undefined)?.option_id
    ?? (eventOpt as { id?: unknown } | undefined)?.id ?? '').trim();

  if (eventKey === 'SLIPPERY_BRIDGE') {
    const holdMatch = candidate.label.match(/坚持\s*(\d+)\s*次/u);
    if (holdMatch) {
      const count = Number(holdMatch[1]);
      if (Number.isFinite(count) && count >= 1) {
        return {
          optionId: count <= 7 ? `HOLD_ON_${count - 1}` : 'HOLD_ON_LOOP',
          isExpandedPlan: true,
        };
      }
    }
    if (/立即移除/u.test(candidate.label)) {
      return { optionId: 'OVERCOME', isExpandedPlan: true };
    }
  }

  if (!rawOpt) return {};

  if (eventKey === 'THE_FUTURE_OF_POTIONS') {
    const optTail = (rawOpt.includes('.options.')
      ? rawOpt.slice(rawOpt.lastIndexOf('.options.') + '.options.'.length)
      : rawOpt.includes('.')
        ? rawOpt.slice(rawOpt.lastIndexOf('.') + 1)
        : rawOpt).trim().toUpperCase();
    if (optTail === 'POTION') {
      const hint = `${eventOpt?.title ?? ''} ${eventOpt?.description ?? ''} ${candidate.label}`;
      if (/罕见|\buncommon\b/iu.test(hint)) return { optionId: 'POTION_UNCOMMON' };
      if (/稀有|\brare\b/iu.test(hint)) return { optionId: 'POTION_RARE' };
      if (/普通|\bcommon\b/iu.test(hint)) return { optionId: 'POTION_COMMON' };
      if (/事件|\bevent\b/iu.test(hint)) return { optionId: 'POTION_EVENT' };
      if (/衍生|标记|\btoken\b/iu.test(hint)) return { optionId: 'POTION_TOKEN' };
    }
  }

  return { optionId: rawOpt };
}

function hasNonEmptyPredictionValue(val: unknown): boolean {
  if (typeof val === 'string') return val.trim().length > 0;
  if (Array.isArray(val)) {
    return val.some(item => (typeof item === 'string' ? item.trim().length > 0 : Boolean(item && typeof item === 'object')));
  }
  return Boolean(val && typeof val === 'object' && Object.keys(val as Record<string, unknown>).length > 0);
}

function isResolvedAncientPredictionEntry(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const rec = raw as Record<string, unknown>;
  const hasName = hasNonEmptyPredictionValue(rec.display_name) || hasNonEmptyPredictionValue(rec.relic_name);
  if (rec.OutcomeStatus === 'EXPLICIT_UNRESOLVED' && !hasName) return false;
  return hasName
    || hasNonEmptyPredictionValue(rec.name)
    || hasNonEmptyPredictionValue(rec.description)
    || hasNonEmptyPredictionValue(rec.card_id)
    || hasNonEmptyPredictionValue(rec.cardId)
    || hasNonEmptyPredictionValue(rec.relic_id)
    || hasNonEmptyPredictionValue(rec.id)
    || (typeof rec.OutcomeStatus === 'string' && rec.OutcomeStatus.trim().length > 0 && rec.OutcomeStatus !== 'EXPLICIT_UNRESOLVED');
}

/** 判断候选项是否已附带确定的种子预测结果，用于标注统计仅反映盲选均值。 */
function hasCandidateRewardPrediction(
  decision: string,
  state: Sts2GameState,
  candidate: Sts2ChoiceCandidate,
  eventOpt?: NonNullable<NonNullable<Sts2GameState['event']>['options']>[number],
): boolean {
  if (candidate.index < 0) return false;

  if (decision === 'event' || decision === 'neow' || decision === 'ancient') {
    if (eventOpt) {
      if (
        hasNonEmptyPredictionValue(eventOpt.predicted)
        || (Array.isArray(eventOpt.predicted_structured) && eventOpt.predicted_structured.length > 0)
        || hasNonEmptyPredictionValue(eventOpt.ancient_rng_facts)
        || hasNonEmptyPredictionValue(eventOpt.followup_oracle)
        || hasNonEmptyPredictionValue(eventOpt.ancient_followup_oracle)
        || hasNonEmptyPredictionValue(eventOpt.follow_up_predictions)
      ) {
        return true;
      }
      if (eventOpt.ancient_prediction) {
        const list = Array.isArray(eventOpt.ancient_prediction) ? eventOpt.ancient_prediction : [eventOpt.ancient_prediction];
        if (list.some(isResolvedAncientPredictionEntry)) return true;
      }
    }
    const topPredictions = Array.isArray(state.event?.ancient_prediction) ? state.event.ancient_prediction : [];
    if (eventOpt && topPredictions.length > 0) {
      for (const rawPred of topPredictions) {
        if (!isResolvedAncientPredictionEntry(rawPred)) continue;
        const pred = rawPred as Record<string, unknown>;
        const keyMatch = (eventOpt.text_key && (pred.SourceOptionTextKey === eventOpt.text_key || pred.text_key === eventOpt.text_key))
          || (eventOpt.option_id && (pred.SourceOptionTextKey === eventOpt.option_id || pred.text_key === eventOpt.option_id))
          || (eventOpt.relic_id && (pred.relic_id === eventOpt.relic_id || pred.id === eventOpt.relic_id));
        if (keyMatch) return true;
      }
    }
    return false;
  }

  if (decision === 'shop') {
    const rawName = extractCandidateHeadName(candidate.label);
    const shop = state.state_type === 'fake_merchant' ? state.fake_merchant?.shop : state.shop;
    const item = (shop?.items ?? []).find(
      entry => entry.index === candidate.index
        || (entry.category === 'relic' && rawName && entry.relic_name?.trim() === rawName),
    ) as Record<string, unknown> | undefined;
    return Boolean(
      item && (
        hasNonEmptyPredictionValue(item.predicted)
        || (Array.isArray(item.predicted_structured) && item.predicted_structured.length > 0)
      ),
    );
  }

  if (RELIC_ONLY_DECISIONS.has(decision)) {
    const rawName = extractCandidateHeadName(candidate.label);
    const treasureRelic = (state.treasure?.relics ?? []).find(
      (r, idx) => (r.index ?? idx) === candidate.index || (rawName && r.name?.trim() === rawName),
    ) as Record<string, unknown> | undefined;
    if (treasureRelic && (hasNonEmptyPredictionValue(treasureRelic.predicted) || hasNonEmptyPredictionValue(treasureRelic.predicted_structured))) {
      return true;
    }
    const rewardRelic = (state.rewards?.items ?? []).find(
      (item, idx) => item.type === 'relic' && ((item.index ?? idx) === candidate.index || (rawName && item.relic?.name?.trim() === rawName)),
    ) as Record<string, unknown> | undefined;
    if (rewardRelic && (hasNonEmptyPredictionValue(rewardRelic.predicted) || hasNonEmptyPredictionValue(rewardRelic.predicted_structured))) {
      return true;
    }
    return /【预测|（预测：/u.test(candidate.label);
  }

  return false;
}

const DECISION_CARD_NAME_FALLBACKS: Readonly<Record<string, string>> = {
  SOVEREIGN_BLADE: '君王之剑',
  MINION_STRIKE: '仆从打击',
  SHIV: '小刀',
  THE_SHOT: '全力射击',
  BURN: '灼伤',
  WOUND: '伤口',
  DAZED: '晕眩',
  WITHER: '凋萎',
  BECKON: '呼唤',
  SOOT: '煤灰',
  SLIME: '黏液',
  VOID: '虚空',
};

/** 将战斗统计中的内部衍生牌 ID（如 SOVEREIGN_BLADE）译为中文牌名，避免英文 ID 混入决策上下文。 */
function resolveDecisionCardName(
  cardId: string,
  rawName: string | undefined,
  knowledge?: Sts2LocalKnowledge,
): string {
  const trimmed = String(rawName ?? '').trim();
  const normId = String(cardId ?? '').trim().replace(/^CARD[.:]/iu, '').toUpperCase();
  const looksLikeInternalId = (val: string) => /^(?:CARD[.:])?[A-Z0-9_]+$/u.test(val);
  if (trimmed && !looksLikeInternalId(trimmed)) return trimmed;
  if (normId) {
    try {
      const title = knowledge?.getCardPreview?.(normId)?.title?.trim();
      if (title && !looksLikeInternalId(title)) return title;
    } catch {
      // 忽略知识库异常，继续走内置映射
    }
    if (DECISION_CARD_NAME_FALLBACKS[normId]) return DECISION_CARD_NAME_FALLBACKS[normId];
  }
  return trimmed || normId || '未知卡牌';
}

const COMPACT_ROUTE_TYPE_LABELS: Readonly<Record<string, string>> = {
  Monster: '战斗',
  Elite: '精英',
  RestSite: '营地',
  Shop: '商店',
  Treasure: '宝箱',
  Boss: '首领',
  Ancient: '先古',
  Unknown: '未知',
  Event: '未知',
};

/** 将路径节点数组压缩为无损紧凑中文路径串（保留坐标、双字房间名与跨线消耗），仅用于模型上下文投影。 */
function formatCompactRouteNodes(
  nodes: NonNullable<Sts2ChoiceCandidate['route_nodes']>,
): string {
  return nodes.map(node => {
    const label = COMPACT_ROUTE_TYPE_LABELS[node.type] ?? node.type;
    const cost = (node as { free_travel_cost?: number }).free_travel_cost ?? 0;
    return `(${node.x},${node.y})${label}${cost > 0 ? `[跨${cost}]` : ''}`;
  }).join('→');
}

const DECK_COMBAT_HEALTH_DECISIONS = new Set([
  'card_reward', 'shop', 'card_upgrade', 'crystal_sphere',
  'event', 'neow', 'ancient', 'bundle_select', 'card_select',
  'rest_site', 'map_route_plan',
]);

/** 客观卡组能力体检适用场景：构筑与补给决策（路线规划不涉及牌库取舍）。 */
const DECK_CAPABILITY_DECISIONS = new Set([
  'card_reward', 'shop', 'card_upgrade', 'card_select', 'bundle_select',
  'rest_site', 'event', 'neow', 'ancient', 'crystal_sphere',
]);

export interface Sts2DeckCapabilities {
  vulnerable_sources: number;
  weak_sources: number;
  offense_scaling_sources: number;
  defense_scaling_sources: number;
  aoe_sources: number;
  draw_sources: number;
  energy_sources: number;
  deck_size: number;
  starter_and_curse_count: number;
  non_basic_attacks: number;
  non_basic_permanent_attacks: number;
}

/**
 * 卡组能力体检的通用识别规则：只看卡牌类型 + 关键词/描述文本（中英双语），
 * 不依赖职业或单卡白名单，6 职业与后续版本通用。
 */
const CAPABILITY_APPLY_VERB = '(?:给予|施加|附加|赋予|获得|apply|inflict|give|gain)';
const CAPABILITY_VULNERABLE_RE = new RegExp(`${CAPABILITY_APPLY_VERB}[^。.\\n]{0,24}(?:易伤|vulnerable)`, 'iu');
const CAPABILITY_WEAK_RE = new RegExp(`${CAPABILITY_APPLY_VERB}[^。.\\n]{0,24}(?:虚弱|weak)`, 'iu');
const CAPABILITY_AOE_RE = /(?:所有|全部|全体|每个)\s*(?:其他|其它|other)?\s*敌人|敌方全体|all (?:other )?enemies|each enemy/iu;
const CAPABILITY_DRAW_RE = /抽[^。.\n]{0,10}张牌|抽牌(?!堆)|draw\s+\d*\s*cards?|检索|查看你抽牌堆顶|search your draw pile/iu;
const CAPABILITY_ENERGY_RE = /(?:获得|回复|增加|gain)[^。.\n]{0,12}(?:能量|energy|energy_icon)|耗能减少|费用减少|减费|耗能变为\s*0|费用变为\s*0|costs?\s+\d+\s+less|reduce[^。.\n]{0,12}cost/iu;
const CAPABILITY_PLACEHOLDER_RE = /\{[^{}]*\}/gu;
const CAPABILITY_STAT_VERB = '(?:获得|增加|提高|gain|increase)';
const CAPABILITY_OFFENSE_STAT_RE = new RegExp(`${CAPABILITY_STAT_VERB}[^。.\\n]{0,16}(?:力量|strength|瞄准|aim)`, 'iu');
const CAPABILITY_DEFENSE_STAT_RE = new RegExp(`${CAPABILITY_STAT_VERB}[^。.\\n]{0,16}(?:敏捷|dexterity|覆甲|荆棘|拉伸)`, 'iu');
/** 集中/Focus 同时放大进攻充能球与冰霜防御，双向计入。 */
const CAPABILITY_FOCUS_RE = new RegExp(`${CAPABILITY_STAT_VERB}[^。.\\n]{0,16}(?:集中|focus)`, 'iu');
const CAPABILITY_DOT_APPLY_RE = /(?:给予|施加|附加|apply|inflict|give|gain)[^。.\n]{0,24}(?:中毒|poison|灾厄|doom)/iu;
const CAPABILITY_DOT_STACK_RE = /(?:中毒|poison|灾厄|doom)[^。.\n]{0,10}\d+\s*层/iu;
const CAPABILITY_DOT_TRIGGER_RE = /(?:中毒|poison)[^。.\n]{0,16}(?:额外触发|触发两次|翻倍|双倍)|(?:额外触发|翻倍|双倍)[^。.\n]{0,10}(?:中毒|poison)/iu;
const CAPABILITY_AMPLIFY_RE = /增伤/iu;
const CAPABILITY_DAMAGE_INCREASE_RE = /伤害(?:增加|提高)|(?:增加|提高)[^。.\n]{0,8}伤害/iu;
const CAPABILITY_EXTRA_DAMAGE_RE = /额外造成[^。.\n]{0,16}伤害|额外受到[^。.\n]{0,16}伤害/iu;
const CAPABILITY_DOUBLE_DAMAGE_RE = /(?:伤害|攻击)[^。.\n]{0,8}(?:翻倍|双倍)|(?:翻倍|双倍)[^。.\n]{0,8}伤害|双倍伤害/iu;
const CAPABILITY_EXTRA_HIT_RE = /额外命中/iu;
const CAPABILITY_TRIGGER_DAMAGE_RE = /每(?:当|次|有|张|一|抽|打|消耗|生成|击中|使用|获得|花费|洗牌)[^。.\n]{0,30}造成[^。.\n]{0,12}点伤害/iu;
const CAPABILITY_BLOCK_DOUBLE_RE = /格挡[^。.\n]{0,10}(?:翻倍|双倍)|(?:翻倍|双倍)[^。.\n]{0,10}格挡/iu;
const CAPABILITY_BLOCK_RETAIN_RE = /格挡[^。.\n]{0,12}(?:不再|不会)[^。.\n]{0,8}消失|保留[^。.\n]{0,8}格挡|格挡[^。.\n]{0,8}保留/iu;
const CAPABILITY_SHIELD_RE = /阻止[^。.\n]{0,12}(?:生命值)?损伤|防止[^。.\n]{0,10}伤害|免疫[^。.\n]{0,10}伤害/iu;
const CAPABILITY_TRIGGER_BLOCK_RE = /每(?:当|次|有|张|一|抽|打|消耗|生成|击中|使用|获得|花费|洗牌)[^。.\n]{0,30}获得[^。.\n]{0,12}格挡/iu;
const CAPABILITY_TURN_BLOCK_RE = /在你的回合开始时[^。.\n]{0,30}获得[^。.\n]{0,12}格挡/iu;
const CAPABILITY_EXTRA_BLOCK_RE = /额外获得[^。.\n]{0,12}格挡/iu;

/** 去掉牌面模板占位符（如 {ExtraDamage:diff()}），避免按资源增伤的正则被长占位符截断。 */
function stripCapabilityPlaceholders(text: string): string {
  let out = text;
  for (let i = 0; i < 4 && CAPABILITY_PLACEHOLDER_RE.test(out); i++) {
    CAPABILITY_PLACEHOLDER_RE.lastIndex = 0;
    out = out.replace(CAPABILITY_PLACEHOLDER_RE, '');
  }
  return out.replace(/[{}]/gu, '').replace(/重新获得/gu, '重获');
}

function matchesCapabilitySentence(text: string, re: RegExp, skipTemporary = false): boolean {
  for (const sentence of text.split(/[。\n]+/u)) {
    if (!sentence.trim()) continue;
    if (skipTemporary && /本回合|this turn/iu.test(sentence)) continue;
    if (re.test(sentence)) return true;
  }
  return false;
}

function cardCapabilityText(card: Sts2CardState): string {
  const keywords = Array.isArray(card.keywords)
    ? card.keywords
        .map(k => {
          if (typeof k === 'string') return k;
          const rec = k as { title?: string; name?: string; localized_name?: string } | null;
          return String(rec?.title ?? rec?.name ?? rec?.localized_name ?? '');
        })
        .filter(Boolean)
        .join(' ')
    : '';
  return stripCapabilityPlaceholders([card.name, card.description, keywords].filter(Boolean).join(' ').trim());
}

function isCapabilitySkippableCard(card: Sts2CardState): boolean {
  const type = String(card.type ?? '').trim().toLowerCase();
  return type === 'curse' || type === 'status' || type === '诅咒' || type === '状态';
}

function isBasicCardForCapabilities(card: Sts2CardState): boolean {
  const rarity = String(card.rarity ?? '').trim().toLowerCase();
  if (rarity) return rarity === 'basic';
  const name = String(card.name ?? '').replace(/\++$/u, '').trim();
  return /^(?:打击|防御|strike|defend)$/iu.test(name);
}

function isAttackCardForCapabilities(card: Sts2CardState): boolean {
  return /^(?:attack|攻击)$/iu.test(String(card.type ?? '').trim());
}

function relicCapabilityText(relic: Sts2RelicState): string {
  return stripCapabilityPlaceholders([relic.name, relic.description].filter(Boolean).join(' ').trim());
}

/**
 * 客观卡组能力体检：基于当前牌库（类型/关键词/描述）与常驻遗物描述做确定性计数，
 * 纯结构事实、不带历史胜率噪音；同一张牌/遗物各算 1 个来源，诅咒与状态牌不计。
 */
export function computeDeckCapabilities(state: Sts2GameState): Sts2DeckCapabilities {
  const deck = state.player?.deck ?? [];
  const caps: Sts2DeckCapabilities = {
    vulnerable_sources: 0,
    weak_sources: 0,
    offense_scaling_sources: 0,
    defense_scaling_sources: 0,
    aoe_sources: 0,
    draw_sources: 0,
    energy_sources: 0,
    deck_size: deck.length,
    starter_and_curse_count: 0,
    non_basic_attacks: 0,
    non_basic_permanent_attacks: 0,
  };
  const tally = (text: string, isAttack: boolean) => {
    if (!text) return;
    if (CAPABILITY_VULNERABLE_RE.test(text)) caps.vulnerable_sources += 1;
    if (CAPABILITY_WEAK_RE.test(text)) caps.weak_sources += 1;
    const focus = matchesCapabilitySentence(text, CAPABILITY_FOCUS_RE);
    const offenseScaling = focus
      || matchesCapabilitySentence(text, CAPABILITY_OFFENSE_STAT_RE, true)
      || CAPABILITY_DOT_APPLY_RE.test(text)
      || CAPABILITY_DOT_STACK_RE.test(text)
      || CAPABILITY_DOT_TRIGGER_RE.test(text)
      || CAPABILITY_AMPLIFY_RE.test(text)
      || CAPABILITY_DAMAGE_INCREASE_RE.test(text)
      || CAPABILITY_EXTRA_DAMAGE_RE.test(text)
      || CAPABILITY_DOUBLE_DAMAGE_RE.test(text)
      || CAPABILITY_EXTRA_HIT_RE.test(text)
      || CAPABILITY_TRIGGER_DAMAGE_RE.test(text);
    const defenseScaling = focus
      || matchesCapabilitySentence(text, CAPABILITY_DEFENSE_STAT_RE, true)
      || CAPABILITY_BLOCK_DOUBLE_RE.test(text)
      || CAPABILITY_BLOCK_RETAIN_RE.test(text)
      || CAPABILITY_SHIELD_RE.test(text)
      || CAPABILITY_TRIGGER_BLOCK_RE.test(text)
      || CAPABILITY_TURN_BLOCK_RE.test(text)
      || CAPABILITY_EXTRA_BLOCK_RE.test(text);
    if (offenseScaling) caps.offense_scaling_sources += 1;
    if (defenseScaling) caps.defense_scaling_sources += 1;
    const aoe = CAPABILITY_AOE_RE.test(text);
    if (aoe && (isAttack || /伤害|攻击|damage|attack/iu.test(text))) caps.aoe_sources += 1;
    if (CAPABILITY_DRAW_RE.test(text)) caps.draw_sources += 1;
    if (CAPABILITY_ENERGY_RE.test(text)) caps.energy_sources += 1;
  };
  for (const card of deck) {
    const curseOrStatus = isCapabilitySkippableCard(card);
    const basic = isBasicCardForCapabilities(card);
    if (basic || curseOrStatus) caps.starter_and_curse_count += 1;
    if (!basic && !curseOrStatus && isAttackCardForCapabilities(card)) {
      caps.non_basic_attacks += 1;
      if (!/(?:消耗|exhaust)/iu.test(cardCapabilityText(card))) caps.non_basic_permanent_attacks += 1;
    }
    if (curseOrStatus) continue;
    tally(cardCapabilityText(card), isAttackCardForCapabilities(card));
  }
  for (const relic of state.player?.relics ?? []) {
    tally(relicCapabilityText(relic), false);
  }
  return caps;
}

/** 组装轻量本局实战体检（均回合、近期战损与主力伤害/防御来源），用于先诊断卡组短板再评候选。 */
function buildDeckCombatHealth(
  input: LocalSts2DecisionInput,
  deps: LocalSts2DecisionDeps,
): Record<string, unknown> | undefined {
  if (!DECK_COMBAT_HEALTH_DECISIONS.has(input.decision)) return undefined;
  const currentAct = getSts2Act(input.state);
  const currentFloor = getSts2Floor(input.state);
  const usageSummary = input.runId
    ? deps.store?.getRunCombatHealthSummary?.(input.runId, { currentAct, currentFloor })
    : undefined;
  const persistedLossSummary = input.runId
    ? deps.store?.getRunActCombatLossSummary?.(input.runId, { currentAct, currentFloor })
    : undefined;
  const recentPerf = buildRecentCombatPerformance(input.recentCombats, currentAct, undefined, persistedLossSummary, {
    eliteOnly: input.decision === 'rest_site',
  });
  const recentWinPatterns = input.runId
    ? deps.store?.getRecentWinPatterns?.(input.runId, {
        currentAct,
        currentFloor,
        recentCombats: input.recentCombats,
      }) ?? []
    : [];

  const observedBattles = usageSummary?.observedBattles ?? 0;
  if (observedBattles === 0 && !recentPerf && recentWinPatterns.length === 0) return undefined;

  const isStarterOrCurse = (name: string) => /^(?:打击|防御|strike|defend|进阶之灾|呼唤|凋萎)(?:\+)?$/iu.test(name.trim());
  const cards = (usageSummary?.cards ?? []).map(c => ({
    ...c,
    displayName: resolveDecisionCardName(c.cardId, c.name, deps.knowledge),
  }));
  const playedNonStarter = cards.filter(c => c.plays > 0 && !isStarterOrCurse(c.displayName));
  const totalDamage = playedNonStarter.reduce((sum, c) => sum + c.damageContribution + c.damageAmplified, 0);
  const totalDefense = playedNonStarter.reduce((sum, c) => sum + c.defenseContribution, 0);
  const pct = (value: number, total: number) => (total > 0 ? Math.round((value / total) * 100) : 0);

  const topDamageSources = totalDamage > 0
    ? [...playedNonStarter]
        .filter(c => c.damageContribution + c.damageAmplified > 0)
        .sort((a, b) => (b.damageContribution + b.damageAmplified) - (a.damageContribution + a.damageAmplified))
        .slice(0, 3)
        .map(c => ({ card: c.displayName, share_pct: pct(c.damageContribution + c.damageAmplified, totalDamage) }))
    : [];
  const topDefenseSources = totalDefense > 0
    ? [...playedNonStarter]
        .filter(c => c.defenseContribution > 0)
        .sort((a, b) => b.defenseContribution - a.defenseContribution)
        .slice(0, 2)
        .map(c => ({ card: c.displayName, share_pct: pct(c.defenseContribution, totalDefense) }))
    : [];

  const playedAll = cards.filter(c => c.plays > 0);
  const allDamage = playedAll.reduce((sum, c) => sum + c.damageContribution + c.damageAmplified, 0);
  const allDefense = playedAll.reduce((sum, c) => sum + c.defenseContribution, 0);
  const avgTurns = usageSummary?.avgTurns;
  const totalTurns = observedBattles > 0 && typeof avgTurns === 'number' && avgTurns > 0
    ? observedBattles * avgTurns
    : 0;
  const avgDamagePerBattle = observedBattles > 0 && allDamage > 0 ? Math.round(allDamage / observedBattles) : undefined;
  const avgDefensePerBattle = observedBattles > 0 && allDefense > 0 ? Math.round(allDefense / observedBattles) : undefined;
  const avgDamagePerTurn = totalTurns > 0 && allDamage > 0 ? Math.round(allDamage / totalTurns) : undefined;
  const avgDefensePerTurn = totalTurns > 0 && allDefense > 0 ? Math.round(allDefense / totalTurns) : undefined;

  const deck = Array.isArray(input.state.player?.deck) ? input.state.player!.deck! : [];
  const deckCycleTurns = deck.length > 0 ? Math.round((deck.length / 5) * 10) / 10 : undefined;
  let floorsToBoss: number | undefined;
  const remainingRooms = (input.routeContext as { remaining_rooms?: unknown } | undefined)?.remaining_rooms;
  if (Array.isArray(remainingRooms) && remainingRooms.length > 0) {
    const bossIdx = remainingRooms.findIndex(r => String(r).toLowerCase().includes('boss'));
    floorsToBoss = bossIdx >= 0 ? bossIdx + 1 : remainingRooms.length;
  } else if (currentAct !== null && currentFloor !== null && currentFloor > 0) {
    const standardBossFloor = currentAct === 1 ? 17 : currentAct === 2 ? 33 : currentAct === 3 ? 48 : undefined;
    if (standardBossFloor !== undefined) {
      floorsToBoss = Math.max(0, standardBossFloor - currentFloor);
    }
  }

  return {
    ...(floorsToBoss !== undefined ? { floors_to_boss: floorsToBoss } : {}),
    ...(deckCycleTurns !== undefined ? { deck_cycle_turns: deckCycleTurns } : {}),
    ...(observedBattles > 0 ? { observed_battles: observedBattles } : {}),
    ...(usageSummary?.avgTurns !== undefined ? { avg_turns: usageSummary.avgTurns } : {}),
    ...(avgDamagePerBattle !== undefined ? { avg_damage_per_battle: avgDamagePerBattle } : {}),
    ...(avgDefensePerBattle !== undefined ? { avg_defense_per_battle: avgDefensePerBattle } : {}),
    ...(avgDamagePerTurn !== undefined ? { avg_damage_per_turn: avgDamagePerTurn } : {}),
    ...(avgDefensePerTurn !== undefined ? { avg_defense_per_turn: avgDefensePerTurn } : {}),
    ...(usageSummary?.avgEndTurnEnergy !== undefined ? {
      avg_end_turn_energy: usageSummary.avgEndTurnEnergy,
      zero_energy_end_turn_pct: usageSummary.zeroEnergyEndTurnPct,
    } : {}),
    ...(usageSummary?.avgEndTurnHand !== undefined ? {
      avg_end_turn_hand: usageSummary.avgEndTurnHand,
      high_hand_end_turn_pct: usageSummary.highHandEndTurnPct,
      ...(usageSummary.topEndTurnHandCards?.length ? { top_end_turn_hand_cards: usageSummary.topEndTurnHandCards } : {}),
    } : {}),
    ...(recentPerf ? {
      recent_combats: recentPerf.sample_combats,
      avg_hp_lost: recentPerf.avg_hp_lost,
      zero_damage_wins: recentPerf.zero_damage_wins,
      ...(recentPerf.avg_potions_used !== undefined ? { avg_potions_used: recentPerf.avg_potions_used } : {}),
      ...(recentPerf.zero_damage_potion_wins !== undefined ? { zero_damage_potion_wins: recentPerf.zero_damage_potion_wins } : {}),
    } : {}),
    ...(topDamageSources.length ? { top_damage_sources: topDamageSources } : {}),
    ...(topDefenseSources.length ? { top_defense_sources: topDefenseSources } : {}),
    ...(recentWinPatterns.length ? { recent_win_patterns: recentWinPatterns } : {}),
  };
}

type PersistedActCombatLossSummary = NonNullable<ReturnType<NonNullable<LocalSts2DecisionDeps['store']>['getRunActCombatLossSummary']>>;

/** 组装一次决策的 user JSON；导出供测试核对字段体积与内容。 */
function buildRecentCombatPerformance(
  records: Sts2RecentCombatRecord[] | undefined,
  currentAct: number,
  state?: Sts2GameState,
  persistedLossSummary?: PersistedActCombatLossSummary,
  options?: { eliteOnly?: boolean },
): Record<string, unknown> | undefined {
  const recordLoss = (record: Sts2RecentCombatRecord): number | undefined => (
    typeof record.hpLost === 'number' && Number.isFinite(record.hpLost)
      ? Math.max(0, record.hpLost)
      : (typeof record.hpBefore === 'number' && typeof record.hpAfter === 'number'
        ? Math.max(0, record.hpBefore - record.hpAfter)
        : undefined)
  );
  const recordPotionsUsed = (record: Sts2RecentCombatRecord): number | undefined => (
    typeof record.potionsUsed === 'number' && Number.isFinite(record.potionsUsed)
      ? Math.max(0, record.potionsUsed)
      : (typeof record.potionsBefore === 'number' && typeof record.potionsAfter === 'number'
        ? Math.max(0, record.potionsBefore - record.potionsAfter)
        : undefined)
  );

  // 营地决策只看本幕精英战损，避免后期普通战拉低均值掩盖真实高压风险。
  if (options?.eliteOnly) {
    const byFloor = new Map<number, Sts2RecentCombatRecord>();
    for (const r of persistedLossSummary?.actEliteRecords ?? []) {
      if (r.act === currentAct) byFloor.set(r.floor, r);
    }
    for (const r of records ?? []) {
      if (r.act !== currentAct || r.combatType !== 'elite') continue;
      const existing = byFloor.get(r.floor);
      if (!existing || recordPotionsUsed(r) !== undefined) byFloor.set(r.floor, r);
    }
    const elitePool = [...byFloor.values()].sort((a, b) => a.floor - b.floor);
    if (!elitePool.length) return undefined;
    const withLoss = elitePool.map(record => ({
      record,
      loss: recordLoss(record),
      potionsUsed: recordPotionsUsed(record),
    }));
    const numericLosses = withLoss.map(x => x.loss).filter((v): v is number => typeof v === 'number');
    if (!numericLosses.length) return undefined;
    const potionValues = withLoss.map(x => x.potionsUsed).filter((v): v is number => typeof v === 'number');
    const avgLoss = Math.round((numericLosses.reduce((sum, v) => sum + v, 0) / numericLosses.length) * 10) / 10;
    const maxLoss = Math.max(...numericLosses);
    return {
      sample_combats: elitePool.length,
      elite_combats: elitePool.length,
      act_elite_combats: elitePool.length,
      act_elite_avg_hp_lost: avgLoss,
      act_elite_max_hp_lost: maxLoss,
      avg_hp_lost: avgLoss,
      max_hp_lost: maxLoss,
      zero_damage_wins: numericLosses.filter(v => v === 0).length,
      ...(potionValues.length ? {
        avg_potions_used: Math.round((potionValues.reduce((sum, v) => sum + v, 0) / potionValues.length) * 10) / 10,
        max_potions_used: Math.max(...potionValues),
        zero_damage_potion_wins: withLoss.filter(x => x.loss === 0 && (x.potionsUsed ?? 0) > 0).length,
      } : {}),
      recent: withLoss.map(({ record, loss, potionsUsed }) => ({
        floor: record.floor,
        type: 'elite',
        enemies: record.enemies.slice(0, 3),
        ...(loss !== undefined ? { hp_lost: loss } : {}),
        ...(potionsUsed !== undefined ? { potions_used: potionsUsed } : {}),
      })),
    };
  }

  const effectiveRecords: Sts2RecentCombatRecord[] | undefined = records?.length
    ? records
    : persistedLossSummary?.recentRecords;
  if (!effectiveRecords?.length) return undefined;
  const actRecords = effectiveRecords.filter(r => r.act === currentAct);
  const pool = (actRecords.length ? actRecords : effectiveRecords).slice(-5);
  const withLoss = pool.map(record => ({
    record,
    loss: recordLoss(record),
    potionsUsed: recordPotionsUsed(record),
  }));
  const numericLosses = withLoss.map(x => x.loss).filter((v): v is number => typeof v === 'number');
  const potionValues = withLoss.map(x => x.potionsUsed).filter((v): v is number => typeof v === 'number');
  if (!numericLosses.length) return undefined;
  const totalLoss = numericLosses.reduce((sum, v) => sum + v, 0);
  const memActElites = actRecords
    .filter(r => r.combatType === 'elite')
    .map(r => recordLoss(r))
    .filter((v): v is number => typeof v === 'number');
  const usePersistedElite = Boolean(
    persistedLossSummary
    && persistedLossSummary.actEliteCombats > memActElites.length
    && persistedLossSummary.actEliteAvgHpLost !== undefined,
  );
  const actEliteCombats = usePersistedElite ? persistedLossSummary!.actEliteCombats : memActElites.length;
  const actEliteAvgHpLost = usePersistedElite
    ? persistedLossSummary!.actEliteAvgHpLost
    : (memActElites.length > 0 ? Math.round((memActElites.reduce((s, v) => s + v, 0) / memActElites.length) * 10) / 10 : undefined);
  const actEliteMaxHpLost = usePersistedElite
    ? persistedLossSummary!.actEliteMaxHpLost
    : (memActElites.length > 0 ? Math.max(...memActElites) : undefined);
  const actNormalDone = actRecords.filter(r => r.combatType === 'monster').length;
  const poolInfo = state
    ? resolveSts2NormalPoolInfo(state, actNormalDone)
    : (() => {
        const weakLimit = currentAct === 1 ? 3 : 2;
        const weakPoolLeft = Math.max(0, weakLimit - actNormalDone);
        return { weakPoolLeft, nextNormalPool: weakPoolLeft > 0 ? 'weak_pool' : 'hard_pool' };
      })();
  return {
    sample_combats: pool.length,
    elite_combats: pool.filter(r => r.combatType === 'elite').length,
    ...(actEliteCombats > 0 && actEliteAvgHpLost !== undefined ? {
      act_elite_combats: actEliteCombats,
      act_elite_avg_hp_lost: actEliteAvgHpLost,
      ...(actEliteMaxHpLost !== undefined ? { act_elite_max_hp_lost: actEliteMaxHpLost } : {}),
    } : {}),
    act_normal_combats_done: actNormalDone,
    next_normal_pool: poolInfo.nextNormalPool,
    weak_pool_left: poolInfo.weakPoolLeft,
    avg_hp_lost: Math.round((totalLoss / numericLosses.length) * 10) / 10,
    max_hp_lost: Math.max(...numericLosses),
    zero_damage_wins: numericLosses.filter(v => v === 0).length,
    ...(potionValues.length ? {
      avg_potions_used: Math.round((potionValues.reduce((sum, v) => sum + v, 0) / potionValues.length) * 10) / 10,
      max_potions_used: Math.max(...potionValues),
      zero_damage_potion_wins: withLoss.filter(x => x.loss === 0 && (x.potionsUsed ?? 0) > 0).length,
    } : {}),
    recent: withLoss.map(({ record, loss, potionsUsed }) => ({
      floor: record.floor,
      type: record.combatType,
      enemies: record.enemies.slice(0, 3),
      ...(loss !== undefined ? { hp_lost: loss } : {}),
      ...(potionsUsed !== undefined ? { potions_used: potionsUsed } : {}),
    })),
  };
}

function isExperienceContextuallyApplicable(
  lessonText: string,
  state: Sts2GameState,
  decisionType: string,
): boolean {
  if (decisionType !== 'rest_site') return true;
  const text = lessonText.trim();
  const potions = Array.isArray(state.player?.potions)
    ? state.player.potions.filter(p => p && (p.id || p.name) && !/^(?:empty|空|none)$/iu.test(String(p.id ?? p.name ?? '')))
    : [];
  const maxPotionSlots = state.player?.max_potion_slots ?? 0;
  if (/(?:缺少药水|药水栏为空|药水全空|无药水|没药水|缺药水)/u.test(text)
    && (potions.length >= 2 || (maxPotionSlots > 0 && potions.length >= maxPotionSlots))) {
    return false;
  }
  const hp = state.player?.current_hp ?? state.player?.hp;
  const maxHp = state.player?.max_hp;
  if (typeof hp === 'number' && typeof maxHp === 'number' && maxHp > 0
    && /(?:跌破半血|不足半血|半血以下|残血|仅剩2\d血)/u.test(text)
    && hp / maxHp >= 0.6) {
    return false;
  }
  return true;
}

/** 按「稳定字段在前、易变字段在后」重排对象键，提升单步独立请求的前缀缓存命中率。 */
function reorderSts2PromptRecord<T extends Record<string, unknown>>(
  record: T,
  stableKeys: readonly string[],
  volatileKeys: readonly string[] = [],
): T {
  const out: Record<string, unknown> = {};
  const has = (key: string) => Object.prototype.hasOwnProperty.call(record, key);
  for (const key of stableKeys) if (has(key)) out[key] = record[key];
  const volatileSet = new Set(volatileKeys);
  for (const key of Object.keys(record)) {
    if (Object.prototype.hasOwnProperty.call(out, key) || volatileSet.has(key)) continue;
    out[key] = record[key];
  }
  for (const key of volatileKeys) if (has(key)) out[key] = record[key];
  return out as T;
}

/** 状态对象键序：基础局信息/遗物/牌库在前，当前血量/金币/药水与当前屏幕在后。 */
function orderSts2PromptStateForPrefix(state: Sts2GameState): Sts2GameState {
  const stateRecord = state as unknown as Record<string, unknown>;
  const ordered = reorderSts2PromptRecord(stateRecord,
    ['run', 'player', 'map', 'character', 'encounter_progress'],
    ['state_type', 'card_reward', 'card_select', 'shop', 'fake_merchant', 'rewards', 'event', 'rest_site',
      'treasure', 'bundle_select', 'crystal_sphere', 'relic_select', 'overlay', 'battle',
      'run_session_id', 'state_revision']);
  const player = ordered.player as Record<string, unknown> | undefined;
  if (player && typeof player === 'object') {
    ordered.player = reorderSts2PromptRecord(player,
      ['character', 'character_id', 'max_hp', 'max_energy', 'max_potion_slots', 'relics', 'deck',
        'deck_composition', 'deck_structure', 'fool_mechanic_note'],
      ['current_hp', 'hp', 'gold', 'energy', 'block', 'potions']);
  }
  const run = ordered.run as Record<string, unknown> | undefined;
  if (run && typeof run === 'object') {
    ordered.run = reorderSts2PromptRecord(run,
      ['game_mode', 'base_game_mode', 'character', 'character_id', 'seed', 'ascension', 'ascension_level',
        'dread_mode_guidance', 'dread_rules', 'curse_on_act_entry', 'dominion'],
      ['act', 'act_num', 'floor', 'floor_num', 'elapsed_time']);
  }
  return ordered as unknown as Sts2GameState;
}

/** 给候选 DTO 补 card_ref，并在选牌/商店场景裁掉与字典重复的牌面描述后缀。 */
function attachCardRefsToCandidateDtos(
  dictionary: Sts2CardDictionary,
  state: Sts2GameState,
  candidates: Array<Record<string, unknown>>,
  decision: string,
): void {
  if (!Object.keys(dictionary).length) return;
  const refsById = new Map<string, string[]>();
  const refsByName = new Map<string, string[]>();
  const offerRefsById = new Map<string, string[]>();
  const offerRefsByName = new Map<string, string[]>();
  const upgradedRefs = new Set<string>();
  const appendRef = (map: Map<string, string[]>, key: string, ref: string) => {
    const list = map.get(key);
    if (!list) map.set(key, [ref]);
    else if (!list.includes(ref)) list.push(ref);
  };
  const rememberRef = (ref: string, id: string, upgraded = false, offer = false) => {
    if (id) appendRef(refsById, normalizeSts2CardId(id), ref);
    if (offer && id) appendRef(offerRefsById, normalizeSts2CardId(id), ref);
    const faceName = String(dictionary[ref]?.name ?? '');
    const name = faceName.replace(/\++$/u, '').trim();
    if (name) {
      appendRef(refsByName, name, ref);
      if (offer) appendRef(offerRefsByName, name, ref);
    }
    if (upgraded || /\+$/u.test(faceName)) upgradedRefs.add(ref);
  };
  const rememberCard = (card: unknown, offer = false) => {
    if (!card || typeof card !== 'object' || Array.isArray(card)) return;
    const rec = card as Record<string, unknown>;
    const ref = typeof rec.card_ref === 'string' ? rec.card_ref : '';
    if (!ref) return;
    rememberRef(ref, String(rec.id ?? '').trim(),
      rec.is_upgraded === true || (typeof rec.upgrades === 'number' && rec.upgrades > 0), offer);
  };
  const rememberList = (list: unknown, offer = false) => {
    if (Array.isArray(list)) for (const card of list) rememberCard(card, offer);
  };
  const player = state.player as unknown as Record<string, unknown> | undefined;
  if (player) {
    for (const key of ['deck', 'hand', 'draw_pile', 'discard_pile', 'exhaust_pile']) rememberList(player[key]);
  }
  rememberList(state.card_reward?.cards, true);
  rememberList(state.card_select?.cards, true);
  rememberList(state.card_select?.selected_cards, true);
  for (const item of (state.shop?.items ?? []) as unknown as Array<Record<string, unknown>>) {
    const ref = typeof item.card_ref === 'string' ? item.card_ref : '';
    if (ref) rememberRef(ref, String(item.card_id ?? '').trim(), false, true);
  }
  rememberList(state.crystal_sphere?.sequence_prediction?.cards, true);
  for (const bundle of state.bundle_select?.bundles ?? []) rememberList(bundle?.cards, true);
  for (const item of state.rewards?.items ?? []) rememberCard(item?.card, true);

  const trimLabel = decision === 'card_reward' || decision === 'shop';
  for (const dto of candidates) {
    if (typeof dto.index !== 'number' || dto.index < 0) continue;
    const label = String(dto.label ?? '');
    const wantsUpgraded = /\+|升级|强化/u.test(label);
    const pickRef = (refs: string[] | undefined): string | undefined => {
      if (!refs?.length) return undefined;
      return refs.find(candidateRef => upgradedRefs.has(candidateRef) === wantsUpgraded) ?? refs[0];
    };
    let ref: string | undefined;
    const ids = Array.isArray(dto.cardIds) ? dto.cardIds : [];
    for (const id of ids) {
      const key = normalizeSts2CardId(String(id));
      ref = pickRef(offerRefsById.get(key)) ?? pickRef(refsById.get(key));
      if (ref) break;
    }
    if (!ref) {
      const head = label.split(/[（(：:]/u)[0]?.replace(/\++$/u, '').trim() ?? '';
      if (head) ref = pickRef(offerRefsByName.get(head)) ?? pickRef(refsByName.get(head));
    }
    if (!ref) {
      const names = [...new Set([...offerRefsByName.keys(), ...refsByName.keys()])].sort((a, b) => b.length - a.length);
      for (const name of names) {
        if (label.startsWith(name)) {
          ref = pickRef(offerRefsByName.get(name)) ?? pickRef(refsByName.get(name));
          break;
        }
      }
    }
    if (!ref) continue;
    dto.card_ref = ref;
    if (trimLabel) {
      const sep = label.indexOf('：');
      if (sep > 0 && sep < label.length - 1) {
        const head = label.slice(0, sep);
        const faceName = String(dictionary[ref]?.name ?? '').replace(/\++$/u, '').trim();
        if (faceName && head.includes(faceName)) dto.label = head;
      }
    }
  }
}

/** 变牌比较里的替换牌同样改引用字典（保留 prediction_ref 等结果绑定字段）。 */
function applyCardDictionaryToTransformComparison(
  dictionary: Sts2CardDictionary,
  comparison: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null | undefined {
  if (!comparison || !Object.keys(dictionary).length) return comparison;
  const convertReplacement = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value)
    ? applySts2CardDictionary(dictionary, value as Record<string, unknown>)
    : value;
  const targets = Array.isArray(comparison.targets)
    ? comparison.targets.map(target => {
      if (!target || typeof target !== 'object') return target;
      const rec = target as Record<string, unknown>;
      return {
        ...rec,
        ...(rec.replacement ? { replacement: convertReplacement(rec.replacement) } : {}),
        ...(Array.isArray(rec.bound_steps) ? {
          bound_steps: rec.bound_steps.map(step => {
            if (!step || typeof step !== 'object') return step;
            const stepRec = step as Record<string, unknown>;
            return stepRec.replacement
              ? { ...stepRec, replacement: convertReplacement(stepRec.replacement) }
              : stepRec;
          }),
        } : {}),
      };
    })
    : comparison.targets;
  const sequence = comparison.sequence && typeof comparison.sequence === 'object'
    ? (() => {
        const seq = comparison.sequence as Record<string, unknown>;
        if (!Array.isArray(seq.result_cards)) return seq;
        return {
          ...seq,
          result_cards: seq.result_cards.map(card => {
            if (!card || typeof card !== 'object') return card;
            const { prediction_ref, ...face } = card as Record<string, unknown>;
            const converted = applySts2CardDictionary(dictionary, face);
            return prediction_ref !== undefined ? { prediction_ref, ...converted } : converted;
          }),
        };
      })()
    : comparison.sequence;
  return { ...comparison, targets, sequence };
}

/** 变牌替换牌补齐社区统计（普通牌走 pick，无色牌缺 pick 时由 projectCardCommunityForDraft 回落 buy），再交给字典化。 */
function enrichTransformComparisonCommunity(
  comparison: Record<string, unknown> | null | undefined,
  opts: {
    knowledge?: LocalSts2DecisionDeps['knowledge'];
    character: string;
    act: number;
    floor: number;
    deckIdCounts: Map<string, number>;
    deckNameCounts: Map<string, number>;
  },
): Record<string, unknown> | null | undefined {
  if (!comparison) return comparison;
  const enrichCard = (value: unknown) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    const rec = value as Record<string, unknown>;
    const cardId = String(rec.id ?? '').trim();
    if (!cardId) return rec;
    const cardName = String(rec.name ?? cardId).trim();
    const baseName = cardName.replace(/\++$/u, '').trim();
    const ownedInDeck = opts.deckIdCounts.get(cardId.toUpperCase())
      ?? opts.deckNameCounts.get(baseName) ?? 0;
    const isUpgraded = rec.is_upgraded === true
      || (typeof rec.upgrades === 'number' && rec.upgrades > 0)
      || /\+$/u.test(cardName);
    const community = projectCardCommunityForDraft({
      knowledge: opts.knowledge,
      cardId,
      cardName,
      character: opts.character,
      act: opts.act,
      floor: opts.floor,
      scene: 'card_reward',
      isUpgraded,
      ownedInDeck,
      blendSolver: false,
    });
    return community ? { ...rec, community } : rec;
  };
  const targets = Array.isArray(comparison.targets)
    ? comparison.targets.map(target => {
        if (!target || typeof target !== 'object') return target;
        const rec = target as Record<string, unknown>;
        return {
          ...rec,
          ...(rec.replacement ? { replacement: enrichCard(rec.replacement) } : {}),
          ...(Array.isArray(rec.bound_steps) ? {
            bound_steps: rec.bound_steps.map(step => {
              if (!step || typeof step !== 'object') return step;
              const stepRec = step as Record<string, unknown>;
              return stepRec.replacement ? { ...stepRec, replacement: enrichCard(stepRec.replacement) } : stepRec;
            }),
          } : {}),
        };
      })
    : comparison.targets;
  const sequence = comparison.sequence && typeof comparison.sequence === 'object'
    ? (() => {
        const seq = comparison.sequence as Record<string, unknown>;
        if (!Array.isArray(seq.result_cards)) return seq;
        return { ...seq, result_cards: seq.result_cards.map(card => enrichCard(card)) };
      })()
    : comparison.sequence;
  return { ...comparison, targets, sequence };
}

export function buildCompactDecisionContext(
  input: LocalSts2DecisionInput,
  deps: LocalSts2DecisionDeps,
): Record<string, unknown> {
  const store = deps.store;
  // 先按页面裁剪，再做提示词投影：落库与 card_performance 仍用完整状态。
  const compactState = projectSts2PromptState(compactSts2StateForCognitive(input.state, input.decision, {
    hasRemainingRoute: Boolean(input.routeContext?.remainingNodeTypes?.length),
  }), input.decision);
  // 卡牌静态牌面字典提升到 payload 顶层（稳定段），state 内牌实例只保留 card_ref 与实例字段。
  const cardDictionary: Sts2CardDictionary = compactState.card_dictionary ?? {};
  delete compactState.card_dictionary;
  const convId = input.conversation
    ? `qq_${input.conversation.kind}:${input.conversation.external_id}`
    : '';
  const runSessionId = input.state.run_session_id;
  const runRequest = projectSts2RunRequestForPrompt(store?.readRunRequest(input.runId, runSessionId));
  const isDreadMode = isSts2DreadMode(input.state);
  const currentRunMode = getSts2GameMode(input.state) ?? 'standard';
  const currentCharacter = getSts2Character(input.state);
  const seed = input.requestedSeed || input.state.run?.seed;
  const seedHistory = store?.readSeedHistory(seed, input.runId, 3, {
    character: currentCharacter,
    runMode: currentRunMode,
  }) ?? [];
  const practicePlans = convId
    ? store?.readPracticePlansForConversation(convId, {
        gameCharacter: currentCharacter,
        runMode: currentRunMode,
      }).slice(0, 4) ?? []
    : [];

  const contextEntities = collectContextEntityNames(input.state, input.candidates);
  const entityNoteTargets = collectEntityNoteTargetNames(input.state, input.candidates);
  const currentActForPlaybook = getSts2Act(input.state);
  const basePlaybookRules = (store?.listPlaybookRulesForDecision(input.state, {
    decisionType: input.decision, limit: 8,
  }) ?? []).filter(r => isPlaybookRuleApplicableToState(r, { act: currentActForPlaybook, runMode: currentRunMode }));
  const playbookRules = [...basePlaybookRules];
  if ((input.decision === 'event' || input.decision === 'neow' || input.decision === 'ancient')
    && hasSts2EventCardPrediction(input.state)
    && store?.listPlaybookRulesForDecision) {
    const seenRuleIds = new Set(playbookRules.map(r => r.rule_id));
    for (const rule of store.listPlaybookRulesForDecision(input.state, { decisionType: 'card_reward', limit: 4 })) {
      if (!isPlaybookRuleApplicableToState(rule, { act: currentActForPlaybook, runMode: currentRunMode })) continue;
      if (seenRuleIds.has(rule.rule_id) || playbookRules.length >= 8) continue;
      seenRuleIds.add(rule.rule_id);
      playbookRules.push(rule);
    }
  }
  const dominionDesc = (input.state.run as { dominion?: { description?: string } } | undefined)?.dominion?.description;
  const mapBossNames = [
    (input.state.map as { boss?: { name?: string } } | undefined)?.boss?.name,
    ...((input.state.map as { bosses?: Array<{ name?: string }> } | undefined)?.bosses ?? []).map(b => b?.name),
  ].filter((name): name is string => typeof name === 'string' && name.trim().length > 0);
  const cardSelectPrompt = typeof input.state.card_select?.prompt === 'string' && input.state.card_select.prompt.trim()
    ? input.state.card_select.prompt
    : '';
  const entityNotes = store?.listEntityNotesForDecision(input.state, {
    candidateTexts: [
      ...input.candidates.map(c => c.label),
      ...(typeof dominionDesc === 'string' && dominionDesc ? [dominionDesc] : []),
      ...(cardSelectPrompt ? [cardSelectPrompt] : []),
      ...mapBossNames,
    ],
    entityNames: entityNoteTargets,
    deckEntityNames: collectDeckEntityNames(input.state),
    limit: 5,
  }) ?? [];
  if (input.decisionId && (playbookRules.length || entityNotes.length)) {
    store?.recordPlaybookInjected?.([...playbookRules, ...entityNotes].map(r => r.rule_id));
  }
  const formattedPlaybookRules = playbookRules.map(r => ({
    id: r.rule_id,
    scene: r.scope_key,
    source: r.source_kind,
    ...(r.speaker ? { speaker: r.speaker } : {}),
    rule: r.rule_text,
    ...(r.applied_count >= 2 || input.announcedLearningIds?.has(r.rule_id) ? { already_announced: true } : {}),
  }));
  const formattedEntityNotes = entityNotes.map(r => ({
    id: r.rule_id,
    entity: r.scope_key,
    source: r.source_kind,
    ...(r.speaker ? { speaker: r.speaker } : {}),
    note: r.rule_text,
    ...(r.applied_count >= 2 || input.announcedLearningIds?.has(r.rule_id) ? { already_announced: true } : {}),
  }));
  // 经验按适用条件筛选：条件不满足的不下发，无条件条目按《实体》相关性过滤；正文按提示词口径截断。
  const matchedExps = (store?.listApplicableStrategyExperiences(input.state, {
    decisionType: input.decision, limit: 6,
  }) ?? [])
    .filter(entry => entry.lesson_text.trim().length > 0)
    .filter(entry => isTextEntityRelevant(`${entry.lesson_text} ${entry.counterexample ?? ''}`, contextEntities))
    .filter(entry => isExperienceContextuallyApplicable(entry.lesson_text, input.state, input.decision));
  if (input.decisionId && matchedExps.length > 0) {
    store?.recordRecalledExperiences?.(input.decisionId, matchedExps.map(e => e.experience_id));
  }
  const hasTrialExperience = matchedExps.some(entry => entry.trial === true);
  const relevantExp = matchedExps.map(entry => ({
    id: entry.experience_id,
    source: entry.source ?? 'self',
    ...(entry.speaker ? { speaker: entry.speaker } : {}),
    decision_type: entry.decision_type,
    confidence: entry.confidence,
    supporting_runs: entry.supporting_runs,
    ...(entry.trial ? { trial: true } : {}),
    ...((entry.supporting_runs >= 3 && !entry.trial) || input.announcedLearningIds?.has(entry.experience_id)
      ? { already_announced: true }
      : {}),
    ...(entry.challenging_runs > 0 ? { challenging_runs: entry.challenging_runs } : {}),
    lesson: compactStrategyLesson(entry.lesson_text, 140),
    ...(entry.counterexample ? { counterexample: clampText(entry.counterexample, 80) } : {}),
    ...(entry.manual_review_needed ? {
      manual_review_needed: true,
      checks: entry.checks.slice(0, 3).map(check => clampText(check, 40)),
    } : {}),
  }));
  const rawContinuity = store && input.runId
    ? store.readRunContinuity(input.runId, { act: getSts2Act(input.state) })
    : null;
  const continuity = rawContinuity ? projectSts2ContinuityForPrompt(rawContinuity) : null;
  const eventPlanNotice = readLocalEventPlanNotice(input.runId, input.state);
  const eventPlanProgress = readLocalEventPlanProgress(input.runId, input.state);
  const eventMultiBranchHint = input.decision === 'event'
    && (input.state.event?.options ?? []).some(opt => {
      if (!Array.isArray(opt.predicted_structured)) return false;
      let branchCount = 0;
      for (const item of opt.predicted_structured) {
        if (!item || typeof item !== 'object') continue;
        const pType = String((item as Record<string, unknown>).PredictionType ?? '');
        if (pType === 'CardBundle' || pType === 'CardResult') branchCount += 1;
      }
      return branchCount > 1;
    })
    ? '当前事件选项已展开后续多分支/卡包预览：若所选选项后续需选卡包或下页二选一，请在 follow_up 中一并指定目标（如 target_bundle 或 event_option 的 target_option，可填选项名或核心效果关键词）。'
    : undefined;
  const teachingChecks = projectSts2TeachingChecksForPrompt(
    (store?.readPendingTeachingChecks({
      runId: input.runId,
      limit: 6,
      gameCharacter: currentCharacter,
      runMode: currentRunMode,
      decisionType: input.decision,
    }) ?? [])
      .filter(check => !isShallowSts2Lesson(`${check.question} ${check.hypothesis}`))
      .filter(check => isTextEntityRelevant(`${check.question} ${check.hypothesis} ${check.next_check}`, contextEntities))
      .slice(0, 2),
    input.announcedLearningIds,
  );

  const selection = input.state.card_select;
  const multiSelectRule = selection && MULTI_SELECT_DECISIONS.has(input.decision) ? {
    selected: getSts2SelectedCardIndexes(selection),
    min_cards: selection.enchant_selection?.MinSelect ?? selection.min_cards ?? selection.transform_selection?.RequiredCount,
    max_cards: selection.enchant_selection?.MaxSelect ?? selection.max_cards ?? selection.transform_selection?.RequiredCount,
    can_confirm: selection.can_confirm === true,
  } : undefined;

  const deckIdCounts = new Map<string, number>();
  const deckNameCounts = new Map<string, number>();
  const deckUpgradedIdCounts = new Map<string, number>();
  const deckUpgradedNameCounts = new Map<string, number>();
  if ((input.decision === 'card_reward' || input.decision === 'shop' || input.decision === 'card_select' || input.decision === 'bundle_select' || input.decision === 'crystal_sphere') && Array.isArray(input.state.player?.deck)) {
    for (const d of input.state.player.deck) {
      const idKey = String(d.id || '').trim().toUpperCase();
      const baseName = String(d.name || '').replace(/\++$/u, '').trim();
      const upgraded = d.is_upgraded === true || (d.upgrades ?? 0) > 0 || String(d.name ?? '').endsWith('+');
      if (idKey) {
        deckIdCounts.set(idKey, (deckIdCounts.get(idKey) ?? 0) + 1);
        if (upgraded) deckUpgradedIdCounts.set(idKey, (deckUpgradedIdCounts.get(idKey) ?? 0) + 1);
      }
      if (baseName) {
        deckNameCounts.set(baseName, (deckNameCounts.get(baseName) ?? 0) + 1);
        if (upgraded) deckUpgradedNameCounts.set(baseName, (deckUpgradedNameCounts.get(baseName) ?? 0) + 1);
      }
    }
  }
  const deckSize = Array.isArray(input.state.player?.deck) ? input.state.player.deck.length : 0;
  const playerHp = input.state.player?.current_hp ?? input.state.player?.hp;
  const playerMaxHp = input.state.player?.max_hp;
  // 事件选项正文按候选序号回查：候选标签只带标题，净变化要读完整选项文本。
  const eventOptionTexts = new Map<number, string>();
  if (input.decision === 'event') {
    (input.state.event?.options ?? []).forEach((option, position) => {
      const index = option.index ?? position;
      eventOptionTexts.set(index, [option.title, option.description, option.text].filter(Boolean).join(' '));
    });
  }

  const mechanicNotes = collectContextMechanicNotes(input, deps.knowledge);
  const bossTargets = (input.decision === 'map_route_plan' || input.decision === 'map_route'
    || input.decision === 'event' || input.decision === 'neow')
    ? collectActBossTargets(input)
    : null;
  const actBossSummary = buildActBossSummary(input);
  const resolvedBossBriefs = bossTargets && (bossTargets.bossIds.length > 0 || bossTargets.bossNames.length > 0)
    ? resolveSts2BossBriefs(bossTargets)
    : null;
  const bossBriefs = resolvedBossBriefs?.briefs.length
    ? formatSts2BossBriefs(resolvedBossBriefs.briefs)
    : undefined;
  const bossSource = undefined;
  const eventSource = (input.decision === 'event' || input.decision === 'neow') && input.state.event && deps.knowledge?.getEventSourceContext
    ? (() => {
        const ev = input.state.event!;
        const options = ev.options ?? [];
        if (options.length > 0 && options.every(o => o.is_proceed === true || o.option_id === 'PROCEED')) {
          return undefined;
        }
        const optionRelicIds = options
          .map(o => {
            const extra = o as { relic_id?: string; relic?: { id?: string } };
            return extra.relic_id ?? extra.relic?.id;
          })
          .filter((id): id is string => typeof id === 'string' && id.trim().length > 0);
        return deps.knowledge!.getEventSourceContext({
          eventId: ev.event_id,
          eventName: ev.event_name,
          isAncient: ev.is_ancient === true || input.decision === 'neow',
          ...(optionRelicIds.length ? { optionRelicIds } : {}),
        });
      })()
    : undefined;
  const shopBudget = input.decision === 'shop' ? buildShopBudgetSummary(input.state) : undefined;
  const shopOutlook = buildShopOutlook(input);
  const sceneAct = getSts2Act(input.state);
  const includeCommunityStats = isSts2CommunityStatsEnabled();
  const hasAct3DoubleBoss = sceneAct === 3
    && (isDreadMode || getSts2RunAscension(input.state.run) >= 10);
  const sceneRule = buildSts2SceneRule(input.decision, {
    act: sceneAct,
    hasAct3DoubleBoss,
    hasDoomContext: hasSts2DoomContext(input.state, input.candidates),
    includeCommunityStats,
  });
  const fakeMerchantRule = input.decision === 'shop'
    && input.state.state_type === 'fake_merchant'
    && input.state.fake_merchant?.started_fight !== true
    ? STS2_FAKE_MERCHANT_RULES
    : undefined;
  const conciseOutput = CONCISE_OUTPUT_DECISIONS.has(input.decision)
    && (input.decision !== 'map_route' || input.candidates.length <= 2);
  const crystalComparison = buildLocalCrystalSphereComparison(input.decision, input.state, input.candidates);
  const transformComparison = buildLocalTransformComparison(input.decision, input.state, input.candidates);
  const rawEffectiveCandidates = crystalComparison
    ? projectLocalCrystalSphereCandidates(input.candidates, crystalComparison)
    : input.decision === 'shop'
      ? enrichShopCardCandidates(input.state, input.candidates)
      : input.candidates;
  const effectiveCandidates = input.decision === 'card_reward'
    ? rawEffectiveCandidates.map(c => (c.index >= 0 ? { ...c, label: cleanSts2CardDescription(c.label) } : c))
    : rawEffectiveCandidates;
  const enchantSemantics = collectEnchantSemantics(input, deps.knowledge, effectiveCandidates);
  const candidateMechanics = collectCandidateMechanics(input, effectiveCandidates, deps.knowledge);
  const tacticalSkills = collectSts2TacticalSkills({
    decision: input.decision,
    state: input.state,
  });
  // 营地结合下一个房间类型与已激活缩放仪判断开战回血，避免路线未同步时漏算。
  const restValues = input.decision === 'rest_site'
    ? buildSts2RestValues(input.state, { nextNodeType: input.routeContext?.remainingNodeTypes?.[0] })
    : undefined;

  const disableBuildInjection = isSts2BuildInjectionDisabled(deps);
  const buildMatcher = disableBuildInjection
    ? undefined
    : resolveActiveBuildMatcher(input.decision, input.state, currentCharacter, deps.knowledge);

  // 新增选牌类 card_select（如事件 5 选 1 拿新卡）：非移除/变化/弃消耗/复制页面，且存在未入库的新卡实例。
  const selectPrompt = String(input.state.card_select?.prompt ?? '');
  const selectScreenType = String(input.state.card_select?.screen_type ?? '');
  const isAddCardSelect = input.decision === 'card_select'
    && !/移除|删除|变化|变换|转化|弃|消耗|复制|\bremove\b|\btransform\b|\bdiscard\b|\bexhaust\b|\bduplicate\b/iu.test(`${selectScreenType} ${selectPrompt}`)
    && Boolean(input.state.card_select?.cards?.some(item => {
      const ext = item as { identity_status?: string; card_instance_id?: string };
      return ext.identity_status === 'Unresolved' || !ext.card_instance_id;
    }));

  const currentAct = getSts2Act(input.state);
  const currentAscension = getSts2RunAscension(input.state.run);
  const solverWinRateSnapshot = (
    input.decision === 'card_reward'
    || input.decision === 'shop'
    || input.decision === 'crystal_sphere'
    || isAddCardSelect
    || input.decision === 'bundle_select'
  ) && currentAct !== null && currentAct >= 1 && store?.getSolverCardWinRateStats
    ? store.getSolverCardWinRateStats({
        character: currentCharacter,
        runMode: currentRunMode,
        ascension: currentAscension,
        act: currentAct,
      })
    : null;
  // 遗物按获取后的真实进入幕数对齐基线，消除中后期遗物的幸存者虚高。
  const relicTargetAct = input.decision === 'boss_relic'
    ? (currentAct !== null ? Math.min(3, currentAct + 1) : 2)
    : (currentAct ?? 1);
  const solverRelicWinRateSnapshot = SPIRE_CODEX_RELIC_DECISIONS.has(input.decision)
    && store?.getSolverCardWinRateStats
    ? store.getSolverCardWinRateStats({
        character: currentCharacter,
        runMode: currentRunMode,
        ascension: currentAscension,
        act: relicTargetAct,
      })
    : null;

  const isRouteDecision = ['map_route', 'map_route_plan'].includes(input.decision);
  const routeAct = getSts2Act(input.state) ?? 1;
  const actNormalCombatsDone = (input.recentCombats ?? []).filter(r => r.act === routeAct && r.combatType === 'monster').length;
  const routeWeakPoolLeft = isRouteDecision ? resolveSts2NormalPoolInfo(input.state, actNormalCombatsDone).weakPoolLeft : 0;
  const cardEnchantHookInfo = input.decision === 'card_enchant' && deps.knowledge?.getEnchantHookSemantics
    ? (() => {
        const enchantId = resolveSelectionEnchantId(input.state, effectiveCandidates);
        return enchantId ? deps.knowledge.getEnchantHookSemantics(enchantId) : null;
      })()
    : null;

  const candidateDtos = effectiveCandidates.map<Record<string, unknown>>(c => {
      const selectCards = input.state.card_select?.cards;
      const card = selectCards?.[c.index] ?? selectCards?.find(item => item.index === c.index);
      const rewardCard = input.decision === 'card_reward' && c.index >= 0
        ? (input.state.card_reward?.cards?.[c.index] ?? input.state.card_reward?.cards?.find(item => item.index === c.index))
        : undefined;
      const candidateHead = extractCandidateHeadName(c.label);
      const isShopCardCandidate = input.decision === 'shop'
        && c.index >= 0
        && Boolean(c.cardIds?.[0])
        && !/[（(](?:relic|potion|removal|remove|service)[，,）)]/iu.test(c.label);
      const shopCardItems = isShopCardCandidate
        ? ((input.state.state_type === 'fake_merchant' ? input.state.fake_merchant?.shop : input.state.shop)?.items ?? [])
          .filter(item => item.category === 'card' && Boolean(item.card_id || item.card_name || item.name))
        : [];
      const normalizedOfferCardId = c.cardIds?.[0] ? normalizeSts2CardId(c.cardIds[0]) : '';
      const shopSlot = c.actions?.find(action =>
        action.action === 'shop_purchase' && typeof action.index === 'number')?.index;
      const shopCardItem = isShopCardCandidate
        ? (normalizedOfferCardId
            ? shopCardItems.find(item => item.card_id && normalizeSts2CardId(item.card_id) === normalizedOfferCardId)
            : undefined)
          ?? (candidateHead
            ? shopCardItems.find(item => (item.card_name ?? item.name)?.trim() === candidateHead)
            : undefined)
          ?? (shopSlot !== undefined
            ? shopCardItems.find(item => item.index === shopSlot)
            : undefined)
        : undefined;
      const isOfferedCardUpgraded = /\+$/.test(candidateHead)
        || rewardCard?.is_upgraded === true
        || (rewardCard?.upgrades ?? 0) > 0
        || card?.is_upgraded === true
        || (card?.upgrades ?? 0) > 0
        || isShopItemCardUpgraded(shopCardItem);
      const offeredCardId = c.cardIds?.[0] ?? rewardCard?.id ?? card?.id;
      // 强化页按实例附着；选牌奖励、商店与新增选牌事件为未升级卡牌候选预注入升级差值，避免额外查证一次升级效果。
      const upgradeDiff = input.decision === 'card_upgrade' && c.index >= 0
        ? buildSts2UpgradeDiffFromCard(card)
        : (input.decision === 'card_reward' || isShopCardCandidate || isAddCardSelect) && c.index >= 0 && !isOfferedCardUpgraded && offeredCardId
          ? buildSts2UpgradeDiffFromPreview(deps.knowledge?.getCardUpgradePreview?.(offeredCardId))
          : undefined;
      let ownedInDeck = 0;
      let sameUpgraded = 0;
      let open5Rate: string | undefined;
      let community: ProjectedCommunity | undefined;
      if ((input.decision === 'card_reward' || input.decision === 'shop' || isAddCardSelect) && c.index >= 0) {
        const baseName = extractCandidateHeadName(c.label).replace(/\++$/u, '').trim();
        if (c.cardIds?.length) {
          ownedInDeck = c.cardIds.reduce((sum, cid) => sum + (deckIdCounts.get(cid.trim().toUpperCase()) ?? 0), 0);
          sameUpgraded = c.cardIds.reduce((sum, cid) => sum + (deckUpgradedIdCounts.get(cid.trim().toUpperCase()) ?? 0), 0);
        } else {
          ownedInDeck = deckNameCounts.get(baseName) ?? 0;
          sameUpgraded = deckUpgradedNameCounts.get(baseName) ?? 0;
        }
        if ((input.decision === 'card_reward' || isAddCardSelect) && deckSize > 0) {
          open5Rate = formatSts2OpeningHandRate(deckSize, ownedInDeck);
        }
      }
      const communityScene: Sts2CommunityScene | null = (input.decision === 'card_reward' || isAddCardSelect)
        ? 'card_reward'
        : input.decision === 'shop'
          ? 'shop'
          : (input.decision === 'card_upgrade' || (input.decision === 'rest_site' && Boolean(c.cardIds?.length)))
            ? 'card_upgrade'
            : null;
      const currentAct = getSts2Act(input.state) ?? 1;
      const currentFloor = getSts2Floor(input.state) ?? 0;
      const communityCardId = c.cardIds?.[0] ?? (isAddCardSelect ? card?.id : undefined);
      if (includeCommunityStats && communityScene && c.index >= 0 && communityCardId) {
        community = projectCardCommunityForDraft({
          knowledge: deps.knowledge,
          cardId: communityCardId,
          cardName: card?.name ?? extractCandidateHeadName(c.label),
          character: currentCharacter,
          act: currentAct,
          floor: currentFloor,
          scene: communityScene,
          isUpgraded: isOfferedCardUpgraded,
          ownedInDeck,
          blendSolver: input.decision === 'card_reward' || input.decision === 'shop' || isAddCardSelect,
          solverSnapshot: solverWinRateSnapshot,
        });
      }
      let bundleCards: BundleCardCommunityItem[] | undefined;
      if (input.decision === 'bundle_select' && c.index >= 0) {
        const bundles = input.state.bundle_select?.bundles ?? [];
        const bundle = bundles.find(b => b.index === c.index) ?? bundles[c.index];
        const rawCards = bundle?.cards ?? [];
        if (rawCards.length > 0) {
          const items: BundleCardCommunityItem[] = rawCards.map(bCard => {
            const bCardId = String(bCard.id ?? '').trim();
            const bCardName = String(bCard.name ?? bCardId).trim();
            const normId = bCardId ? bCardId.toUpperCase() : '';
            const bOwned = normId
              ? (deckIdCounts.get(normId) ?? 0)
              : (deckNameCounts.get(bCardName.replace(/\++$/u, '').trim()) ?? 0);
            const bUpgraded = bCard.is_upgraded === true || (bCard.upgrades ?? 0) > 0 || /\+$/.test(bCardName);
            const cardCommunity = includeCommunityStats
              ? projectCardCommunityForDraft({
                  knowledge: deps.knowledge,
                  cardId: bCardId,
                  cardName: bCardName,
                  character: currentCharacter,
                  act: currentAct,
                  floor: currentFloor,
                  scene: 'card_reward',
                  isUpgraded: bUpgraded,
                  ownedInDeck: bOwned,
                  blendSolver: true,
                  solverSnapshot: solverWinRateSnapshot,
                })
              : undefined;
            return {
              id: bCardId,
              name: bCardName,
              ...(bOwned > 0 ? { owned_in_deck: bOwned } : {}),
              ...(cardCommunity ? { community: cardCommunity } : {}),
            };
          });
          if (items.some(item => item.community)) {
            bundleCards = items;
          }
        }
      }
      const isEventLikeScene = input.decision === 'event' || input.decision === 'neow' || input.decision === 'ancient';
      const resolvedEventOpt = isEventLikeScene && c.index >= 0
        ? resolveEventOptionForCandidate(input.state, c)
        : { eventOpt: undefined, isExpandedPrediction: false };
      const eventOpt = resolvedEventOpt.eventOpt;
      const hasPrediction = c.index >= 0 && (
        resolvedEventOpt.isExpandedPrediction
        || hasCandidateRewardPrediction(input.decision, input.state, c, eventOpt)
      );
      // 预测揭示的是本次实际会拿到/变化/升级的内容，选项自身的 relic_stats/event_option_stats 只是盲选均值：
      // 有预测时一律标 blind_avg=true：选项自身胜率是平均强度基准，prediction/predicted_*_stats 只作本次揭晓内容的上下浮动素材。
      const structuredPredictions = isEventLikeScene && c.index >= 0
        ? collectStructuredPredictions(eventOpt, deps.knowledge)
        : EMPTY_STRUCTURED_PREDICTIONS;
      const predictionText = isEventLikeScene && c.index >= 0
        ? `${eventOpt?.title ?? ''} ${eventOpt?.description ?? ''} ${eventOpt?.text ?? ''} ${c.label ?? ''}`
        : '';
      const predictionSemantics = hasPrediction
        ? inferPredictionSemantics(predictionText, structuredPredictions)
        : undefined;
      // 仅对第 2 幕及以后、本职业常规卡池的多包预测提示「按额外抓牌机会计」：
      // 避免大量展开的预测牌被当成独有核心全额计价；第 1 幕开局（如涅奥卷轴箱）与跨职业卡包不贴此标签。
      const predictedRewardCardsForEconomy = isEventLikeScene && c.index >= 0
        ? [...structuredPredictions.cards, ...structuredPredictions.bundles.flatMap(bundle => bundle.cards)]
        : [];
      const currentPoolKeyForEconomy = normalizeBuildCharacterKey(currentCharacter);
      const predictedOwnPoolOrdinaryCards = predictedRewardCardsForEconomy.length > 0
        && (getSts2Act(input.state) ?? 1) >= 2
        && predictedRewardCardsForEconomy.every(card => {
          const rarity = deps.knowledge?.getCardRarity?.(card.id);
          if (rarity && !/^(?:Common|Uncommon|Rare)$/iu.test(rarity)) return false;
          const poolKey = deps.knowledge?.getCommunityCardPoolKey?.(card.id);
          return !poolKey || poolKey === currentPoolKeyForEconomy;
        });
      const spireCodexRunMode = isSts2DreadMode(input.state) ? 'dread' : undefined;
      let relicStats: (ReturnType<NonNullable<Sts2LocalKnowledge['getSpireCodexRelicStats']>> & {
        blind_avg?: true;
      }) | undefined;
      let predictedRelicStats: Array<ReturnType<NonNullable<Sts2LocalKnowledge['getSpireCodexRelicStats']>> & {
        id: string;
        name?: string;
        blind_avg: true;
      }> | undefined;
      if (includeCommunityStats && SPIRE_CODEX_RELIC_DECISIONS.has(input.decision) && c.index >= 0 && deps.knowledge?.getSpireCodexRelicStats) {
        let relicId: string | undefined;
        let predictedRelics: Array<{ relicId: string; name?: string }> = [];
        if (input.decision === 'event' || input.decision === 'neow' || input.decision === 'ancient') {
          predictedRelics = collectStructuredPredictedRelics(eventOpt, deps.knowledge);
          if (typeof eventOpt?.relic_id === 'string' && eventOpt.relic_id.trim()) {
            relicId = eventOpt.relic_id.trim();
          } else if (input.state.event?.is_ancient) {
            const rawOptId = String((eventOpt as { option_id?: unknown; id?: unknown } | undefined)?.option_id
              ?? (eventOpt as { id?: unknown } | undefined)?.id ?? '');
            if (rawOptId.includes('.options.')) {
              relicId = rawOptId.slice(rawOptId.lastIndexOf('.options.') + '.options.'.length).trim();
            }
          } else {
            const relicTitle = eventOpt?.title?.trim() || extractCandidateHeadName(c.label);
            relicId = deps.knowledge?.resolveRelicIdByName?.(relicTitle);
          }
          if (!relicId && predictedRelics.length === 1) {
            relicId = predictedRelics[0]!.relicId;
          }
        } else {
          relicId = resolveCandidateRelicInfo(input.decision, input.state, c, deps.knowledge)?.relicId;
        }
        if (relicId) {
          const stats = deps.knowledge.getSpireCodexRelicStats({
            relicId,
            character: currentCharacter,
            runMode: spireCodexRunMode,
          });
          if (stats) {
            const blendedStats = attachSolverRelicBlend(stats, relicId, solverRelicWinRateSnapshot);
            relicStats = hasPrediction ? { ...blendedStats, blind_avg: true } : blendedStats;
          }
        }
        // 多件预测遗物（巨大扭蛋、玩偶房、召唤铃铛等）或预测遗物不同于选项自身遗物（小型扭蛋）时，
        // 逐件输出预测遗物的实测统计；仅当预测遗物就是选项自身且只有 1 件时避免与 relic_stats 重复。
        const predictedRelicIsOptionItself = predictedRelics.length === 1 && relicId === predictedRelics[0]!.relicId;
        if (predictedRelics.length > 0 && !predictedRelicIsOptionItself) {
          const list = predictedRelics
            .map(item => {
              const stats = deps.knowledge?.getSpireCodexRelicStats?.({
                relicId: item.relicId,
                character: currentCharacter,
                runMode: spireCodexRunMode,
              });
              if (!stats) return null;
              const blendedStats = attachSolverRelicBlend(stats, item.relicId, solverRelicWinRateSnapshot);
              return {
                id: item.relicId,
                ...(item.name ? { name: item.name } : {}),
                ...blendedStats,
                blind_avg: true as const,
              };
            })
            .filter((item): item is NonNullable<typeof item> => item !== null);
          if (list.length > 0) predictedRelicStats = list;
        }
      }
      let predictedCardStats: Array<Record<string, unknown>> | undefined;
      if (includeCommunityStats && isEventLikeScene && c.index >= 0) {
        const seenPredIds = new Set<string>();
        const resolvePredictedRole = (card: PredictedCardRecord): PredictedCardRole => {
          if (card.penalty) return 'penalty';
          const kind = predictionSemantics?.kind;
          if (kind === 'transform') return 'transform';
          if (kind === 'upgrade' || kind === 'downgrade') return card.isUpgraded ? 'upgrade' : 'downgrade';
          return 'reward';
        };
        const allPredictedCards: Array<PredictedCardRecord & { role: PredictedCardRole }> = [];
        const candidates = [
          ...structuredPredictions.cards,
          ...structuredPredictions.bundles.flatMap(bundle => bundle.cards),
        ];
        for (const card of candidates) {
          const key = `${card.id.toUpperCase()}#${card.isUpgraded ? '1' : '0'}`;
          if (seenPredIds.has(key)) continue;
          seenPredIds.add(key);
          allPredictedCards.push({ ...card, role: resolvePredictedRole(card) });
        }
        if (allPredictedCards.length > 0) {
          const items = allPredictedCards.map(pCard => {
            const normId = pCard.id.toUpperCase();
            const baseName = pCard.name.replace(/\++$/u, '').trim();
            const bOwned = deckIdCounts.get(normId) ?? deckNameCounts.get(baseName) ?? 0;
            const cardCommunity = pCard.role === 'penalty'
              ? undefined
              : projectCardCommunityForDraft({
                  knowledge: deps.knowledge,
                  cardId: pCard.id,
                  cardName: pCard.name,
                  character: currentCharacter,
                  act: currentAct,
                  floor: currentFloor,
                  scene: 'card_reward',
                  isUpgraded: pCard.isUpgraded,
                  ownedInDeck: bOwned,
                  blendSolver: true,
                  solverSnapshot: solverWinRateSnapshot,
                });
            const pUpgradeDiff = pCard.role === 'reward' && !pCard.isUpgraded && deps.knowledge?.getCardUpgradePreview
              ? buildSts2UpgradeDiffFromPreview(deps.knowledge.getCardUpgradePreview(pCard.id))
              : undefined;
            return {
              id: pCard.id,
              name: pCard.name,
              role: pCard.role,
              ...(bOwned > 0 ? { owned_in_deck: bOwned } : {}),
              ...(cardCommunity ? { community: cardCommunity } : {}),
              ...(pUpgradeDiff ? { upgrade_diff: pUpgradeDiff } : {}),
            };
          }).filter(item => item.role !== 'reward' || Boolean(item.community));
          if (items.length > 0) predictedCardStats = items;
        }
      }
      // 跨职业卡包选项（如色彩哲学家给出其他职业的卡包）的盲选基准来自「选该颜色的所有玩家」，
      // 口径与当前职业错位，还会把反正会跳掉的废牌包算进均值，因此不下发 event_option_stats。
      const currentCharacterKey = normalizeBuildCharacterKey(currentCharacter);
      const predictedCardPoolKeys = isEventLikeScene
        ? [...structuredPredictions.cards, ...structuredPredictions.bundles.flatMap(bundle => bundle.cards)]
            .map(card => deps.knowledge?.getCommunityCardPoolKey?.(card.id))
        : [];
      const isCrossClassPackOption = predictedCardPoolKeys.some(pool =>
        Boolean(pool) && pool !== currentCharacterKey && pool !== 'colorless' && pool !== 'event');
      let eventOptionStats: (ReturnType<NonNullable<Sts2LocalKnowledge['getSpireCodexEventOptionStats']>> & { blind_avg?: true }) | undefined;
      if (includeCommunityStats && input.decision === 'event' && !input.state.event?.is_ancient && c.index >= 0
        && !eventOpt?.is_proceed && !isCrossClassPackOption && deps.knowledge?.getSpireCodexEventOptionStats) {
        const { optionId, isExpandedPlan } = resolveSpireCodexEventOptionId(
          input.state.event?.event_id,
          eventOpt,
          c,
        );
        if (optionId) {
          const stats = deps.knowledge.getSpireCodexEventOptionStats({
            eventId: input.state.event?.event_id,
            optionId,
            runMode: spireCodexRunMode,
          });
          if (stats) {
            eventOptionStats = (hasPrediction || isExpandedPlan) ? { ...stats, blind_avg: true } : stats;
          }
        }
      }
      const eventEconomy = input.decision === 'event' && c.index >= 0
        ? describeSts2EventEconomy(eventOptionTexts.get(c.index), playerHp ?? 0, playerMaxHp ?? 0)
        : undefined;
      const referencedCards = c.index >= 0
        ? resolveCandidateReferencedCards(input.decision, input.state, c, deps.knowledge)
        : undefined;
      const handClogCheck = (input.decision === 'card_reward' || input.decision === 'shop') && c.index >= 0
        ? resolveCandidateHandClogCheck(input.state, c, referencedCards, rewardCard ?? shopCardItem)
        : undefined;
      const topSmithCandidates = input.decision === 'rest_site' && c.index >= 0
        ? resolveRestSiteTopSmithCandidates(input.state, c, currentCharacter, currentAct, deps.knowledge, includeCommunityStats)
        : undefined;
      const enchantCarriers = input.decision === 'event' && c.index >= 0
        ? resolveEventEnchantCarriers(input.state, c, deps.knowledge)
        : undefined;
      let enchantScaling: string | undefined;
      if (cardEnchantHookInfo && card && c.index >= 0) {
        const kind: 'damage' | 'block' | null = cardEnchantHookInfo.semantics.block_hook
          ? 'block'
          : cardEnchantHookInfo.semantics.damage_hook
            ? 'damage'
            : null;
        if (kind) {
          const scaling = analyzeCardEnchantScaling(card, kind);
          if (scaling && (scaling.mode !== 'fixed' || (scaling.segments ?? 1) >= 2)) {
            enchantScaling = `${scaling.label}，${cardEnchantHookInfo.title}逐段生效`;
          }
        }
      }
      const routeDp = isRouteDecision
        ? summarizeSts2Route(input.state.map, c.route_start ?? c.route_nodes?.[0])
        : undefined;
      const routePace = isRouteDecision && c.route_nodes?.length
        ? formatSts2RoutePace(c.route_nodes, routeWeakPoolLeft, {
            currentGold: input.state.player?.gold,
            dread: isSts2DreadMode(input.state),
          })
        : undefined;
      const buildSynergy = buildMatcher?.getCandidateSynergy(c);
      const resultRef = 'result_ref' in c && typeof c.result_ref === 'string' ? c.result_ref : undefined;
      const prediction = predictionSemantics
        ? {
            kind: predictionSemantics.kind,
            ...(predictionSemantics.choose_count !== undefined ? { choose_count: predictionSemantics.choose_count } : {}),
            ...(predictionSemantics.choose_any ? { choose_any: true } : {}),
            ...(predictionSemantics.skippable ? { skippable: true } : {}),
            ...(predictionSemantics.bundle_count !== undefined ? { bundle_count: predictionSemantics.bundle_count } : {}),
            ...(predictionSemantics.bundle_size !== undefined ? { bundle_size: predictionSemantics.bundle_size } : {}),
            ...(predictionSemantics.remove_count !== undefined ? { remove_count: predictionSemantics.remove_count } : {}),
            ...(predictionSemantics.effects?.length ? { effects: predictionSemantics.effects } : {}),
            ...(predictionSemantics.kind === 'choose_bundle' && predictedOwnPoolOrdinaryCards
              ? { note: '多包预测牌按额外抓牌机会计（后续卡牌奖励/商店也能抓），勿把展开篇幅当独有核心全额计' }
              : {}),
          }
        : undefined;
      return {
        index: c.index,
        label: c.label,
        ...(resultRef ? { result_ref: resultRef } : {}),
        ...(c.cardIds?.length ? { cardIds: c.cardIds } : {}),
        ...(ownedInDeck > 0 ? { owned_in_deck: ownedInDeck } : {}),
        ...(sameUpgraded > 0 ? { same_upgraded: sameUpgraded } : {}),
        ...(open5Rate ? { open5_rate: open5Rate } : {}),
        ...(community ? { community } : {}),
        ...(bundleCards ? { bundle_cards: bundleCards } : {}),
        ...(relicStats ? { relic_stats: relicStats } : {}),
        ...(predictedRelicStats ? { predicted_relic_stats: predictedRelicStats } : {}),
        ...(predictedCardStats ? { predicted_card_stats: predictedCardStats } : {}),
        ...(eventOptionStats ? { event_option_stats: eventOptionStats } : {}),
        ...(prediction ? { prediction } : {}),
        ...(buildSynergy ? { build_synergy: buildSynergy } : {}),
        ...(referencedCards ? { referenced_cards: referencedCards } : {}),
        ...(handClogCheck ? { hand_clog_check: handClogCheck } : {}),
        ...(topSmithCandidates ? { top_smith_candidates: topSmithCandidates } : {}),
        ...(enchantCarriers ? { enchant_carriers: enchantCarriers } : {}),
        ...(enchantScaling ? { enchant_scaling: enchantScaling } : {}),
        ...(c.route_nodes?.length ? { route_nodes: formatCompactRouteNodes(c.route_nodes) } : {}),
        ...(routePace ? { route_pace: routePace } : {}),
        ...(routeDp ? { route_dp: formatSts2RouteSummary(routeDp) } : {}),
        ...(eventEconomy ? eventEconomy : {}),
        ...(upgradeDiff ? { upgrade_diff: upgradeDiff } : {}),
      };
  });
  const persistedCombatLossSummary = input.runId && ['rest_site', 'map_route_plan', 'map_route'].includes(input.decision)
    ? deps.store?.getRunActCombatLossSummary?.(input.runId, {
        currentAct: getSts2Act(input.state),
        currentFloor: getSts2Floor(input.state),
      })
    : undefined;
  const recentCombatPerf = ['rest_site', 'map_route_plan', 'map_route'].includes(input.decision)
    ? buildRecentCombatPerformance(input.recentCombats, getSts2Act(input.state), input.state, persistedCombatLossSummary, {
        eliteOnly: input.decision === 'rest_site',
      })
    : undefined;
  const campfireSmithContext = isRouteDecision
    ? buildCampfireSmithContext(input.state)
    : undefined;
  const deckCombatHealth = buildDeckCombatHealth(input, deps);
  const deckCapabilities = DECK_CAPABILITY_DECISIONS.has(input.decision)
    ? computeDeckCapabilities(input.state)
    : undefined;
  const playstyleMode = getSts2PlaystyleInjectionMode(deps?.playstyleInjectionMode);
  const rawPlaystyle = playstyleMode !== 'off' && store && PLAYSTYLE_DECISIONS.has(input.decision) && currentCharacter
    ? store.readCharacterPlaystyle(currentCharacter)
    : null;
  const sampleTotal = rawPlaystyle ? rawPlaystyle.win_runs + rawPlaystyle.loss_runs : 0;
  const isRoutePlaystyleScene = PLAYSTYLE_ROUTE_DECISIONS.has(input.decision);
  const recentRunIds = rawPlaystyle && !isRoutePlaystyleScene && store
    ? store.getRecentPlaystyleRunIds(currentCharacter, 40)
    : [];
  let characterPlaystyle: Record<string, unknown> | undefined;
  if (rawPlaystyle?.style_summary) {
    if (isRoutePlaystyleScene) {
      if (rawPlaystyle.route_risk_style) {
        characterPlaystyle = {
          character: rawPlaystyle.game_character,
          route_risk_style: rawPlaystyle.route_risk_style,
          ...(sampleTotal > 0 ? { sample_record: `${rawPlaystyle.win_runs}胜${rawPlaystyle.loss_runs}负` } : {}),
          usage_rule: '路线与营地以当前血线、下战威胁与路线收益为主，route_risk_style 仅作同分倾向参考。',
        };
      }
    } else {
      const deckTokens = collectPlaystyleDeckTokens(input.state);
      const bossInfo = collectActBossTargets(input);
      const actBossTargets = [...bossInfo.bossNames, ...bossInfo.bossIds];
      const preparedWinningBuilds = prepareDecisionWinningBuilds({
        builds: rawPlaystyle.winning_builds ?? [],
        store,
        recentRunIds,
        deckTokens,
        requireMatch: playstyleMode !== 'full',
        input,
        actBossTargets,
      });
      const topBuild = preparedWinningBuilds[0];
      const toPromptWinningBuild = (item: PreparedWinningBuild) => ({
        name: item.build.name,
        proficiency: item.proficiency,
        record: `${item.build.wins}胜${item.build.losses ?? 0}负`,
        matched_in_deck: item.ownedPieces,
        engine: item.build.engine,
        ...(item.lastFailure ? { last_failure: item.lastFailure } : {}),
      });
      const hasDraftFields = Boolean(rawPlaystyle.draft_style || rawPlaystyle.aversions.length || topBuild);
      if (playstyleMode === 'full' || topBuild) {
        const winningBuild = topBuild ? toPromptWinningBuild(topBuild) : undefined;
        characterPlaystyle = {
          character: rawPlaystyle.game_character,
          ...(playstyleMode === 'full' && !hasDraftFields ? { summary: rawPlaystyle.style_summary } : {}),
          ...(playstyleMode === 'full' && rawPlaystyle.draft_style ? { draft_style: rawPlaystyle.draft_style } : {}),
          ...(playstyleMode === 'full' && rawPlaystyle.aversions.length ? { aversions: rawPlaystyle.aversions } : {}),
          ...(winningBuild ? { winning_build: winningBuild } : {}),
          ...(sampleTotal > 0 ? { sample_record: `${rawPlaystyle.win_runs}胜${rawPlaystyle.loss_runs}负` } : {}),
          usage_rule: playstyleMode === 'full'
            ? '发牌与实时单卡胜率优先，winning_build 仅作同分参考；须顺发牌而为，不强凑旧配方，也不凌驾于明显胜率差距、硬战力缺口或生存底线之上。'
            : 'winning_build 仅表示当前牌库已体现的历史联动原理（engine）与过往成型后的教训（last_failure），matched_in_deck 是牌库里已持有的对应核心牌；它不是抓牌答案或购物清单，具体抓牌请结合候选牌面与 deck_capabilities 自行判断，顺发牌而为，禁止硬凑未发牌的体系。',
        };
      }
    }
  }
  if (input.decision === 'card_upgrade') applySmithRank(candidateDtos);
  const currentActForCrystal = getSts2Act(input.state) ?? 1;
  const currentFloorForCrystal = getSts2Floor(input.state) ?? 0;
  const enrichedCrystalComparison = crystalComparison
    ? {
        ...crystalComparison,
        cards: crystalComparison.cards.map(card => {
          const cardId = String(card.id ?? '').trim();
          const cardName = String(card.name ?? cardId).trim();
          const normId = cardId ? cardId.toUpperCase() : '';
          const baseName = cardName.replace(/\++$/u, '').trim();
          const ownedInDeck = normId
            ? (deckIdCounts.get(normId) ?? 0)
            : (deckNameCounts.get(baseName) ?? 0);
          const sameUpgraded = normId
            ? (deckUpgradedIdCounts.get(normId) ?? 0)
            : (deckUpgradedNameCounts.get(baseName) ?? 0);
          const isUpgraded = card.is_upgraded === true || (card.upgrades ?? 0) > 0 || /\+$/.test(cardName);
          const community = includeCommunityStats && cardId
            ? projectCardCommunityForDraft({
                knowledge: deps.knowledge,
                cardId,
                cardName,
                character: currentCharacter,
                act: currentActForCrystal,
                floor: currentFloorForCrystal,
                scene: 'card_reward',
                isUpgraded,
                ownedInDeck,
                blendSolver: true,
                solverSnapshot: solverWinRateSnapshot,
              })
            : undefined;
          const rawUpgradeDiff = !isUpgraded && cardId
            ? buildSts2UpgradeDiffFromPreview(deps.knowledge?.getCardUpgradePreview?.(cardId))
            : undefined;
          // 牌面已有 description 与 cost，水晶球卡片仅保留升级后的变化量，避免 51 张牌重复序列化原文。
          const upgradeDiff = rawUpgradeDiff
            ? (() => {
                const { before: _before, cost, ...rest } = rawUpgradeDiff;
                const compact: Record<string, unknown> = { ...rest };
                if (cost && cost.from !== cost.to) compact.cost = cost;
                return Object.keys(compact).length ? compact : undefined;
              })()
            : undefined;
          const buildSynergy = buildMatcher?.getCandidateSynergy({
            index: 0,
            label: cardName,
            ...(cardId ? { cardIds: [cardId] } : {}),
          });
          return {
            ...card,
            ...(typeof card.description === 'string'
              ? { description: cleanSts2CardDescription(card.description) }
              : {}),
            ...(ownedInDeck > 0 ? { owned_in_deck: ownedInDeck } : {}),
            ...(sameUpgraded > 0 ? { same_upgraded: sameUpgraded } : {}),
            ...(community ? { community: community as unknown as Record<string, unknown> } : {}),
            ...(upgradeDiff ? { upgrade_diff: upgradeDiff } : {}),
            ...(buildSynergy?.length ? { build_synergy: buildSynergy } : {}),
          };
        }),
      }
    : null;
  const payloadState = crystalComparison && compactState.crystal_sphere?.sequence_prediction
    ? {
        ...compactState,
        crystal_sphere: (() => {
          const { sequence_prediction: _omitted, ...restSphere } = compactState.crystal_sphere!;
          return restSphere;
        })(),
      }
    : compactState;
  attachCardRefsToCandidateDtos(cardDictionary, payloadState, candidateDtos, input.decision);
  const refComparison = enrichedCrystalComparison
    ? {
        ...enrichedCrystalComparison,
        cards: enrichedCrystalComparison.cards.map(card =>
          applySts2CardDictionary(cardDictionary, card as unknown as Record<string, unknown>) as unknown as typeof card),
      }
    : null;
  const enrichedTransformComparison = enrichTransformComparisonCommunity(transformComparison, {
    knowledge: deps.knowledge,
    character: currentCharacter ?? '',
    act: currentActForCrystal,
    floor: currentFloorForCrystal,
    deckIdCounts,
    deckNameCounts,
  });
  const refTransformComparison = applyCardDictionaryToTransformComparison(cardDictionary, enrichedTransformComparison);
  const orderedState = orderSts2PromptStateForPrefix(payloadState);
  const pendingPotions = (input.pendingPotions ?? []).map(potion => ({
    index: potion.index,
    ...(potion.potion_id ? { potion_id: potion.potion_id } : {}),
    name: potion.name,
    ...(potion.description ? { description: cleanSts2CardDescription(potion.description) } : {}),
  }));
  const potionDecisionRule = input.decision === 'card_reward' && pendingPotions.length > 0
    ? '本次奖励页药水栏已满且同时有卡牌奖励：选牌时必须一并决定待决药水（pending_potions 的 index 即 potion_index；现有药水槽位见 state.player.potions[].slot，仅 can_discard!=false 可被替换）。全部放弃填 "keep_potions": true；要替换则填 "potion_replacements":[{"potion_index":0,"discard_slot":1}]（每个待决药水至多一项、槽位不可重复，未列出的待决药水视为放弃）。'
    : undefined;
  return {
    decision: input.decision,
    ...(sceneRule ? { scene_rule: sceneRule } : {}),
    ...(fakeMerchantRule ? { special_rule: fakeMerchantRule } : {}),
    ...(conciseOutput ? { concise_output: true } : {}),
    ...(multiSelectRule ? { multi_select_rule: multiSelectRule } : {}),
    ...(Object.keys(cardDictionary).length ? { card_dictionary: cardDictionary } : {}),
    state: orderedState,
    ...(characterPlaystyle ? { character_playstyle: characterPlaystyle } : {}),
    ...(!disableBuildInjection && buildMatcher?.activeBuilds.length ? { active_builds: buildMatcher.activeBuilds } : {}),
    ...(input.routeContext ? { route_context: input.routeContext } : {}),
    ...(runRequest ? { run_request: runRequest } : {}),
    ...(seedHistory.length ? { same_seed_history: seedHistory } : {}),
    ...(practicePlans.length ? {
      practice_plans: practicePlans.map(p => ({
        card: p.card_name, goal: p.goal, applicability: p.applicability, speaker: p.speaker,
      })),
    } : {}),
    ...(formattedPlaybookRules.length ? { playbook_rules: formattedPlaybookRules } : {}),
    ...(formattedEntityNotes.length ? { entity_notes: formattedEntityNotes } : {}),
    ...(relevantExp.length ? { reference_experiences: relevantExp } : {}),
    ...(hasTrialExperience ? {
      trial_experience_rule: '标有 trial: true 的 reference_experiences 为待验证单局假设，须结合当前局势审慎检验，不可盲从。',
    } : {}),
    ...(mechanicNotes.length ? { mechanic_notes: mechanicNotes } : {}),
    ...(enchantSemantics.length ? { enchant_semantics: enchantSemantics } : {}),
    ...(eventSource ? { event_source: eventSource } : {}),
    ...(bossBriefs ? { boss_briefs: bossBriefs } : {}),
    ...(actBossSummary ? { act_boss: actBossSummary } : {}),
    ...(bossSource ? { boss_source: bossSource } : {}),
    ...(tacticalSkills.length ? { tactical_skills: tacticalSkills } : {}),
    ...(continuity ? { continuity } : {}),
    ...(deckCombatHealth ? { deck_combat_health: deckCombatHealth } : {}),
    ...(deckCapabilities ? { deck_capabilities: deckCapabilities } : {}),
    ...(input.combatSummary ? { last_combat: input.combatSummary } : {}),
    ...(recentCombatPerf ? { recent_combat_performance: recentCombatPerf } : {}),
    ...(campfireSmithContext ? { campfire_smith_context: campfireSmithContext } : {}),
    ...(input.advisor ? { advisor_notes: input.advisor } : {}),
    ...(shopBudget ? { shop_budget: shopBudget } : {}),
    ...(shopOutlook ? { shop_outlook: shopOutlook } : {}),
    ...(restValues ? { rest_values: restValues } : {}),
    ...(input.decision === 'rest_site' && hasSts2MiniatureTent(input.state.player?.relics) ? { has_miniature_tent: true } : {}),
    ...(refComparison ? { crystal_sphere_comparison: refComparison } : {}),
    ...(refTransformComparison ? { transform_comparison: refTransformComparison } : {}),
    ...(candidateMechanics ? { candidate_mechanics: candidateMechanics } : {}),
    ...(eventPlanNotice ? {
      event_plan: {
        status: '当前这一步与事件原计划不匹配，已交回你判断',
        planned_group: eventPlanNotice.plannedGroup,
        ...(eventPlanNotice.plannedStepKind
          ? { planned_step: describeEventPlanStepKind(eventPlanNotice.plannedStepKind) }
          : {}),
        remaining_groups: eventPlanNotice.remainingGroups,
        ...(eventPlanNotice.remainingStepKinds?.length
          ? { remaining_steps: eventPlanNotice.remainingStepKinds.map(describeEventPlanStepKind) }
          : {}),
        progress: `${eventPlanNotice.decidedGroups}/${eventPlanNotice.totalGroups}`,
        plan_reason: eventPlanNotice.reason,
        note: 'planned_group 为空表示原计划这一步跳过；remaining_steps 是后续仍会按队列处理的页。本次选择请尽量与事件原计划同轴，不要因为这一步失配就另起一条新轴。',
      },
    } : eventPlanProgress && eventPlanProgress.remainingStepKinds.length > 1 ? {
      // 事件还有后续页但当前步没有具体目标：只提示还剩什么，不替模型做选择。
      event_plan: {
        status: '本事件后续还有几步待处理',
        remaining_steps: eventPlanProgress.remainingStepKinds.map(describeEventPlanStepKind),
        progress: `${eventPlanProgress.decidedSteps}/${eventPlanProgress.totalSteps}`,
        note: '这些页是同一个事件按顺序给出的，本次选择请与事件原计划保持同一条轴，不要中途改线；具体拿什么仍由你判断。',
      },
    } : {}),
    ...(eventMultiBranchHint ? { follow_up_hint: eventMultiBranchHint } : {}),
    ...(teachingChecks.length ? { teaching_checks: teachingChecks } : {}),
    ...(input.simulation?.status === 'ok' ? { simulation: input.simulation } : {}),
    ...(pendingPotions.length ? { pending_potions: pendingPotions } : {}),
    ...(potionDecisionRule ? { potion_decision_rule: potionDecisionRule } : {}),
    candidates: candidateDtos,
    ...(input.decision === 'card_reward' && deckSize > 0 ? { deck_size_after: deckSize + 1 } : {}),
  };
}

const MAX_RUN_QUERY_CACHE_ENTRIES = 128;
let cachedQueryRunId: number | undefined;
const runQueryCache = new Map<string, { source: string; data: unknown }>();

/** 判断查证结果是否为有效可复用证据（不缓存缺失/超时等瞬时失败结果）。 */
function isCacheableQueryResult(item: { source: string; data: unknown }): boolean {
  if (!item.data || typeof item.data !== 'object') return true;
  const record = item.data as Record<string, unknown>;
  return record.available !== false && record.error === undefined && record.httpStatus === undefined;
}

async function runOnDemandQueries(
  queries: string[],
  input: LocalSts2DecisionInput,
  deps: LocalSts2DecisionDeps,
): Promise<Array<{ query: string; source: string; data: unknown }>> {
  const results: Array<{ query: string; source: string; data: unknown }> = [];
  const runId = typeof input.runId === 'number' && Number.isFinite(input.runId) && input.runId > 0
    ? input.runId
    : undefined;
  if (runId !== undefined && runId !== cachedQueryRunId) {
    runQueryCache.clear();
    cachedQueryRunId = runId;
  }
  const cacheEnabled = runId !== undefined;
  const setCache = (key: string, entry: { source: string; data: unknown }) => {
    if (!cacheEnabled || !isCacheableQueryResult(entry)) return;
    if (runQueryCache.size >= MAX_RUN_QUERY_CACHE_ENTRIES) {
      const oldestKey = runQueryCache.keys().next().value;
      if (oldestKey !== undefined) runQueryCache.delete(oldestKey);
    }
    runQueryCache.set(key, entry);
  };

  const executeSingleQuery = async (rawQ: string): Promise<{ query: string; source: string; data: unknown } | null> => {
    const q = String(rawQ || '').trim();
    if (!q) return null;
    if (q.startsWith('combat:')) {
      const cardId = q.slice('combat:'.length).trim() || undefined;
      if (!deps.store || !input.runId) {
        return { query: q, source: 'combat_evidence', data: { available: false, reason: 'no_local_run_usage' } };
      }
      const evidence = deps.store.queryCombatEvidence(input.runId, { card_id: cardId, limit: 8 });
      return {
        query: q,
        source: 'combat_evidence',
        data: {
          battles: evidence.battles,
          cards: evidence.cards.map(compactSts2CombatCard),
          ...(evidence.dead_draw_cards?.length
            ? { dead_draw_cards: evidence.dead_draw_cards.map(compactSts2CombatCard) }
            : {}),
        },
      };
    }

    const cacheKey = q.startsWith('seed:')
      ? `${input.requestedSeed || input.state.run?.seed || ''}::${q}`
      : q;
    if (cacheEnabled) {
      const hit = runQueryCache.get(cacheKey);
      if (hit) {
        return { query: q, source: hit.source, data: hit.data };
      }
    }

    if (q.startsWith('source:')) {
      const term = q.slice('source:'.length).trim();
      if (!deps.knowledge || !term) {
        return { query: q, source: 'source_code', data: { available: false } };
      }
      // 传入决策级会话 ID，使局内读取到的源码证据可进入 Sts2FindingSedimenter 带版本沉淀。
      const sourceCtx = input.decisionId
        ? { conversationId: `sts2_decision:${input.decisionId}` }
        : (runId !== undefined ? { conversationId: `sts2_run:${runId}` } : undefined);
      try {
        if (/\.cs$/iu.test(term)) {
          const readRes = await deps.knowledge.querySourceCode({ action: 'read', path: term, start_line: 1, end_line: 450 }, sourceCtx);
          const compacted = compactSts2CSharpSource(readRes.text);
          const entry = { source: 'source_code', data: compacted.slice(0, 4500) };
          setCache(cacheKey, entry);
          return { query: q, ...entry };
        }
        const methodMatch = term.match(/^([A-Za-z_]\w*)\.([A-Za-z_]\w*)$/u);
        const locateQuery = methodMatch ? methodMatch[1] : term;
        const locRes = await deps.knowledge.querySourceCode({ action: 'locate', query: locateQuery }, sourceCtx);
        const files = Array.isArray((locRes.data as { files?: unknown }).files)
          ? ((locRes.data as { files: unknown[] }).files.filter((f): f is string => typeof f === 'string'))
          : [];
        if (files.length > 0) {
          if (methodMatch) {
            try {
              const methodRes = await deps.knowledge.querySourceCode({
                action: 'read_method',
                path: files[0],
                method_name: methodMatch[2],
              }, sourceCtx);
              if (methodRes.data.found !== false) {
                const entry = { source: 'source_code', data: methodRes.text.slice(0, 4500) };
                setCache(cacheKey, entry);
                return { query: q, ...entry };
              }
            } catch {
              // 方法名未命中时回退读取首个匹配文件
            }
          }
          const readRes = await deps.knowledge.querySourceCode({
            action: 'read',
            path: files[0],
            start_line: 1,
            end_line: 450,
          }, sourceCtx);
          const merged = `${locRes.text.slice(0, 500)}\n\n${compactSts2CSharpSource(readRes.text)}`;
          const entry = { source: 'source_code', data: merged.slice(0, 4500) };
          setCache(cacheKey, entry);
          return { query: q, ...entry };
        }
        const entry = { source: 'source_code', data: locRes.text.slice(0, 1600) };
        setCache(cacheKey, entry);
        return { query: q, ...entry };
      } catch (err) {
        return { query: q, source: 'source_code', data: { error: err instanceof Error ? err.message : String(err) } };
      }
    }
    if (q.startsWith('seed:')) {
      if (!input.seedAssistance?.enabled || !input.seedAssistance.apiBase) {
        return { query: q, source: 'seed_assistance', data: { available: false, reason: 'seed_assistance_disabled' } };
      }
      const requestedSeed = typeof input.requestedSeed === 'string' ? input.requestedSeed.trim() : '';
      const currentSeed = typeof input.state.run?.seed === 'string' ? input.state.run.seed.trim() : '';
      // 仅允许已授权的指定种子对局查询种子预测，避免普通局越权获取未来信息。
      if (!requestedSeed || (currentSeed && requestedSeed !== currentSeed)) {
        return { query: q, source: 'seed_assistance', data: { available: false, reason: 'not_specified_seed_run' } };
      }
      const term = q.slice('seed:'.length).trim();
      try {
        const endpoint = new URL('/api/v1/seed-query', input.seedAssistance.apiBase);
        const fetchFn = deps.fetchImpl ?? globalThis.fetch;
        const resp = await fetchFn(endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ seed: requestedSeed, query: term }),
          signal: input.signal ? AbortSignal.any([input.signal, AbortSignal.timeout(input.seedAssistance.timeoutMs)]) : AbortSignal.timeout(input.seedAssistance.timeoutMs),
        });
        const entry = { source: 'seed_assistance', data: resp.ok ? await resp.json() : { httpStatus: resp.status } };
        setCache(cacheKey, entry);
        return { query: q, ...entry };
      } catch (err) {
        return { query: q, source: 'seed_assistance', data: { error: err instanceof Error ? err.message : String(err) } };
      }
    }

    const term = q.startsWith('knowledge:') ? q.slice('knowledge:'.length).trim() : q;
    if (!deps.knowledge || !term) {
      return { query: q, source: 'knowledge', data: { available: false } };
    }
    try {
      const hit = deps.knowledge.queryKnowledge({ query: term, depth: 'implementation', limit: 2 });
      const entry = { source: 'knowledge', data: hit.text.slice(0, 5000) };
      setCache(cacheKey, entry);
      return { query: q, ...entry };
    } catch (err) {
      return { query: q, source: 'knowledge', data: { error: err instanceof Error ? err.message : String(err) } };
    }
  };

  const settled = await Promise.all(queries.slice(0, 4).map(executeSingleQuery));
  for (const item of settled) {
    if (item) results.push(item);
  }
  return results;
}

function resolveEventFollowUp(raw: unknown, state: Sts2GameState): Sts2EventFollowUp | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const f = raw as Record<string, unknown>;
  if (typeof f.kind !== 'string' || !VALID_FOLLOW_UP_KINDS.has(f.kind as Sts2EventFollowUpKind)) return undefined;
  const targetRaw = typeof f.target_card_instance_id === 'string' ? f.target_card_instance_id.trim() : '';
  const reason = typeof f.reason === 'string' ? clampWireReason(f.reason) : '';
  if (!targetRaw || !reason || !state.player?.deck?.length) return undefined;

  // 允许直接匹配 card_instance_id，或按卡名 / 卡牌 ID 回填对应实例 ID
  const exactId = state.player.deck.find(c => c.card_instance_id === targetRaw);
  const targetNorm = normalizeSts2CardId(targetRaw);
  const rawMatches = !exactId
    ? state.player.deck.filter(c =>
      typeof c.card_instance_id === 'string'
      && (c.name === targetRaw || (targetNorm.length > 0 && normalizeSts2CardId(c.id) === targetNorm)),
    )
    : [];
  const candidates = f.kind === 'card_upgrade'
    ? rawMatches.filter(c => isSts2CardUpgradable(c))
    : f.kind === 'card_removal'
      ? rawMatches.filter(c => c.is_removable !== false && !isSts2EternalCard(c))
      : f.kind === 'card_transform'
        ? rawMatches.filter(c => c.is_transformable !== false && !isSts2EternalCard(c))
        : f.kind === 'card_enchant'
          ? rawMatches.filter(c => !(c.enchantments?.length))
          : rawMatches;
  const enchantmentSignature = (card: typeof candidates[number]): string =>
    Array.isArray(card.enchantments) ? card.enchantments.map(e => String(e?.localized_name ?? e?.id ?? e ?? '')).sort().join('|') : '';
  const upgradeSignature = (card: typeof candidates[number]): string =>
    `${card.is_upgraded === true ? 1 : 0}:${card.upgrades ?? 0}`;
  const allEquivalent = candidates.length > 1
    && candidates.every(c =>
      enchantmentSignature(c) === enchantmentSignature(candidates[0])
      && upgradeSignature(c) === upgradeSignature(candidates[0]));
  const matched = exactId ?? (candidates.length === 1 || allEquivalent ? candidates[0] : undefined);
  if (!matched?.card_instance_id) return undefined;
  return {
    kind: f.kind as Sts2EventFollowUpKind,
    target_card_instance_id: matched.card_instance_id,
    reason,
  };
}

function validateAndBuildChoice(
  parsed: Record<string, unknown>,
  input: LocalSts2DecisionInput,
  injectedLearnings?: ReadonlyMap<string, { id: string; source: 'audience' | 'self' | 'teaching_check'; summary: string; alreadyAnnounced: boolean; speaker?: string }>,
): { ok: true; outcome: LocalSts2DecisionOutcome } | { ok: false; code: 'invalid_choice' | 'invalid_selection'; error: string } {
  const index = parsed.index;
  if (!Number.isSafeInteger(index) || !input.candidates.some(c => c.index === index)) {
    return { ok: false, code: 'invalid_choice', error: `候选序号 index=${String(index)} 不在合法候选中` };
  }
  const rawReason = typeof parsed.reason === 'string' ? parsed.reason.trim() : '';
  if (!rawReason) {
    return { ok: false, code: 'invalid_choice', error: '缺少非空的中文理由 reason' };
  }
  const reason = composeReason(rawReason, normalizeSts2Comparisons(parsed.comparisons));

  const rawDeckFollowUp = (input.decision === 'event' || input.decision === 'rest_site' || input.decision === 'shop')
    ? resolveEventFollowUp(parsed.follow_up, input.state)
    : undefined;
  const followUp = input.decision === 'shop' && rawDeckFollowUp?.kind !== 'card_removal'
    ? undefined
    : rawDeckFollowUp;
  const isRestTentPlan = input.decision === 'rest_site' && hasSts2MiniatureTent(input.state.player?.relics);
  const deckCards = Array.isArray(input.state.player?.deck) ? input.state.player!.deck! : [];

  if (input.decision === 'rest_site') {
    const restIndices = Array.isArray(parsed.indices) && parsed.indices.length > 0 ? parsed.indices : [index as number];
    const restOpts = Array.isArray(input.state.rest_site?.options) ? input.state.rest_site!.options! : [];
    const includesSmith = restIndices.some(idx => {
      if (!Number.isSafeInteger(idx) || (idx as number) < 0) return false;
      const cand = input.candidates.find(c => c.index === idx);
      const opt = restOpts[idx as number] ?? restOpts.find((o, pos) => (o.index ?? pos) === idx);
      return isSts2RestSmithOption(opt, cand?.label);
    });
    const hasUpgradableDeckCard = deckCards.some(
      c => isSts2CardUpgradable(c) && typeof c.card_instance_id === 'string' && c.card_instance_id.trim().length > 0,
    );
    if (includesSmith && hasUpgradableDeckCard && followUp?.kind !== 'card_upgrade') {
      return {
        ok: false,
        code: 'invalid_choice',
        error: '选择营地锻造时，必须在 follow_up 中一并指定要升级的卡牌（{"kind":"card_upgrade","target_card_instance_id":"卡牌ID或卡名","reason":"简短理由"}）',
      };
    }
  }

  if (input.decision === 'shop') {
    const shopIndices = Array.isArray(parsed.indices) && parsed.indices.length > 0 ? parsed.indices : [index as number];
    const shop = input.state.state_type === 'fake_merchant' ? input.state.fake_merchant?.shop : input.state.shop;
    const includesRemoval = shopIndices.some(idx => {
      if (!Number.isSafeInteger(idx) || (idx as number) < 0) return false;
      const cand = input.candidates.find(c => c.index === idx);
      const act = cand?.actions?.[0];
      const item = act?.action === 'shop_purchase'
        ? (shop?.items ?? []).find(it => it.index === act.index)
        : undefined;
      return isSts2ShopRemovalCategory(item?.category)
        || act?.item_type === 'card_removal'
        || /移除一张卡牌/u.test(cand?.label ?? '');
    });
    const removableDeckCards = deckCards.filter(
      c => c.is_removable !== false && !isSts2EternalCard(c) && typeof c.card_instance_id === 'string' && c.card_instance_id.trim().length > 0,
    );
    if (includesRemoval && removableDeckCards.length > 0 && followUp?.kind !== 'card_removal') {
      const sampleNames = [...new Set(removableDeckCards.map(c => c.name || c.card_instance_id!).filter(Boolean))].slice(0, 6);
      const sampleHint = sampleNames.length > 0 ? `；当前可删牌例如：${sampleNames.join('、')}` : '';
      return {
        ok: false,
        code: 'invalid_choice',
        error: `商店规划包含移除卡牌服务时，必须保留本次 index/indices/reason 并在 follow_up 中一并指定要移除的卡牌（{"kind":"card_removal","target_card_instance_id":"卡牌ID或卡名","reason":"简短理由"}）${sampleHint}`,
      };
    }
  }

  let indices: number[] | undefined;
  if (parsed.indices !== undefined && parsed.indices !== null) {
    const isMultiCard = MULTI_SELECT_DECISIONS.has(input.decision) && Boolean(input.state.card_select);
    const isShopPlan = input.decision === 'shop';
    const isRelicOrderPlan = input.decision === 'treasure_relic' && input.candidates.length > 1;
    if (!isMultiCard && !isShopPlan && !isRelicOrderPlan && !isRestTentPlan) {
      return { ok: false, code: 'invalid_selection', error: '当前页面不是卡牌多选、商店规划、多遗物拾取或微型帐篷营地页面，不应提供 indices' };
    }
    if (!Array.isArray(parsed.indices) || !parsed.indices.length || parsed.indices[0] !== index
      || new Set(parsed.indices).size !== parsed.indices.length
      || parsed.indices.some((v, pos, arr) => {
        if (!Number.isSafeInteger(v)) return true;
        if (isRestTentPlan && v === -1 && arr.length > 1 && pos === arr.length - 1) return false;
        return !input.candidates.some(c => c.index === v);
      })) {
      return { ok: false, code: 'invalid_selection', error: 'indices 包含无效或重复序号，或首项不等于 index' };
    }
    if (isMultiCard) {
      const selection = input.state.card_select!;
      const selected = getSts2SelectedCardIndexes(selection);
      const min = selection.enchant_selection?.MinSelect ?? selection.min_cards ?? selection.transform_selection?.RequiredCount;
      const max = selection.enchant_selection?.MaxSelect ?? selection.max_cards ?? selection.transform_selection?.RequiredCount;
      const finish = parsed.indices.length === 1 && parsed.indices[0] === -1 && selection.can_confirm === true;
      if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || max! <= 1
        || (!finish && (parsed.indices.some(idx => idx < 0 || !selection.cards?.[idx] || selected.includes(idx))
          || selected.length + parsed.indices.length < min! || selected.length + parsed.indices.length > max!))) {
        return { ok: false, code: 'invalid_selection', error: `indices 数量不满足多选范围 (${min}-${max})` };
      }
      indices = parsed.indices as number[];
    } else if (isRelicOrderPlan) {
      const relicCheck = validateAndStoreLocalRelicOrderPlan({
        decision: input.decision,
        runId: input.runId,
        state: input.state,
        candidates: input.candidates,
        indices: parsed.indices as number[],
        reason,
      });
      if (!relicCheck.ok) {
        return { ok: false, code: 'invalid_selection', error: relicCheck.error };
      }
      indices = parsed.indices as number[];
    } else if (isRestTentPlan) {
      const restCheck = validateAndStoreLocalRestSitePlan({
        decision: input.decision,
        runId: input.runId,
        state: input.state,
        candidates: input.candidates,
        indices: parsed.indices as number[],
        reason,
        followUp,
      });
      if (!restCheck.ok) {
        return { ok: false, code: 'invalid_selection', error: restCheck.error };
      }
      indices = parsed.indices as number[];
    } else {
      const shopCheck = validateAndStoreLocalShopPlan({
        decision: input.decision,
        runId: input.runId,
        state: input.state,
        candidates: input.candidates,
        indices: parsed.indices as number[],
        reason,
        followUp,
      });
      if (!shopCheck.ok) {
        return { ok: false, code: 'invalid_selection', error: shopCheck.error };
      }
      indices = parsed.indices as number[];
    }
  }

  let effectiveFollowUp = followUp;
  if (isRestTentPlan && indices && indices.length > 1 && followUp) {
    const step0Cand = input.candidates.find(c => c.index === indices![0]);
    const restOpts = Array.isArray(input.state.rest_site?.options) ? input.state.rest_site!.options! : [];
    const step0Opt = restOpts[indices[0]] ?? restOpts.find((o, pos) => (o.index ?? pos) === indices![0]);
    if (!isSts2RestSmithOption(step0Opt, step0Cand?.label)) {
      effectiveFollowUp = undefined;
    }
  }
  if (input.decision === 'shop' && indices && indices.length > 1 && followUp) {
    const step0Cand = input.candidates.find(c => c.index === indices![0]);
    const shop = input.state.state_type === 'fake_merchant' ? input.state.fake_merchant?.shop : input.state.shop;
    const step0Action = step0Cand?.actions?.[0];
    const step0Item = step0Action?.action === 'shop_purchase'
      ? (shop?.items ?? []).find(item => item.index === step0Action.index)
      : undefined;
    const isStep0Removal = isSts2ShopRemovalCategory(step0Item?.category)
      || step0Action?.item_type === 'card_removal'
      || /移除一张卡牌/u.test(step0Cand?.label ?? '');
    if (!isStep0Removal) {
      effectiveFollowUp = undefined;
    }
  }
  if (input.decision === 'event') {
    const chosenCand = input.candidates.find(c => c.index === index)!;
    const eventOpts = input.state.event?.options ?? [];
    const selectedEventOpt = eventOpts.find((opt, pos) => (opt.index ?? pos) === index);
    const hasOptionPrediction = hasCandidateRewardPrediction('event', input.state, chosenCand, selectedEventOpt);
    if (parsed.follow_up === undefined && selectedEventOpt && hasOptionPrediction) {
      const optText = `${selectedEventOpt.title ?? ''} ${selectedEventOpt.description ?? ''} ${selectedEventOpt.text ?? ''} ${chosenCand?.label ?? ''}`;
      const predRelicCount = collectStructuredPredictedRelics(selectedEventOpt).length;
      const selectedPreds = collectStructuredPredictions(selectedEventOpt);
      const predCardCount = selectedPreds.cards.length
        + selectedPreds.bundles.reduce((n, b) => n + b.cards.length, 0);
      const predBundles = Array.isArray(selectedEventOpt.predicted_structured)
        ? selectedEventOpt.predicted_structured.filter(item =>
            item && typeof item === 'object' && String((item as Record<string, unknown>).PredictionType ?? '') === 'CardBundle')
        : [];
      const requiresBundlePick = predBundles.length > 1
        || (/卡牌包|卡包|牌包/u.test(optText) && Array.isArray(selectedEventOpt.predicted) && selectedEventOpt.predicted.length > 1);
      if (requiresBundlePick) {
        return {
          ok: false,
          code: 'invalid_choice',
          error: '所选事件选项已展开多包卡牌包预测，必须在 follow_up 中一并指定目标卡包（如 {"kind":"bundle_select","target_bundle":"第1包或包内特征卡名","reason":"简短理由"}）',
        };
      }
      const requiresCardPick = predCardCount > 1 && (
        /选择\s*(?:\d+|[一二两三四五六])\s*张|几选一|二选一|三选一|五选一|从.*中选择/u.test(optText)
        || /(?:\d+|[一二两三四五六])?\s*[组次]?(?:普通|罕见|稀有|无色)?\s*(?:卡牌奖励|选牌奖励)/u.test(optText)
        || /制作\s*(?:\d+|[一二两三四五六])?\s*张/u.test(optText)
        || /变化(?:你牌组中的)?\s*(?:\d+|[一二两三四五六])\s*张牌/u.test(optText)
      );
      const requiresRelicPick = predRelicCount > 1;
      if (requiresCardPick || requiresRelicPick) {
        const inferredRewardCount = inferEventPlanStepKinds(selectedEventOpt).filter(k => k === 'card_reward').length;
        const exampleHint = inferredRewardCount > 1
          ? `多组奖励请用 {"kind":"card_reward","target_card_groups":[["卡名"],[]],"reason":"简短理由"} 按顺序填齐全部 ${inferredRewardCount} 组（跳过传 []）`
          : '如 {"kind":"card_reward","target_cards":["卡名"]}、全部跳过传 []，或 {"kind":"treasure_relic","target_relics":["遗物名"]}';
        return {
          ok: false,
          code: 'invalid_choice',
          error: `所选事件选项已展开后续选牌/多选遗物预测，必须在 follow_up 中一并指定目标（${exampleHint}）`,
        };
      }
    }
    const storedEventNext = tryStoreLocalEventNextPlan({
      decision: input.decision,
      runId: input.runId,
      state: input.state,
      rawFollowUp: parsed.follow_up,
      selectedOptionIndex: index as number,
      hasOptionPrediction,
    });
    if (!storedEventNext) {
      // 多页事件里中间页往往不带新计划，此时要保留同一事件的剩余队列；
      // 只有换了事件、或这一步明确是「离开/继续」才作废。
      if (selectedEventOpt?.is_proceed === true) clearLocalEventNextPlan(input.runId, input.state);
      else retainLocalEventPlanForEvent(input.runId, input.state);
    }
    if (parsed.reward_follow_up !== undefined) {
      tryStoreLocalPotionFollowUp({
        decision: input.decision,
        runId: input.runId,
        state: input.state,
        rawFollowUp: parsed.reward_follow_up,
        selectedOptionIndex: index as number,
      });
    } else {
      clearLocalPotionFollowUp(input.runId, input.state);
    }
  } else if (input.decision === 'crystal_sphere' && parsed.follow_up !== undefined) {
    // 水晶球占卜方案附带 follow_up 时，允许一并预存后续 card_reward / treasure_relic 目标以直通结算。
    tryStoreLocalEventNextPlan({
      decision: input.decision,
      runId: input.runId,
      state: input.state,
      rawFollowUp: parsed.follow_up,
      selectedOptionIndex: index as number,
      hasOptionPrediction: true,
    });
  }
  let keepPotions: boolean | undefined;
  let potionReplacements: Array<{ potion_index: number; discard_slot: number }> | undefined;
  if (input.decision === 'card_reward' && (input.pendingPotions?.length ?? 0) > 0) {
    const pending = input.pendingPotions!;
    const currentPotions = Array.isArray(input.state.player?.potions) ? input.state.player!.potions! : [];
    const rawKeep = parsed.keep_potions;
    const rawReplacements = parsed.potion_replacements;
    if (rawKeep === true) {
      if (Array.isArray(rawReplacements) && rawReplacements.length > 0) {
        return { ok: false, code: 'invalid_choice', error: 'keep_potions=true 表示放弃全部待决药水，不能再同时给出 potion_replacements' };
      }
      keepPotions = true;
    } else if (rawReplacements !== undefined) {
      if (!Array.isArray(rawReplacements)) {
        return { ok: false, code: 'invalid_choice', error: 'potion_replacements 必须是数组：[{"potion_index":0,"discard_slot":1}]' };
      }
      const seenPotionIndexes = new Set<number>();
      const seenSlots = new Set<number>();
      const normalized: Array<{ potion_index: number; discard_slot: number }> = [];
      for (const item of rawReplacements) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          return { ok: false, code: 'invalid_choice', error: 'potion_replacements 的每一项必须是 {"potion_index":number,"discard_slot":number}' };
        }
        const rec = item as Record<string, unknown>;
        const potionIndex = Number(rec.potion_index);
        const discardSlot = Number(rec.discard_slot);
        if (!Number.isSafeInteger(potionIndex) || potionIndex < 0 || potionIndex >= pending.length) {
          return { ok: false, code: 'invalid_choice', error: `potion_replacements.potion_index=${String(rec.potion_index)} 不在待决药水范围内（0-${pending.length - 1}）` };
        }
        if (seenPotionIndexes.has(potionIndex)) {
          return { ok: false, code: 'invalid_choice', error: `potion_replacements 重复指定了 potion_index=${potionIndex}` };
        }
        if (!Number.isSafeInteger(discardSlot) || discardSlot < 0) {
          return { ok: false, code: 'invalid_choice', error: `potion_replacements.discard_slot=${String(rec.discard_slot)} 不是合法药水槽位` };
        }
        const slotPotion = currentPotions.find((potion, index) => (potion.slot ?? index) === discardSlot);
        if (!slotPotion || slotPotion.can_discard === false) {
          return { ok: false, code: 'invalid_choice', error: `potion_replacements.discard_slot=${discardSlot} 没有可丢弃的现有药水` };
        }
        if (seenSlots.has(discardSlot)) {
          return { ok: false, code: 'invalid_choice', error: `potion_replacements 重复使用了槽位 discard_slot=${discardSlot}` };
        }
        seenPotionIndexes.add(potionIndex);
        seenSlots.add(discardSlot);
        normalized.push({ potion_index: potionIndex, discard_slot: discardSlot });
      }
      keepPotions = false;
      potionReplacements = normalized;
    } else if (rawKeep === false) {
      return { ok: false, code: 'invalid_choice', error: 'keep_potions=false 时必须提供 potion_replacements 指定替换槽位' };
    } else {
      return {
        ok: false,
        code: 'invalid_choice',
        error: '本次奖励页有满槽待决药水，必须同时给出药水决定：全部放弃填 "keep_potions": true，或填 "potion_replacements":[{"potion_index":0,"discard_slot":1}]',
      };
    }
  }

  const rawPlaybook = typeof parsed.playbook === 'string' ? parsed.playbook.replace(/\s+/gu, ' ').trim() : '';
  const playbook = rawPlaybook ? clampText(rawPlaybook, 120) : undefined;
  const rawBroadcast = typeof parsed.broadcast === 'string' ? parsed.broadcast.trim() : '';
  const broadcast = rawBroadcast && rawBroadcast.length <= 400 ? rawBroadcast : undefined;
  const rawAppliedId = typeof parsed.applied_learning_id === 'string' ? parsed.applied_learning_id.trim() : '';
  const matchedLearning = rawAppliedId && injectedLearnings ? injectedLearnings.get(rawAppliedId) : undefined;
  const appliedLearning: Sts2AppliedLearning | undefined = matchedLearning
    ? {
        id: matchedLearning.id,
        source: matchedLearning.source,
        summary: matchedLearning.summary,
        isNewAnnouncement: !matchedLearning.alreadyAnnounced && !isShallowSts2Lesson(matchedLearning.summary),
        ...(matchedLearning.speaker ? { speaker: matchedLearning.speaker } : {}),
      }
    : undefined;

  return {
    ok: true,
    outcome: {
      status: 'ok',
      choice: {
        index: index as number,
        ...(indices ? { indices } : {}),
        reason,
        ...(input.decisionId ? { decision_id: input.decisionId } : {}),
        ...(effectiveFollowUp ? { follow_up: effectiveFollowUp } : {}),
        ...(keepPotions !== undefined ? { keep_potions: keepPotions } : {}),
        ...(potionReplacements ? { potion_replacements: potionReplacements } : {}),
        ...(playbook ? { playbook } : {}),
        ...(broadcast ? { broadcast } : {}),
      },
      ...(appliedLearning ? { appliedLearning } : {}),
    },
  };
}

/** 本地 Minimal Priors 决策执行器：最多 1 轮按需查证 + 1 轮格式自修。 */
export async function chooseSts2OptionLocally(
  input: LocalSts2DecisionInput,
  deps: LocalSts2DecisionDeps,
): Promise<LocalSts2DecisionOutcome> {
  const startedAt = Date.now();
  let promptChars = 0;
  let queryRounds = 0;
  const issuedQueries: string[] = [];
  const injectedPlaybookIds = new Set<string>();
  const finish = (outcome: LocalSts2DecisionOutcome): LocalSts2DecisionOutcome => {
    if (outcome.status === 'ok' && outcome.appliedLearning && injectedPlaybookIds.has(outcome.appliedLearning.id)) {
      const chosen = outcome.choice ? input.candidates.find(c => c.index === outcome.choice!.index) : undefined;
      const chosenLabel = String(chosen?.label ?? '').trim().slice(0, 120);
      deps.store?.recordPlaybookApplied?.(outcome.appliedLearning.id, {
        runId: input.runId,
        decisionId: input.decisionId,
        decisionType: input.decision,
        floor: getSts2Floor(input.state) ?? 0,
        chosenLabel,
      });
    }
    return {
      ...outcome,
      telemetry: {
        elapsed_ms: Date.now() - startedAt,
        prompt_chars: promptChars,
        query_rounds: queryRounds,
        ...(issuedQueries.length > 0 ? { queries: issuedQueries } : {}),
      },
    };
  };
  const plannedShopStep = resolvePendingLocalShopStep({
    decision: input.decision,
    runId: input.runId,
    state: input.state,
    candidates: input.candidates,
  });
  if (plannedShopStep) {
    return finish({
      status: 'ok',
      choice: {
        index: plannedShopStep.index,
        reason: clampWireReason(plannedShopStep.reason),
        ...(input.decisionId ? { decision_id: input.decisionId } : {}),
        ...(plannedShopStep.followUp ? { follow_up: plannedShopStep.followUp } : {}),
      },
    });
  }

  const plannedRelicStep = resolvePendingLocalRelicOrderStep({
    decision: input.decision,
    runId: input.runId,
    state: input.state,
    candidates: input.candidates,
  });
  if (plannedRelicStep) {
    return finish({
      status: 'ok',
      choice: {
        index: plannedRelicStep.index,
        reason: clampWireReason(plannedRelicStep.reason),
        ...(input.decisionId ? { decision_id: input.decisionId } : {}),
      },
    });
  }

  const plannedRestStep = resolvePendingLocalRestSiteStep({
    decision: input.decision,
    runId: input.runId,
    state: input.state,
    candidates: input.candidates,
  });
  if (plannedRestStep) {
    return finish({
      status: 'ok',
      choice: {
        index: plannedRestStep.index,
        reason: clampWireReason(plannedRestStep.reason),
        ...(input.decisionId ? { decision_id: input.decisionId } : {}),
        ...(plannedRestStep.followUp ? { follow_up: plannedRestStep.followUp } : {}),
      },
    });
  }

  const plannedPotionStep = consumeLocalPotionFollowUp({
    decision: input.decision,
    runId: input.runId,
    state: input.state,
    candidates: input.candidates,
  });
  if (plannedPotionStep) {
    return finish({
      status: 'ok',
      choice: {
        index: plannedPotionStep.index,
        reason: clampWireReason(plannedPotionStep.reason),
        ...(input.decisionId ? { decision_id: input.decisionId } : {}),
      },
    });
  }

  const plannedEventNext = consumeLocalEventNextPlan({
    decision: input.decision,
    runId: input.runId,
    state: input.state,
    candidates: input.candidates,
  });
  if (plannedEventNext) {
    return finish({
      status: 'ok',
      choice: {
        index: plannedEventNext.index,
        ...(plannedEventNext.indices ? { indices: plannedEventNext.indices } : {}),
        reason: clampWireReason(plannedEventNext.reason),
        ...(input.decisionId ? { decision_id: input.decisionId } : {}),
      },
    });
  }

  const ctx = buildCompactDecisionContext(input, deps);
  const injectedLearnings = new Map<string, { id: string; source: 'audience' | 'self' | 'teaching_check'; summary: string; alreadyAnnounced: boolean; speaker?: string }>();
  const pbRules = (ctx as { playbook_rules?: Array<{ id?: string; source?: string; rule?: string; already_announced?: boolean; speaker?: string }> }).playbook_rules;
  for (const r of pbRules ?? []) {
    if (r.id && r.rule) {
      injectedPlaybookIds.add(r.id);
      injectedLearnings.set(r.id, {
        id: r.id,
        source: r.source === 'audience' ? 'audience' : 'self',
        summary: r.rule,
        alreadyAnnounced: r.already_announced === true,
        ...(r.speaker ? { speaker: r.speaker } : {}),
      });
    }
  }
  const pbNotes = (ctx as { entity_notes?: Array<{ id?: string; source?: string; note?: string; already_announced?: boolean; speaker?: string }> }).entity_notes;
  for (const n of pbNotes ?? []) {
    if (n.id && n.note) {
      injectedPlaybookIds.add(n.id);
      injectedLearnings.set(n.id, {
        id: n.id,
        source: n.source === 'audience' ? 'audience' : 'self',
        summary: n.note,
        alreadyAnnounced: n.already_announced === true,
        ...(n.speaker ? { speaker: n.speaker } : {}),
      });
    }
  }
  const refExps = (ctx as { reference_experiences?: Array<{ id?: string; source?: string; lesson?: string; already_announced?: boolean; speaker?: string }> }).reference_experiences;
  for (const e of refExps ?? []) {
    if (e.id && e.lesson) {
      injectedLearnings.set(e.id, {
        id: e.id,
        source: e.source === 'audience' ? 'audience' : 'self',
        summary: e.lesson,
        alreadyAnnounced: e.already_announced === true,
        ...(e.speaker ? { speaker: e.speaker } : {}),
      });
    }
  }
  const tChecks = (ctx as { teaching_checks?: Array<{ id?: string; hypothesis?: string; question?: string; already_announced?: boolean; speaker?: string }> }).teaching_checks;
  for (const c of tChecks ?? []) {
    if (c.id) {
      injectedLearnings.set(c.id, {
        id: c.id,
        source: 'teaching_check',
        summary: String(c.hypothesis || c.question || '').slice(0, 120),
        alreadyAnnounced: c.already_announced === true,
        ...(c.speaker ? { speaker: c.speaker } : {}),
      });
    }
  }
  // 静态系统提示前缀保持跨决策一致，让上游 Prompt Cache 最大化命中；场景规则放在 user JSON 的 scene_rule 中。
  const systemInstructions = buildLocalDecisionInstructions({ ...input, omitDynamicRules: true });
  const userContent = JSON.stringify(ctx);
  const sessionCfg = resolveSts2SessionCacheConfig(deps.sessionCache);
  const sessionStore = deps.sessionCacheStore ?? defaultSts2SessionCache;
  const sessionKey = sessionCfg.enabled
    ? buildSts2SessionCacheKey({
      scope: deps.sessionScope,
      runSessionId: typeof input.state.run_session_id === 'string' ? input.state.run_session_id : undefined,
      runId: input.runId,
      act: getSts2Act(input.state),
      systemInstructions,
    })
    : null;
  const sessionPrepared = sessionKey
    ? sessionStore.prepare({
      key: sessionKey,
      systemInstructions,
      userContent,
      maxTurns: sessionCfg.maxTurns,
    })
    : null;
  const messages: Sts2PromptMessage[] = sessionPrepared
    ? [...sessionPrepared.messages]
    : [
      { role: 'system', content: systemInstructions },
      { role: 'user', content: userContent },
    ];
  // 遥测如实汇总发送给模型的全部消息字符数（含 sessionCache 历史轮次）。
  promptChars = messages.reduce((sum, msg) => sum + msg.content.length, 0);

  let repairRounds = 0;

  while (true) {
    input.signal?.throwIfAborted();
    const raw = await deps.completer({
      instructions: systemInstructions,
      input: '',
      messages,
      temperature: 0.2,
      maxTokens: decisionOutputBudget(input.defaultReasoningEffort, input.retryBudgetBoost),
      thinking: true,
      reasoningEffort: input.defaultReasoningEffort ?? buildSts2ChoiceReasoningEffort(input.decision, input.candidates.length, input.state),
      responseFormatJson: true,
      label: `STS2 local choose (${input.decision})`,
      signal: input.signal,
    });

    let parsed: Record<string, unknown>;
    try {
      parsed = parseJsonObject(raw);
    } catch (err) {
      if (repairRounds >= MAX_LOCAL_REPAIR_ROUNDS) {
        return finish({
          status: 'invalid_choice',
          choice: null,
          validation_error: err instanceof Error ? err.message : '决策返回非 JSON 格式',
        });
      }
      repairRounds += 1;
      messages.push(
        { role: 'assistant', content: raw },
        { role: 'user', content: '上一条回复不是合法 JSON。请严格输出单个完整 JSON 对象（action="choose" 或 "query"），不加 Markdown。' },
      );
      continue;
    }

    if (parsed.action === 'query' && queryRounds < MAX_LOCAL_QUERY_ROUNDS && Array.isArray(parsed.queries) && parsed.queries.length > 0) {
      queryRounds += 1;
      const batchQueries = parsed.queries.slice(0, 4).map(q => String(q || '').trim()).filter(Boolean);
      issuedQueries.push(...batchQueries);
      const evidence = await runOnDemandQueries(batchQueries, input, deps);
      const limitNote = queryRounds >= MAX_LOCAL_QUERY_ROUNDS
        ? `已达到 ${MAX_LOCAL_QUERY_ROUNDS} 轮查证上限，本轮禁止再输出 query，必须立即做出最终选择（action="choose"）。`
        : '请根据补充证据完成最终选择（action="choose"），若仍有关键机制空白可再查 1 轮。';
      messages.push(
        { role: 'assistant', content: raw },
        { role: 'user', content: `【查证结果】\n${JSON.stringify(evidence)}\n${limitNote}` },
      );
      continue;
    }

    if (parsed.action === 'query' && queryRounds >= MAX_LOCAL_QUERY_ROUNDS) {
      if (repairRounds >= MAX_LOCAL_REPAIR_ROUNDS) {
        return finish({ status: 'invalid_choice', choice: null, validation_error: '查证轮次超限且仍未做出选择' });
      }
      repairRounds += 1;
      messages.push(
        { role: 'assistant', content: raw },
        { role: 'user', content: `查证已达 ${MAX_LOCAL_QUERY_ROUNDS} 轮上限，禁止再查。请立即依据现有信息输出 {"action":"choose","index":<合法序号>,"reason":"..."}。` },
      );
      continue;
    }

    const validated = validateAndBuildChoice(parsed, input, injectedLearnings);
    if (validated.ok) {
      if (sessionPrepared) {
        sessionStore.commit(sessionPrepared.key, sessionPrepared.revision, userContent, raw);
      }
      return finish(validated.outcome);
    }

    if (repairRounds >= MAX_LOCAL_REPAIR_ROUNDS) {
      return finish({
        status: validated.code,
        choice: null,
        validation_error: validated.error,
      });
    }
    repairRounds += 1;
    messages.push(
      { role: 'assistant', content: raw },
      {
        role: 'user',
        content: `选择未通过校验：${validated.error}。请修正并直接输出合法 JSON（action="choose"）。`,
      },
    );
  }
}

export function buildSts2ChoiceReasoningEffort(
  decision: string,
  candidateCount: number,
  state?: Sts2GameState,
): 'low' | 'medium' | 'high' {
  return resolveSts2ChoiceReasoningEffort(decision, candidateCount, state);
}
