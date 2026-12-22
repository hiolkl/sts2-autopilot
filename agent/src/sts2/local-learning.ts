/**
 * STS2 本地战后自动复盘引擎：在 `dataBackend = 'local'` 下接管 `/sts2/run-report` 复盘阶段，
 * 提取本局实战观察经验、检验群友试行计划与开放学习问题并原子写入 `sts2.sqlite`。
 */
import type { Sts2LocalKnowledge } from './local-knowledge.ts';
import type { Sts2PromptCompleter } from './local-model.ts';
import { deriveSts2StrategyConditions } from './experience-match.ts';
import { selectAudienceCandidateDecisions } from './audience-correction.ts';
import { verifySts2ClaimAgainstSource } from './claim-verifier.ts';
import {
  isRunSnapshotSts2Rule,
  isShallowSts2Lesson,
  parsePlaybookOps,
  parsePlaybookVerdicts,
  type Sts2PlaybookRule,
} from './playbook.ts';
export { isRunSnapshotSts2Rule, isShallowSts2Lesson };
import { clipPlaystyleText, compactSts2CombatCard, isStarterOrJunkCardForPlaystyle, isSts2DeadDrawCard } from './local-store.ts';
import { summarizeSts2CombatEnergyHealth, summarizeSts2CombatHandHealth } from './combat-pattern-summary.ts';
import { isStaleStatCardFor } from './stale-stat-cards.ts';

import type {
  Sts2LocalStore,
  Sts2StoredDecisionRecord,
  Sts2StoredLearningIssue,
  Sts2StoredPracticePlan,
  Sts2WinningBuild,
} from './local-store.ts';
import type { Sts2RunReview } from './neighbor-report-bridge.ts';

export interface LocalRunReviewOptions {
  store: Sts2LocalStore;
  knowledge?: Sts2LocalKnowledge;
  completer?: Sts2PromptCompleter | null;
}

/** 增量补复盘的结果：回写问题状态，并把新判为 validated 的纠正晋升为策略经验。 */
export interface Sts2IssueReviewResult {
  reviewed: boolean;
  issueCount: number;
  closed: number;
  /** 本次新写入或合并进 `sts2_strategy_experiences` 的经验条数。 */
  promoted: number;
}

const REVIEW_SYSTEM_PROMPT = `你是《杀戮尖塔2》对局的理性赛后复盘器。
只依据提供的真实对局决策、卡牌出场统计与终局结果输出结构化 JSON，禁止编造未记录的对局数值、因果断言或未观测收益。

- 方案 A 边界（只学客观机制，不自动学主观策略）：
  - lessons 固定返回空数组 []，不再自动生成新的主观策略经验（避免单局特例或论点污染后续对局）。
  - 严禁把单卡强弱印象、构筑禁令或基础常识写入 lessons / playbook_ops。
- existing_experiences 是本局相关度最高的历史经验；recalled_experiences 是本局实际在局内决策召回过的经验。对它们的验证请统一写进 experience_checks（[{ "experienceId": "...", "stance": "support"|"challenge"|"neutral", "evidence": "..." }]）。
- decisionId 必须逐字使用决策列表里的 decision_id（若无对应决策留空字符串）。
- practice_reviews 对待检验的试行计划给出判定：status 仅 'adopted' | 'acquired' | 'reviewed' | 'rejected'。
- issue_reviews 对开放学习问题给出判定：status 仅 'open' | 'validated' | 'rejected' | 'inconclusive'；主观策略类讨论只收口问题状态，不再自动沉淀为永久策略经验；只有经核实成立的客观机制纠错（kind='mechanism'）才可沉淀。
- playbook_ops：结合 current_playbook（含 rule_id），可输出最多 3 条编辑指令（仅允许对既有规则 update/drop，或新增经官方源码可证的客观 entity 机制备忘；严禁新增主观 scene 策略守则与单局快照）。
- playbook_verdicts：若输入包含 applied_playbook_in_this_run（本局局内实际采纳过的活手册/实体备忘及其对应决策与战后卡牌硬证据），必须逐条对照实战结果与终局表现给出核验判定：
  - verdict 仅允许 'confirmed' | 'narrow' | 'overturn'；
  - ruleId 必须逐字取自 applied_playbook_in_this_run；
  - 若采纳后卡牌低出手/死抽、本局败北或路线/取舍明显造成后续掉血崩盘，必须优先做反事实审视，不得惯性全打 confirmed，应给 narrow（并填写收窄适用前提后的 updatedRuleText）或 overturn（明显事实/机制错误或被社区数据证伪可设 dropNow: true 立即停用，否则累计反驳达阈值自动熔断）。
- playstyle_update（分职业多维度个人牌风，渐进融合）：
  - 输入含 current_playstyle（当前职业已有的个人牌风，若为 null 表示尚未建立）。
  - 触发门槛：
    - 当 run.outcome === 'victory'（通关局）时，只要 current_playstyle.locked_by_operator 不为 true，默认必须设 should_update: true，把本局验证跑通的流派联动、抓牌厚度与路线风险特征增量融合进现有牌风，不得整局忽略；
    - 当 run.is_act3_boss_loss === true（死在第 3 幕最终 Boss）时，只要 current_playstyle.locked_by_operator 不为 true，默认也应设 should_update: true 以沉淀或累计 winning_build_loss（仅当终局牌库已成型；若未成型、纯偶发鬼抽或操作失误则 winning_build_loss 填 null），但严禁推翻已有通关画像；
    - 当 run.outcome === 'loss'（非第 3 幕 Boss 输局）时，仅在 current_playstyle 为 null（首次建档）、当前累计样本（win_runs + loss_runs）不足 3 局、推进到第 2 幕及以后暴露明确打法倾向/防线短板、或本局终局牌库已成型且输在 Boss（需累计 winning_build_loss）时设 should_update: true；第 1 幕早夭且已有通关样本或无明显新风格时设 should_update: false 并留空其余字段（若更新也仅轻度补充，严禁推翻已有通关画像）。
  - 命名与归并硬规（winning_build 与 winning_build_loss 共用）：
    - 先判断本局是否属于已有宏观流派（如叠毒、铸刃、充能、弃牌、消耗、旋律等）：属于就必须 action 填 "merge" 并原样复用现有条目的 name 作为 match_name，禁止因过渡牌不同、升级张数不同或本局牌数不同而另起细碎变体名；只有现有条目与本局明显不同轴（核心联动机制不同）时才允许 "add"。
    - 严禁新建带单局牌数（如「40牌」）、单件遗物名（如「金字塔」）、具体单卡串拼接、「混轴/杂牌」字样、或 `+` 升级符号（流派名与 engine 均不得带 `+` 号）的流派条目——同轴叠毒/小刀/三色等即使辅卡略有差异也必须 merge 到已有宏观流派名，禁止把牌风写成单局战报。
    - 本局靠特殊发牌或事件拼出的非典型局（核心组件缺项、靠一两张偶得牌硬凑、牌库厚薄与自身常态明显不符），winning_build 与 winning_build_loss 一律填 null 且不写入，宁可让这一局只更新 style_summary 的宏观倾向。
    - 单张即插即用的通用强牌（如先古牌等不依赖组合联动的牌）不单独构成流派条目；只有需要与其它牌联动才成立的组合才沉淀为条目。
    - 归因纪律：若 combat_pain_points.tough_battles 显示单场异常高 avg_end_energy 或 top_unused_cards（发牌极端卡手或战斗求解器操作波动），必须区分局外构筑短板与单场战斗波动，不得把单场鬼抽硬归因为局外选牌失误。
  - 字段要求（融合历史与本局，写成跨局可复用的打法画像；严禁出现「第N层」「本局」「剩余N血」「打了N次」等单局流水账、单卡硬禁令或客观机制条文）：
    - 输入 staple_cards 与 winning_deck_top_cards 是同模式近 40 局胜局的客观统计骨架：流派命名与 engine 须以该骨架与 current_playstyle 为主，不得把单局偶发牌或单局数值写进流派条目；
    - style_summary：不超过 150 字限字重写，只概括总体打法与节奏倾向，禁止不断追加或罗列超过 3 张具体卡名；
    - preferred_archetypes：最多 4 条偏好流派及核心联动（每条不超过 80 字，如「三旋律循环：靠哇/啾/叽联动配合神话形态与低费抽牌快速启动」）；
    - draft_style：不超过 150 字限字重写，只概括抓牌节奏、前期过渡与牌库厚薄倾向，禁止不断追加或罗列超过 3 张具体卡名；
    - route_risk_style：不超过 120 字，概括精英/火堆/商店/以血换收益的路线风险尺度；
    - favorites / aversions：各最多 6 个短词或短语（偏爱流派爽点与卡牌遗物组合 / 避坑雷点与吃瘪阴影；若输入含 solver_community_divergences，可参考其中实证黑马 dark_horses 与高抓低胜陷阱 traps 作为客观依据，但仍须结合整体牌风归纳，不强行硬塞单卡清单；严禁把「牌库臃肿 / 没删白板 / 残留基础打击防御」当成万能雷点写入 aversions）；
    - win_archetype：仅当 run.outcome === 'victory' 时填写不超过 50 字的本局通关流派标签（如「三旋律循环+神话形态+重复射击」），输局留空字符串；严禁附加「(29牌)」类单局牌数；
    - winning_build：仅当 run.outcome === 'victory' 时填写本局通关构筑图谱（输局填 null），用于沉淀拿手赢牌范式。winning_builds 是组合档案（每职业最多保留 10 条）：核心联动机制不同的独立流派各自成条，同轴变体必须 merge。先对照 current_playstyle.winning_builds，若本局核心体系归属已有某套，则 action 填 "merge" 并逐字填入原条目名作为 match_name；若属于新跑通的体系，则 action 填 "add"、match_name 填 null。字段：
      - name：<= 40 字的构筑流派名称；
      - glue_cards：0–3 张可选，衔接/润滑体系的辅助件，仅作展示参考、不触发唤醒；没有就填 []，禁止填纯过牌/白板润滑件或泛用白卡凑数；
      - core_cards：3–5 张撑起本套体系运转的关键卡名（只写卡名不带+号或说明，剔除基础打击/防御/诅咒；只写本局实际打出并扛活的牌，凑数卡会被系统按真实贡献度剔除）；
      - engine：<= 120 字写清这套组合的运作机制与联动方式——哪几张牌互相触发/放大、怎么打（启动与循环顺序、靠什么乘区/联动放大伤害或减费回能、防线怎么闭环）、以及怕什么短板（被什么局面克制、成型后最怕缺什么），而不是只罗列牌名；严禁写入「单卡累计1349伤」类单局伤害/出牌数字。
      （entry_signal 无需填写：系统会按 core_cards 自动生成，禁止自由编造。）
    - winning_build_loss：仅当 run.outcome === 'loss' 且本局终局牌库已成型（持有某套 winning_builds 条目至少 2 张不同 core_cards）却输在 Boss 时填写；未成型暴毙、非 Boss 输局一律填 null。先对照 current_playstyle.winning_builds，match_name 逐字填该条目名；字段：
      - match_name：逐字复制的已有流派条目名；
      - last_failure：<= 120 字事实型描述：这套已成型却输在 Boss 时缺的是哪块拼图（如缺增伤乘区、缺减费/能量、缺防线成长、缺高上限终结技）；禁止写指令式文案（如「优先抓X」「转向Y」）与「第N层」「本局」「剩余N血」等单局流水账。
严格输出合法 JSON 对象，不附带 Markdown 代码块：
{
  "lessons": [],
  "experience_checks": [
    { "experienceId": "...", "stance": "support", "evidence": "本局实际验证依据" }
  ],
  "practice_reviews": [
    { "id": "...", "status": "reviewed", "reason": "...", "acquiredDecisionId": "" }
  ],
  "issue_reviews": [
    { "issueId": "...", "status": "validated", "disposition": "resolved", "reason": "...", "hypothesis": "...", "nextCheck": "..." }
  ],
  "playbook_verdicts": [
    { "ruleId": "...", "verdict": "confirmed", "reason": "具体实战依据" }
  ],
  "playbook_ops": [],
  "playstyle_update": {
    "should_update": false,
    "style_summary": "",
    "preferred_archetypes": [],
    "draft_style": "",
    "route_risk_style": "",
    "favorites": [],
    "aversions": [],
    "win_archetype": "",
    "winning_build": null,
    "winning_build_loss": null,
    "reason": ""
  }
}`;

const ISSUE_REVIEW_SYSTEM_PROMPT = `你是《杀戮尖塔2》对局的问题复核器。
只依据这一局真实记录的决策、出牌统计与终局结果，逐条判断待复核问题有没有结论，禁止编造未记录的对局事实。

- issueId 必须逐字使用输入里的 issue_id。
- status 仅允许 'validated' | 'rejected' | 'inconclusive'：validated=这一局的证据支持群友的说法，或结合候选费用/机制可明确判定群友主张在策略上严格更优；rejected=证据明确反驳；inconclusive=这一局的证据确实不足以判定。
- 禁止结果偏误：不得仅因「本局赢了」或「胡到额外能量所以打出来了」就把明显的费用/机制次优选择判为 inconclusive。
- 不要输出 'open'。没有结论就是 inconclusive，留着 open 只会让这条永远悬着。
- disposition 用 supported / contradicted / no_evidence 之一。
- reason 不超过 200 字，只写这一局实际看到了什么（哪一步、什么数值），不写「需要更多对局验证」这类空话。
- hypothesis 仅在群友主张需要澄清时填写，否则留空字符串。
- nextCheck 仅在确实存在可核验的后续条件时填写，否则留空字符串。
- lesson 仅在 kind === 'mechanism' 且 status === 'validated'（经核实成立的客观机制纠错）时填写，不超过 120 字；主观策略类讨论只收口问题状态，lesson 与 applicability 一律留空字符串。
  禁止单局流水账：不要出现「本局」「第N层」「剩余N血」「打了N次」这类只属于这一局的经过与数字。
- applicability 配合 lesson 填写可判定前提（角色、恐惧模式/标准模式、第N幕及以后、残血等）；lesson 为空时留空字符串。
- rejected / inconclusive 的 lesson 与 applicability 一律留空字符串。
- playbook_ops：可选输出最多 3 条编辑指令，仅允许对 current_playbook 中既有规则输出 update/drop；严禁输出 add（新增规则须走源码核验直写或人工审核）。
严格输出合法 JSON 对象，不附带 Markdown 代码块：
{"reviews":[{"issueId":"","status":"inconclusive","disposition":"no_evidence","reason":"","hypothesis":"","nextCheck":"","lesson":"","applicability":""}],"playbook_ops":[]}`;

function clip(value: unknown, max: number): string {
  const s = typeof value === 'string' ? value.trim() : '';
  return Array.from(s).slice(0, max).join('');
}

/** 去掉单局牌数后缀，如「毒爆余像(26牌)」→「毒爆余像」。 */
function stripRunCardCountSuffix(value: string): string {
  return value
    .replace(/\s*[（(]\s*\d+\s*牌\s*[)）]\s*/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

/** 单局流水账/单局数值：除既有的第N层、本局、打了N次外，还拦截「单卡累计1349伤」类单局伤害数字。 */
const RUN_LEDGER_DAMAGE_RE = /(?:单卡|本局|本场|这把)?\s*(?:累计|合计|共|打出|造成|贡献|打了)\s*\d+(?:\.\d+)?\s*(?:点|次)?\s*(?:伤害|伤|血|牌)/u;

function isSingleRunLedgerText(value: string): boolean {
  if (isRunSnapshotSts2Rule(value)) return true;
  return RUN_LEDGER_DAMAGE_RE.test(value);
}

function isLowValueCardPick(
  decision: Sts2StoredDecisionRecord,
  lowValueIds: Set<string>,
  lowValueNames: Set<string>,
): boolean {
  if (!['card_reward', 'shop'].includes(decision.decision_type) || decision.selected_index < 0) return false;
  if (!lowValueIds.size && !lowValueNames.size) return false;
  try {
    const candidates = JSON.parse(decision.candidates_json || '[]') as Array<{
      index: number; label?: string; cardIds?: string[];
    }>;
    const chosen = candidates.find(c => c.index === decision.selected_index);
    if (!chosen) return false;
    if (chosen.cardIds?.some(id => lowValueIds.has(id.trim().toUpperCase()))) return true;
    const baseName = extractChosenCardBaseName(chosen.label ?? '');
    return Boolean(baseName && lowValueNames.has(baseName));
  } catch {
    return false;
  }
}

export /** 判断本局是否死在第 3 幕最终 Boss（双 Boss 连战）节点。 */
function isAct3BossLoss(
  report: { outcome?: string; act?: number; floor?: number },
  battles: ReadonlyArray<{ context: { act: number; floor: number; combatType: string } }>,
): boolean {
  if (report.outcome !== 'loss') return false;
  if ((report.act ?? 0) < 3) return false;
  const act3Battles = battles.filter(b => b.context.act >= 3);
  if (act3Battles.length > 0) {
    const latest = [...act3Battles].sort((a, b) => b.context.floor - a.context.floor)[0];
    return /boss/iu.test(latest.context.combatType);
  }
  return (report.floor ?? 0) >= 48;
}

/** 判断本局是否输在 Boss（任一幕 Boss 战；缺战斗明细时仅第 3 幕高层兜底）。 */
export function isBossLoss(
  report: { outcome?: string; act?: number; floor?: number },
  battles: ReadonlyArray<{ context: { act: number; floor: number; combatType: string } }>,
): boolean {
  if (report.outcome !== 'loss') return false;
  const act = report.act ?? 0;
  const sameAct = battles.filter(b => b.context.act === act);
  const pool = sameAct.length > 0 ? sameAct : battles;
  if (pool.length > 0) {
    const latest = [...pool].sort((a, b) => b.context.act - a.context.act || b.context.floor - a.context.floor)[0];
    return /boss/iu.test(latest.context.combatType);
  }
  return act >= 3 && (report.floor ?? 0) >= 48;
}

function normalizeDeckCardToken(raw: unknown): string {
  return String(raw ?? '')
    .replace(/\++$/u, '')
    .replace(/[\s《》「」"'()（）:：\-—·]+/gu, '')
    .toLowerCase();
}

/** 终局牌库是否已成型：持该组合 ≥2 张不同 core（同名复抓不算）。 */
export function evaluateFormedWinningBuild(
  build: Pick<Sts2WinningBuild, 'core_cards'>,
  deckTokens: ReadonlySet<string>,
): { formed: boolean; matched: number } {
  const core = [...new Set((build.core_cards ?? []).map(normalizeDeckCardToken).filter(Boolean))];
  const coreHits = core.filter(t => deckTokens.has(t)).length;
  return { formed: coreHits >= 2, matched: coreHits };
}

export function summarizeDecisionsForReview(
  decisions: Sts2StoredDecisionRecord[],
  lowValueCards: ReadonlyArray<Record<string, unknown>> = [],
  mustIncludeIds?: ReadonlySet<string>,
): Array<Record<string, unknown>> {
  // 对局决策超 40 条时均匀保留首尾、待复盘问题关联的必保决策、关键节点与命中低价值/死抽牌的选牌决策
  const priority = new Set(['boss_relic', 'treasure_relic', 'bundle_select', 'shop', 'card_upgrade', 'card_removal', 'event', 'map_route_plan']);
  const lowValueIds = new Set(
    lowValueCards.map(c => (typeof c.id === 'string' ? c.id.trim().toUpperCase() : '')).filter(Boolean),
  );
  const lowValueNames = new Set(
    lowValueCards.map(c => (typeof c.card === 'string' ? c.card.replace(/\++$/u, '').trim() : '')).filter(Boolean),
  );
  let picked = decisions;
  if (decisions.length > 40) {
    const head = decisions.slice(0, 6);
    const tail = decisions.slice(-10);
    const middleSlice = decisions.slice(6, -10);
    const requiredInMiddle = mustIncludeIds?.size
      ? middleSlice.filter(d => mustIncludeIds.has(d.decision_id))
      : [];
    const middleLowValue = middleSlice.filter(d => isLowValueCardPick(d, lowValueIds, lowValueNames));
    const middlePriority = middleSlice.filter(d => priority.has(d.decision_type));
    const middleBudget = Math.max(0, 24 - requiredInMiddle.length);
    const seenMiddle = new Set(requiredInMiddle.map(d => d.decision_id));
    const extraMiddle = [...middleLowValue, ...middlePriority]
      .filter(d => {
        if (seenMiddle.has(d.decision_id)) return false;
        seenMiddle.add(d.decision_id);
        return true;
      })
      .slice(0, middleBudget);
    const keepIds = new Set([
      ...head.map(d => d.decision_id),
      ...requiredInMiddle.map(d => d.decision_id),
      ...extraMiddle.map(d => d.decision_id),
      ...tail.map(d => d.decision_id),
    ]);
    picked = decisions.filter(d => keepIds.has(d.decision_id));
  }
const CARD_TYPE_ZH: Record<string, string> = {
  Power: '能力',
  Attack: '攻击',
  Skill: '技能',
  Status: '状态',
  Curse: '诅咒',
};
const DECK_SELECT_REVIEW_TYPES = new Set(['card_enchant', 'card_upgrade', 'card_removal', 'card_transform', 'card_select']);

function enrichCardSelectLabel(
  label: string,
  index: number,
  cardByIndex: ReadonlyMap<number, { cost?: unknown; type?: unknown }>,
): string {
  const clean = String(label ?? '').trim();
  if (!clean || clean.includes('费')) return clean;
  const card = cardByIndex.get(index);
  if (!card) return clean;
  const cost = card.cost !== undefined && card.cost !== null && String(card.cost).trim() !== '' ? `${card.cost}费` : '';
  const typeZh = typeof card.type === 'string' ? (CARD_TYPE_ZH[card.type] ?? '') : '';
  const meta = [cost, typeZh].filter(Boolean).join(' ');
  return meta ? `${clean} (${meta})` : clean;
}

  return picked.map(d => {
    let candidates: Array<{ index: number; label: string }> = [];
    try { candidates = JSON.parse(d.candidates_json || '[]'); } catch { /* ignore */ }
    const cardByIndex = new Map<number, { cost?: unknown; type?: unknown }>();
    if (DECK_SELECT_REVIEW_TYPES.has(d.decision_type) && d.state_json) {
      try {
        const st = JSON.parse(d.state_json) as { card_select?: { cards?: Array<{ index?: number; cost?: unknown; type?: unknown }> } };
        (st.card_select?.cards ?? []).forEach((c, pos) => {
          const idx = typeof c.index === 'number' ? c.index : pos;
          cardByIndex.set(idx, c);
        });
      } catch { /* 忽略状态解析失败 */ }
    }
    const chosenCand = candidates.find(c => c.index === d.selected_index);
    const chosen = chosenCand ? enrichCardSelectLabel(chosenCand.label, chosenCand.index, cardByIndex) : String(d.selected_index);
    return {
      decision_id: d.decision_id,
      decision_type: d.decision_type,
      act: d.act,
      floor: d.floor,
      chosen: chosen.slice(0, 80),
      others: candidates
        .filter(c => c.index !== d.selected_index)
        .slice(0, 5)
        .map(c => enrichCardSelectLabel(c.label, c.index, cardByIndex).slice(0, 50)),
      reason: d.reason.slice(0, 140),
    };
  });
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/iu, '').replace(/\s*```$/u, '').trim();
  try {
    const val = JSON.parse(cleaned);
    return val && typeof val === 'object' && !Array.isArray(val) ? (val as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function formatPlaybookForReview(rules: readonly Sts2PlaybookRule[]): Array<Record<string, unknown>> {
  return rules.slice(0, 30).map(r => ({
    rule_id: r.rule_id,
    scope_kind: r.scope_kind,
    scope_key: r.scope_key,
    game_character: r.game_character,
    source: r.source_kind,
    rule_text: r.rule_text,
    applied_count: r.applied_count,
    confirmed_count: r.confirmed_count,
    challenged_count: r.challenged_count,
    ...(r.last_challenge_reason ? { last_challenge_reason: r.last_challenge_reason } : {}),
  }));
}

/** 从采纳选项标签里提取纯牌名（保留内部空格如「哇 触碰」），用于关联战后出牌统计硬证据。 */
function extractChosenCardBaseName(chosenLabel: string): string {
  return String(chosenLabel ?? '')
    .split(/[（(：:]|\s+[-–—]\s+/u)[0]
    .replace(/\++$/u, '')
    .trim();
}

/** 从决策快照与战斗统计中提炼本局痛点与拐点硬证据，供复盘挖掘深层短板与弯路。 */
function buildReviewCombatPainPoints(
  decisions: readonly Sts2StoredDecisionRecord[],
  battles: ReturnType<Sts2LocalStore['getRunCardUsage']>,
  usage: ReturnType<Sts2LocalStore['getRunCardUsageSummary']>,
): Record<string, unknown> | undefined {
  let lowest: { act: number; floor: number; hp: number; max_hp: number } | undefined;
  const heavyDrops: Array<{ act: number; from_floor: number; to_floor: number; hp_lost: number; hp_after: number; max_hp: number }> = [];
  let prevHp: { act: number; floor: number; hp: number } | undefined;

  const hpSamples: Array<{ act: number; floor: number; hp: number }> = [];
  for (const d of decisions) {
    let state: { player?: { current_hp?: unknown; hp?: unknown; max_hp?: unknown } } | null = null;
    try { state = JSON.parse(d.state_json || 'null'); } catch { state = null; }
    const hpRaw = state?.player?.current_hp ?? state?.player?.hp;
    const maxRaw = state?.player?.max_hp;
    const hp = typeof hpRaw === 'number' && Number.isFinite(hpRaw) ? hpRaw : null;
    const maxHp = typeof maxRaw === 'number' && Number.isFinite(maxRaw) && maxRaw > 0 ? maxRaw : null;
    if (hp === null || maxHp === null) continue;
    hpSamples.push({ act: d.act, floor: d.floor, hp });
    if (!lowest || hp < lowest.hp) {
      lowest = { act: d.act, floor: d.floor, hp, max_hp: maxHp };
    }
    if (prevHp && prevHp.act === d.act && d.floor > prevHp.floor && prevHp.hp - hp >= 15) {
      heavyDrops.push({
        act: d.act,
        from_floor: prevHp.floor,
        to_floor: d.floor,
        hp_lost: prevHp.hp - hp,
        hp_after: hp,
        max_hp: maxHp,
      });
    }
    prevHp = { act: d.act, floor: d.floor, hp };
  }

  // 按同幕邻近（间隔 <= 2 层）的战前/战后决策 HP 差估算单场战斗净掉血。
  const estimateBattleHpLost = (act: number, floor: number): number | undefined => {
    let before: { floor: number; hp: number } | undefined;
    let after: { floor: number; hp: number } | undefined;
    for (const s of hpSamples) {
      if (s.act !== act) continue;
      if (s.floor <= floor && floor - s.floor <= 2 && (!before || s.floor >= before.floor)) {
        before = s;
      }
      if (s.floor > floor && s.floor - floor <= 2 && (!after || s.floor < after.floor)) {
        after = s;
      }
    }
    if (!before || !after) return undefined;
    const delta = before.hp - after.hp;
    return delta > 0 ? delta : undefined;
  };

  const toughBattles = battles
    .filter(b => b.status === 'complete')
    .map(b => {
      const hpLost = estimateBattleHpLost(b.context.act, b.context.floor);
      const turns = b.outcome?.turnsTaken ?? 0;
      const isHighPressure = /boss|elite/iu.test(b.context.combatType) || turns >= 6 || (hpLost ?? 0) >= 15;
      if (!isHighPressure) return null;
      const energyHealth = summarizeSts2CombatEnergyHealth([b]);
      const handHealth = summarizeSts2CombatHandHealth([b]);
      const topUnused = (b.cards ?? [])
        .filter(c => (c.unusedDiscardEntries ?? 0) >= 2 && (c.playedEntries ?? 0) === 0)
        .sort((a, bCard) => (bCard.unusedDiscardEntries ?? 0) - (a.unusedDiscardEntries ?? 0))
        .slice(0, 3)
        .map(c => ({ card: c.name, unused: c.unusedDiscardEntries }));
      return {
        sortHpLost: hpLost ?? 0,
        sortTurns: turns,
        item: {
          act: b.context.act,
          floor: b.context.floor,
          type: b.context.combatType,
          ...(turns > 0 ? { turns } : {}),
          ...(hpLost !== undefined && hpLost >= 5 ? { hp_lost: hpLost } : {}),
          ...(b.context.enemyIds?.length ? { enemies: b.context.enemyIds } : {}),
          ...(energyHealth ? {
            avg_end_energy: energyHealth.avgEndTurnEnergy,
            zero_energy_pct: energyHealth.zeroEnergyEndTurnPct,
          } : {}),
          ...(handHealth ? {
            avg_end_hand: handHealth.avgEndTurnHand,
            high_hand_pct: handHealth.highHandEndTurnPct,
          } : {}),
          ...(topUnused.length ? { top_unused_cards: topUnused } : {}),
        },
      };
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
    .sort((a, b) => b.sortHpLost - a.sortHpLost || b.sortTurns - a.sortTurns)
    .slice(0, 5)
    .map(entry => entry.item);

  const cardByBase = new Map(usage.cards.map(c => [c.name.replace(/\++$/u, '').trim(), c]));
  const upgradedCards: Array<Record<string, unknown>> = [];
  const seenUpgrades = new Set<string>();
  for (const d of decisions) {
    if (d.decision_type !== 'card_upgrade' || d.selected_index < 0) continue;
    let cands: Array<{ index: number; label?: string }> = [];
    try { cands = JSON.parse(d.candidates_json || '[]'); } catch { cands = []; }
    const chosen = cands.find(c => c.index === d.selected_index);
    const baseName = extractChosenCardBaseName(String(chosen?.label ?? ''));
    if (!baseName || seenUpgrades.has(baseName)) continue;
    seenUpgrades.add(baseName);
    const metric = cardByBase.get(baseName);
    if (!metric) continue;
    upgradedCards.push({
      floor: d.floor,
      card: metric.name,
      draws: metric.draws,
      plays: metric.plays,
      play_rate: metric.playRate,
      dead_draw: isSts2DeadDrawCard(metric),
      dmg: metric.damageContribution,
      def: metric.defenseContribution,
    });
    if (upgradedCards.length >= 8) break;
  }

  const out: Record<string, unknown> = {};
  if (lowest && (lowest.hp / lowest.max_hp <= 0.6 || lowest.hp <= 35)) {
    out.lowest_hp = lowest;
  }
  if (heavyDrops.length) {
    out.heavy_hp_drops = heavyDrops.sort((a, b) => b.hp_lost - a.hp_lost).slice(0, 3);
  }
  if (toughBattles.length) out.tough_battles = toughBattles;
  if (upgradedCards.length) out.upgraded_cards_performance = upgradedCards;
  return Object.keys(out).length ? out : undefined;
}

interface SolverDivergenceItem {
  card: string;
  runs: number;
  solver_wr_delta: number;
  community_wr_delta: number;
  diff: number;
}

/** 复盘分歧清单：个人求解器胜率差与社区胜率差相差 ≥ 8 的牌分「黑马 / 陷阱」；导出供测试直接核对筛选口径。 */
export function buildSolverCommunityDivergences(
  store: Sts2LocalStore,
  knowledge: Sts2LocalKnowledge | undefined,
  opts: { character?: string; runMode?: string; ascension?: number },
): { dark_horses: SolverDivergenceItem[]; traps: SolverDivergenceItem[] } | undefined {
  if (!knowledge?.getCommunityCardSlice || !opts.character) return undefined;
  const snapshot = store.getSolverCardWinRateStats?.(opts);
  if (!snapshot || snapshot.cards.size === 0) return undefined;

  const round2 = (v: number) => Math.round(v * 100) / 100;
  const darkHorses: SolverDivergenceItem[] = [];
  const traps: SolverDivergenceItem[] = [];

  for (const card of snapshot.cards.values()) {
    if (card.runs < 8) continue;
    // 名单内改过牌面的卡：个人样本与社区基线都是旧牌面口径，比出来的分歧不可信，先不列；
    // 名单由部署知识目录热加载，切到新版社区快照后清空即可自动恢复。
    if (isStaleStatCardFor(knowledge, card.cardId, card.name)) continue;
    const deltas: number[] = [];
    for (const act of [1, 2, 3] as const) {
      const slice = knowledge.getCommunityCardSlice({
        cardId: card.cardId,
        character: opts.character,
        act,
        scene: 'card_reward',
        isUpgraded: false,
      });
      // 跨职业牌：社区胜率差来自该牌本职业卡池，与本职业个人求解器样本不同源，不参与分歧比较。
      if (slice && !slice.cross_class_from && typeof slice.run_wr_delta === 'number') {
        deltas.push(slice.run_wr_delta);
      }
    }
    if (!deltas.length) continue;
    const communityWrDelta = round2(deltas.reduce((sum, d) => sum + d, 0) / deltas.length);
    const diff = round2(card.wrDelta - communityWrDelta);
    if (Math.abs(diff) < 8) continue;

    const item: SolverDivergenceItem = {
      card: card.name,
      runs: card.runs,
      solver_wr_delta: card.wrDelta,
      community_wr_delta: communityWrDelta,
      diff,
    };
    if (diff >= 8) darkHorses.push(item);
    else traps.push(item);
  }

  darkHorses.sort((a, b) => b.diff - a.diff);
  traps.sort((a, b) => a.diff - b.diff);
  if (!darkHorses.length && !traps.length) return undefined;
  return {
    dark_horses: darkHorses.slice(0, 6),
    traps: traps.slice(0, 6),
  };
}

export class Sts2LocalRunReviewer {
  private readonly store: Sts2LocalStore;
  private readonly knowledge?: Sts2LocalKnowledge;
  private readonly completer: Sts2PromptCompleter | null;
  private readonly inFlight = new Map<number, Promise<Sts2RunReview>>();
  private readonly issueInFlight = new Map<number, Promise<Sts2IssueReviewResult>>();

  constructor(options: LocalRunReviewOptions) {
    this.store = options.store;
    this.knowledge = options.knowledge;
    this.completer = options.completer ?? null;
  }

  /** 对指定局执行幂等战后复盘；并发同局请求共享同一 Promise。 */
  async reviewRun(runId: number, signal?: AbortSignal): Promise<Sts2RunReview> {
    const active = this.inFlight.get(runId);
    if (active) return active;
    const task = this.executeReview(runId, signal).finally(() => {
      this.inFlight.delete(runId);
    });
    this.inFlight.set(runId, task);
    return task;
  }

  /**
   * 增量补复盘：对局结束后才到达的群友纠正，只拿这一局已落盘的证据逐条给结论。
   * 不重跑整局复盘（否则已有经验的 supporting_runs 会被再累加一次），
   * 只把新判为 validated 的纠正单独提炼成策略经验，其余问题从 open 挪到 rejected / inconclusive。
   */
  async reviewIssues(
    runId: number,
    options: { issueIds?: readonly string[]; signal?: AbortSignal } = {},
  ): Promise<Sts2IssueReviewResult> {
    const active = this.issueInFlight.get(runId);
    if (active) return active;
    const task = this.executeIssueReview(runId, options).finally(() => {
      this.issueInFlight.delete(runId);
    });
    this.issueInFlight.set(runId, task);
    return task;
  }

  private async executeIssueReview(
    runId: number,
    options: { issueIds?: readonly string[]; signal?: AbortSignal },
  ): Promise<Sts2IssueReviewResult> {
    const empty: Sts2IssueReviewResult = { reviewed: false, issueCount: 0, closed: 0, promoted: 0 };
    const record = this.store.readRunLearning(runId);
    if (!record || !this.completer) return empty;
    const wanted = new Set(options.issueIds ?? []);
    const issues = this.store.listOpenIssuesForRun(runId, 20)
      .filter(issue => wanted.size === 0 || wanted.has(issue.issue_id));
    if (!issues.length) return empty;

    const decisions = this.store.readRunDecisions(runId);
    const usage = this.store.getRunCardUsageSummary(runId);
    const referenced = new Set(issues.map(issue => issue.decision_id).filter(Boolean));
    const unanchored = issues.filter(issue => !issue.decision_id);
    const selectedIds = new Set<string>(referenced);
    if (unanchored.length && decisions.length) {
      const unanchoredQuery = unanchored
        .map(issue => `${issue.question}\n${issue.hypothesis ?? ''}`.trim())
        .filter(Boolean)
        .join('\n');
      for (const hit of selectAudienceCandidateDecisions(decisions, {
        message: unanchoredQuery,
        quotedDecisionIds: [...referenced],
        maxCount: 16,
      })) {
        selectedIds.add(hit.decision_id);
      }
    }
    const matchedRows = selectedIds.size
      ? decisions.filter(row => selectedIds.has(row.decision_id))
      : [];
    // 直接对完整决策里的命中子集做格式化（不超过 40 条不会触发截断），避免中段锚点被先行裁剪。
    const focused = matchedRows.length
      ? summarizeDecisionsForReview(matchedRows.slice(0, 16), [])
      : [];
    const fallbackDecisions = focused.length ? focused : summarizeDecisionsForReview(decisions, []).slice(0, 12);
    const currentPlaybook = this.store.listPlaybookRules({
      status: 'active',
      gameCharacter: record.report.character,
      runMode: record.report.runMode,
      limit: 30,
    });
    const validRuleIds = new Set(currentPlaybook.map(r => r.rule_id));
    const material = {
      run: {
        runId,
        character: record.report.character,
        runMode: record.report.runMode,
        outcome: record.report.outcome,
        act: record.report.act,
        floor: record.report.floor,
        killer: record.report.killer ?? null,
      },
      issues: issues.map(issue => ({
        issue_id: issue.issue_id,
        decision_id: issue.decision_id,
        kind: issue.kind,
        source: issue.source_kind,
        question: issue.question,
        hypothesis: issue.hypothesis,
      })),
      decisions: fallbackDecisions,
      card_usage: usage.cards.slice(0, 10).map(compactSts2CombatCard),
      ...(currentPlaybook.length ? { current_playbook: formatPlaybookForReview(currentPlaybook) } : {}),
    };

    const raw = await this.completer({
      instructions: ISSUE_REVIEW_SYSTEM_PROMPT,
      input: JSON.stringify(material),
      temperature: 0.1,
      maxTokens: 1600,
      thinking: false,
      responseFormatJson: true,
      label: `STS2 issue review #${runId}`,
      signal: options.signal,
    });
    const parsed = parseJsonObject(raw);
    if (!parsed) throw new Error('本地 STS2 补复盘模型返回非法 JSON');

    const issueMap = new Map(issues.map(issue => [issue.issue_id, issue]));
    const updates: Parameters<Sts2LocalStore['applySupplementalIssueReviews']>[1][number][] = [];
    const experienceWrites: Parameters<Sts2LocalStore['promoteStrategyExperiences']>[1] = [];
    // 同一次补复盘里两条纠正可能是同一条原则，先占位合并，避免写成一模一样的两行。
    const plannedByPrinciple = new Map<string, string>();
    for (const item of Array.isArray(parsed.reviews) ? parsed.reviews : []) {
      const row = item as Record<string, unknown> | null;
      if (!row || typeof row.issueId !== 'string' || !issueMap.has(row.issueId)) continue;
      const issue = issueMap.get(row.issueId)!;
      // 补复盘的出口只有三个；模型仍返回 open 时按证据不足收口，不让它继续悬着。
      const status = String(row.status) === 'open' ? 'inconclusive' : String(row.status);
      if (!['validated', 'rejected', 'inconclusive'].includes(status)) continue;
      const hypothesis = clip(row.hypothesis, 300) || undefined;
      const reason = clip(row.reason, 400) || '补复盘已核对';
      const nextCheck = clip(row.nextCheck, 240) || undefined;

      // 方案 A：仅机制纠错（kind === 'mechanism'）可沉淀经验；主观策略讨论只收口问题状态。
      const principle = status === 'validated' && !issue.experience_id && issue.kind === 'mechanism'
        ? clip(row.lesson, 120)
        : '';
      let experienceId: string | undefined;
      if (principle && !isShallowSts2Lesson(principle) && !isRunSnapshotSts2Rule(principle)) {
        const principleKey = principle.slice(0, 80);
        const applicability = clip(row.applicability, 300);
        const issueChar = issue.game_character || record.report.character;
        const scope = { gameCharacter: issueChar, runMode: issue.run_mode || record.report.runMode };
        const planned = plannedByPrinciple.get(principleKey);
        if (planned) {
          experienceId = planned;
        } else {
          experienceId = this.store.findStrategyExperienceId('strategy', principleKey, [], scope)
            ?? `sts2_exp_issue_${issue.issue_id}`;
          plannedByPrinciple.set(principleKey, experienceId);
          const conditions = deriveSts2StrategyConditions(applicability);
          experienceWrites.push({
            experienceId,
            decisionType: 'strategy',
            lesson: principle,
            reasoning: applicability || issue.question.slice(0, 300),
            stance: 'support',
            evidence: reason,
            decisionId: issue.decision_id || '',
            principleKey,
            learningJson: JSON.stringify({
              version: 2,
              kind: 'strategy',
              principle_key: principleKey,
              hypothesis: principle,
              interpretation: reason,
              card_ids: [],
              observations_summary: reason,
              next_check: nextCheck || '',
              // 群友来源标记：补复盘晋升的经验全部来自观众纠正，与对局内自省生成的经验区分开。
              source_kind: 'audience',
              origin: 'post_run_correction',
              issue_id: issue.issue_id,
              conversation_id: issue.conversation_id,
            }),
            evidenceJson: JSON.stringify({ runId, issueId: issue.issue_id, disposition: clip(row.disposition, 40) }),
            gameCharacter: issueChar,
            runMode: scope.runMode,
            ...(conditions.length ? { conditions } : {}),
          });
        }
      }

      updates.push({
        issueId: issue.issue_id,
        status,
        disposition: clip(row.disposition, 40) || (status === 'inconclusive' ? 'no_evidence' : status),
        reason,
        nextCheck,
        hypothesis,
        ...(experienceId ? { experienceId } : {}),
        evidenceJson: JSON.stringify({
          runId,
          outcome: record.report.outcome,
          act: record.report.act,
          floor: record.report.floor,
        }),
      });
    }
    if (!updates.length) return { reviewed: true, issueCount: issues.length, closed: 0, promoted: 0 };
    // 经验先落盘再回写问题：晋升失败时宁可只收口问题，也不让 issue 指向一条不存在的经验。
    let promoted = 0;
    if (experienceWrites.length) {
      try {
        promoted = this.store.promoteStrategyExperiences(runId, experienceWrites);
      } catch {
        for (const update of updates) delete update.experienceId;
      }
    }
    const closed = this.store.applySupplementalIssueReviews(runId, updates);
    const parsedOps = parsePlaybookOps(parsed.playbook_ops, { sourceKind: 'audience', validRuleIds })
      .filter(op => op.op === 'update' || op.op === 'drop')
      .filter(op => !(op.op === 'update' && (isShallowSts2Lesson(op.ruleText) || isRunSnapshotSts2Rule(op.ruleText))));
    if (parsedOps.length) {
      try {
        this.store.applyPlaybookOps(parsedOps, {
          runId,
          defaultCharacter: record.report.character,
          defaultRunMode: record.report.runMode,
        });
      } catch { /* 活手册写入失败不回滚已收口的 issue */ }
    }
    return { reviewed: true, issueCount: issues.length, closed, promoted };
  }

  private async executeReview(runId: number, signal?: AbortSignal): Promise<Sts2RunReview> {
    const record = this.store.readRunLearning(runId);
    if (!record) return { reviewed: false, strategyCount: 0, lessons: [] };

    if (record.review_status === 'complete') {
      const saved = record.review as { lessons?: Sts2RunReview['lessons'] } | null;
      const lessons = Array.isArray(saved?.lessons) ? saved.lessons : [];
      return { reviewed: false, strategyCount: lessons.length, lessons };
    }

    const owned = new Set(this.store.getAgentRunIds());
    if (!owned.has(runId)) {
      const empty = { reviewed: false, strategyCount: 0, lessons: [] };
      this.store.saveRunReviewResult({
        runId,
        reviewSnapshot: { strategyCount: 0, lessons: [], skipped: 'unowned_run' },
        practiceUpdates: [],
        issueUpdates: [],
        experiences: [],
      });
      return empty;
    }

    const decisions = this.store.readRunDecisions(runId);
    const usage = this.store.getRunCardUsageSummary(runId);
    const reviewScope = { gameCharacter: record.report.character, runMode: record.report.runMode };
    const pendingPlans = this.store.listPendingPracticePlans(reviewScope);
    const runEntities = [...new Set([
      ...(record.report.deckSummary || []),
      ...(record.report.relics || []),
      ...(record.report.killer ? [record.report.killer] : []),
      ...usage.cards.slice(0, 18).map(card => card.name),
    ].filter(Boolean))];
    const openIssues = this.store.listOpenLearningIssues(runId, { ...reviewScope, entities: runEntities, limit: 16 });
    const mustIncludeIds = new Set<string>();
    for (const issue of openIssues) {
      if (issue.decision_id) mustIncludeIds.add(issue.decision_id);
    }
    const sameRunUnanchored = openIssues.filter(issue => issue.run_id === runId && !issue.decision_id);
    if (sameRunUnanchored.length && decisions.length) {
      const query = sameRunUnanchored
        .map(issue => `${issue.question}\n${issue.hypothesis ?? ''}`.trim())
        .filter(Boolean)
        .join('\n');
      for (const hit of selectAudienceCandidateDecisions(decisions, {
        message: query,
        quotedDecisionIds: [...mustIncludeIds],
        maxCount: 12,
      })) {
        mustIncludeIds.add(hit.decision_id);
      }
    }
    const recalledIds = this.store.readRunRecalledExperienceIds(runId);
    const recalledExperiences = this.store.readStrategyExperiencesByIds(recalledIds);
    // 判重候选优先保底本局召回过的经验与当前职业近期 low(sr=1) 经验。
    const experiences = this.store.listReviewCandidates({
      decisionTypes: [...new Set(decisions.map(d => d.decision_type))],
      keywords: [
        ...usage.cards.slice(0, 18).map(card => card.cardId || card.name),
        ...(record.report.deckSummary || []),
        ...(record.report.relics || []),
      ],
      gameCharacter: record.report.character,
      runMode: record.report.runMode,
      recalledExperienceIds: recalledIds,
      limit: 25,
    });

    if (!decisions.length && !record.report.deckSummary?.length && !record.report.relics?.length && !record.report.killer) {
      const empty = { reviewed: true, strategyCount: 0, lessons: [] };
      this.store.saveRunReviewResult({
        runId,
        reviewSnapshot: { strategyCount: 0, lessons: [] },
        practiceUpdates: [],
        issueUpdates: [],
        experiences: [],
      });
      return empty;
    }

    if (!this.completer) {
      // 未配置复盘模型时直接落盘最小空复盘并标记完成，不卡死补传队列
      const fallback = { reviewed: false, strategyCount: 0, lessons: [] };
      this.store.saveRunReviewResult({
        runId,
        reviewSnapshot: { strategyCount: 0, lessons: [], skipped: 'completer_unconfigured' },
        practiceUpdates: [],
        issueUpdates: [],
        experiences: [],
      });
      return fallback;
    }

    const runMode = record.report.runMode ?? 'standard';
    const modeLabel = runMode === 'dread'
      ? '恐惧模式'
      : runMode === 'blitz'
        ? '极速模式'
        : runMode === 'custom'
          ? '自定义模式'
          : runMode === 'daily'
            ? '每日挑战'
            : `标准模式（进阶 ${record.report.ascension}）`;
    // 求解器不爱打的牌：抽到多次仍极少出手。基础牌与诅咒/状态本就该卡手，排除后才是真拖累。
    const dragCards = usage.cards
      .filter(card => card.draws >= 3 && card.playRate !== null && card.playRate <= 0.34
        && !['Basic', 'Curse', 'Status'].includes(card.rarity))
      .slice(0, 6)
      .map(card => ({ ...compactSts2CombatCard(card), dead_draw: isSts2DeadDrawCard(card) }));
    const currentPlaybook = this.store.listPlaybookRules({
      status: 'active',
      gameCharacter: record.report.character,
      runMode: record.report.runMode,
      limit: 30,
    });
    const validRuleIds = new Set(currentPlaybook.map(r => r.rule_id));
    const runApplications = this.store.listRunPlaybookApplications(runId);
    for (const app of runApplications) {
      if (app.decision_id) mustIncludeIds.add(app.decision_id);
    }
    const cardUsageByBaseName = new Map(
      usage.cards.map(card => [card.name.replace(/\++$/u, '').trim(), card]),
    );
    const appliedByRule = new Map<string, {
      rule_id: string;
      scope_kind: string;
      scope_key: string;
      source: string;
      rule_text: string;
      confirmed_count: number;
      challenged_count: number;
      applications: Array<Record<string, unknown>>;
    }>();
    for (const app of runApplications) {
      let group = appliedByRule.get(app.rule_id);
      if (!group) {
        group = {
          rule_id: app.rule_id,
          scope_kind: app.scope_kind,
          scope_key: app.scope_key,
          source: app.source_kind,
          rule_text: app.rule_text,
          confirmed_count: app.confirmed_count,
          challenged_count: app.challenged_count,
          applications: [],
        };
        appliedByRule.set(app.rule_id, group);
      }
      const baseName = extractChosenCardBaseName(app.chosen_label);
      const cardMetric = baseName ? cardUsageByBaseName.get(baseName) : undefined;
      group.applications.push({
        decision_id: app.decision_id,
        decision_type: app.decision_type,
        floor: app.floor,
        chosen_label: app.chosen_label,
        ...(cardMetric
          ? {
              card_evidence: {
                ...compactSts2CombatCard(cardMetric),
                dead_draw: isSts2DeadDrawCard(cardMetric),
              },
            }
          : {}),
      });
    }
    const appliedPlaybookEvidence = [...appliedByRule.values()];
    const appliedRuleIds = new Set(runApplications.map(a => a.rule_id));
    const battles = this.store.getRunCardUsage(runId);
    const painPoints = buildReviewCombatPainPoints(decisions, battles, usage);
    const act3BossLoss = isAct3BossLoss(record.report, battles);
    const currentPlaystyle = this.store.readCharacterPlaystyle(record.report.character);
    const solverDivergences = buildSolverCommunityDivergences(this.store, this.knowledge, {
      character: record.report.character,
      runMode,
      ascension: record.report.ascension,
    });
    const stapleSnapshot = this.store.getCharacterStapleCards({
      character: record.report.character,
      runMode,
    });
    const material = {
      run: {
        runId,
        character: record.report.character,
        runMode,
        mode_label: modeLabel,
        ...(runMode === 'standard' ? { ascension: record.report.ascension } : {}),
        outcome: record.report.outcome,
        act: record.report.act,
        floor: record.report.floor,
        is_act3_boss_loss: act3BossLoss,
        killer: record.report.killer ?? null,
        deckSummary: (record.report.deckSummary || []).slice(0, 40),
        relics: (record.report.relics || []).slice(0, 24),
      },
      current_playstyle: currentPlaystyle
        ? {
            style_summary: currentPlaystyle.style_summary,
            preferred_archetypes: currentPlaystyle.preferred_archetypes,
            draft_style: currentPlaystyle.draft_style,
            route_risk_style: currentPlaystyle.route_risk_style,
            favorites: currentPlaystyle.favorites,
            aversions: currentPlaystyle.aversions,
            recent_win_archetypes: currentPlaystyle.recent_win_archetypes,
            winning_builds: currentPlaystyle.winning_builds,
            boss_failure_builds: currentPlaystyle.boss_failure_builds,
            win_runs: currentPlaystyle.win_runs,
            loss_runs: currentPlaystyle.loss_runs,
            source_run_count: currentPlaystyle.source_run_ids.length,
            locked_by_operator: currentPlaystyle.locked_by_operator,
          }
        : null,
      combat_card_usage: {
        observed_battles: usage.battles,
        top_cards: usage.cards.slice(0, 18).map(compactSts2CombatCard),
        ...(dragCards.length ? { low_value_cards: dragCards } : {}),
      },
      ...(stapleSnapshot ? {
        staple_cards: {
          scope: stapleSnapshot.scope === 'mode' ? 'same_mode' : 'all_modes_fallback',
          window_runs: stapleSnapshot.window_runs,
          wins: stapleSnapshot.wins,
          baseline_wr: stapleSnapshot.baseline_wr,
          cards: stapleSnapshot.cards.map(card => ({
            card: card.name,
            win_appearance_rate: card.win_appearance_rate,
            win_appearances: card.win_appearances,
            win_runs: card.win_runs,
            wr_delta: card.wr_delta,
          })),
          winning_deck_top_cards: stapleSnapshot.win_deck_top_cards,
        },
      } : {}),
      ...(painPoints ? { combat_pain_points: painPoints } : {}),
      decisions: summarizeDecisionsForReview(decisions, dragCards, mustIncludeIds),
      pending_practice_plans: pendingPlans.slice(0, 12).map(p => ({
        id: p.id, intent_kind: p.intent_kind, card_id: p.card_id, card_name: p.card_name,
        goal: p.goal, applicability: p.applicability, observation: p.observation, status: p.status,
      })),
      open_learning_issues: openIssues.slice(0, 16).map(i => ({
        issue_id: i.issue_id, run_id: i.run_id, decision_id: i.decision_id,
        kind: i.kind, question: i.question, hypothesis: i.hypothesis,
      })),
      ...(currentPlaybook.length ? { current_playbook: formatPlaybookForReview(currentPlaybook) } : {}),
      ...(appliedPlaybookEvidence.length ? { applied_playbook_in_this_run: appliedPlaybookEvidence } : {}),
      existing_experiences: experiences.map(e => ({
        experience_id: e.experience_id, decision_type: e.decision_type,
        confidence: e.confidence, supporting_runs: e.supporting_runs, principle: e.principle,
      })),
      ...(recalledExperiences.length ? {
        recalled_experiences: recalledExperiences.map(e => ({
          experience_id: e.experience_id, decision_type: e.decision_type,
          confidence: e.confidence, supporting_runs: e.supporting_runs, principle: e.principle,
        })),
      } : {}),
      ...(solverDivergences ? { solver_community_divergences: solverDivergences } : {}),
    };

    // 开启低预算思考链提升复盘洞察深度；战报投递前已有 45s 超时上限，超时不阻塞战报。
    const raw = await this.completer({
      instructions: REVIEW_SYSTEM_PROMPT,
      input: JSON.stringify(material),
      temperature: 0.2,
      maxTokens: 4096,
      thinking: true,
      reasoningEffort: 'low',
      responseFormatJson: true,
      label: `STS2 local run review #${runId}`,
      signal,
    });

    const parsed = parseJsonObject(raw);
    if (!parsed) throw new Error('本地 STS2 复盘模型返回非法 JSON');

    const validDecisionIds = new Set(decisions.map(d => d.decision_id));
    const planMap = new Map<string, Sts2StoredPracticePlan>(pendingPlans.map(p => [p.id, p]));
    const issueMap = new Map<string, Sts2StoredLearningIssue>(openIssues.map(i => [i.issue_id, i]));
    const expMap = new Map([...recalledExperiences, ...experiences].map(e => [e.experience_id, e]));

    const rawLessons = Array.isArray(parsed.lessons) ? parsed.lessons.slice(0, 2) : [];
    const lessons: Sts2RunReview['lessons'] = [];
    const experienceWrites: Parameters<Sts2LocalStore['saveRunReviewResult']>[0]['experiences'] = [];
    const checkedExpIds = new Set<string>();

    for (let idx = 0; idx < rawLessons.length; idx++) {
      const item = rawLessons[idx] as Record<string, unknown> | null;
      if (!item || typeof item !== 'object') continue;
      const lessonText = clip(item.lesson, 160);
      if (!lessonText) continue;
      const rawDecisionId = typeof item.decisionId === 'string' && validDecisionIds.has(item.decisionId) ? item.decisionId : '';
      const decisionType = clip(item.decisionType, 40) || 'strategy';
      const stance = ['support', 'challenge', 'neutral'].includes(String(item.stance))
        ? (String(item.stance) as 'support' | 'challenge' | 'neutral')
        : 'support';
      const principleKey = lessonText.slice(0, 80);
      const entities = Array.isArray(item.entities)
        ? item.entities.map(e => clip(e, 80)).filter(Boolean).slice(0, 6)
        : [];
      const modelExpId = typeof item.experienceId === 'string' && expMap.has(item.experienceId)
        ? item.experienceId
        : '';
      // 模型没复用已有 ID 时，按原则文本兜底并入同义经验，避免同一条原则被反复建成新行。
      const mergeId = modelExpId || this.store.findStrategyExperienceId(decisionType, principleKey, entities);
      // 全新原则若命中基础常识/占位水话/单局流水账，直接丢弃，不占经验库名额。
      if (!mergeId && (isShallowSts2Lesson(lessonText) || isRunSnapshotSts2Rule(lessonText))) continue;
      const experienceId = mergeId
        || (rawDecisionId ? `sts2_exp_${rawDecisionId}` : `sts2_exp_run_${runId}_${idx + 1}`);
      checkedExpIds.add(experienceId);
      const refObj = item.reflection && typeof item.reflection === 'object' && !Array.isArray(item.reflection)
        ? item.reflection as Record<string, unknown>
        : null;
      const kind = refObj && ['card_impression', 'strategy', 'mechanism'].includes(String(refObj.kind))
        ? (String(refObj.kind) as 'card_impression' | 'strategy' | 'mechanism')
        : 'strategy';
      const observation = refObj ? clip(refObj.observation, 600) : '';
      const interpretation = refObj ? clip(refObj.interpretation, 300) : '';
      const nextCheck = refObj ? clip(refObj.nextCheck, 220) : '';
      const hasReflection = Boolean(observation && interpretation && nextCheck);

      lessons.push({
        experienceId,
        decisionId: rawDecisionId,
        lesson: lessonText,
        entities,
        ...(hasReflection ? { reflection: { kind, observation, interpretation, nextCheck } } : {}),
      });

      // 方案 A：复盘不再自动把主观 lessons 写入 sts2_strategy_experiences，只留存于复盘摘要或由 experience_checks 核验既有老经验。
      if (stance === 'neutral' || !mergeId) continue;
      const applicability = clip(item.applicability, 300);
      const conditions = deriveSts2StrategyConditions(applicability);
      experienceWrites.push({
        experienceId,
        decisionType,
        lesson: lessonText,
        reasoning: applicability,
        stance,
        evidence: observation || lessonText,
        decisionId: rawDecisionId,
        principleKey,
        learningJson: JSON.stringify({
          version: 2,
          kind,
          principle_key: principleKey,
          hypothesis: lessonText,
          interpretation: interpretation || lessonText,
          card_ids: entities,
          observations_summary: observation,
          next_check: nextCheck,
        }),
        evidenceJson: JSON.stringify(usage.cards.slice(0, 6).map(compactSts2CombatCard)),
        ...(conditions.length ? { conditions } : {}),
      });
    }

    const practiceUpdates: Parameters<Sts2LocalStore['saveRunReviewResult']>[0]['practiceUpdates'] = [];
    for (const rawPlan of Array.isArray(parsed.practice_reviews) ? parsed.practice_reviews : []) {
      const p = rawPlan as Record<string, unknown> | null;
      if (!p || typeof p.id !== 'string' || !planMap.has(p.id)) continue;
      const status = String(p.status);
      if (!['adopted', 'acquired', 'reviewed', 'rejected'].includes(status)) continue;
      const decId = typeof p.acquiredDecisionId === 'string' && validDecisionIds.has(p.acquiredDecisionId)
        ? p.acquiredDecisionId : undefined;
      practiceUpdates.push({
        id: p.id,
        status,
        lastReason: clip(p.reason, 300) || undefined,
        ...(decId ? { acquiredRunId: runId, acquiredDecisionId: decId } : {}),
        reviewJson: JSON.stringify({ runId, status, reason: clip(p.reason, 300) }),
      });
    }

    const issueUpdates: Parameters<Sts2LocalStore['saveRunReviewResult']>[0]['issueUpdates'] = [];
    const writtenExpIds = new Set(experienceWrites.map(w => w.experienceId));
    for (const rawIssue of Array.isArray(parsed.issue_reviews) ? parsed.issue_reviews : []) {
      const i = rawIssue as Record<string, unknown> | null;
      if (!i || typeof i.issueId !== 'string' || !issueMap.has(i.issueId)) continue;
      const status = String(i.status);
      if (!['open', 'validated', 'rejected', 'inconclusive'].includes(status)) continue;
      const issueObj = issueMap.get(i.issueId)!;
      const reqExpId = typeof i.experienceId === 'string' && i.experienceId.trim() ? i.experienceId.trim() : '';
      let linkedExpId = (reqExpId && (expMap.has(reqExpId) || writtenExpIds.has(reqExpId)))
        ? reqExpId
        : (issueObj.experience_id || undefined);
      const hypothesis = clip(i.hypothesis, 300) || undefined;
      const reason = clip(i.reason, 400) || '复盘已核对';
      const nextCheck = clip(i.nextCheck, 240) || undefined;

      // 方案 A：仅经核实的客观机制纠错（kind === 'mechanism'）可沉淀经验；主观策略讨论只收口问题状态。
      if (status === 'validated' && !linkedExpId && issueObj.source_kind === 'audience' && issueObj.kind === 'mechanism') {
        const autoLesson = clip(hypothesis || reason || issueObj.hypothesis || issueObj.question, 160);
        if (autoLesson && !isShallowSts2Lesson(autoLesson) && !isRunSnapshotSts2Rule(autoLesson)) {
          const issueChar = (issueObj as Sts2StoredLearningIssue & { game_character?: string | null }).game_character;
          const autoChar = issueChar || (/通用|全职业/u.test(`${issueObj.question} ${autoLesson}`) ? 'ALL' : record.report.character);
          const autoExpId = this.store.findStrategyExperienceId('strategy', autoLesson.slice(0, 80), [], {
            gameCharacter: autoChar,
            runMode: record.report.runMode,
          }) || `sts2_exp_issue_${issueObj.issue_id}`;
          linkedExpId = autoExpId;
          if (!writtenExpIds.has(autoExpId)) {
            writtenExpIds.add(autoExpId);
            const autoConditions = deriveSts2StrategyConditions(autoLesson);
            experienceWrites.push({
              experienceId: autoExpId,
              decisionType: 'strategy',
              lesson: autoLesson,
              reasoning: issueObj.question.slice(0, 300),
              stance: 'support',
              evidence: reason,
              decisionId: issueObj.decision_id || '',
              principleKey: autoLesson.slice(0, 80),
              learningJson: JSON.stringify({
                version: 2,
                kind: 'strategy',
                principle_key: autoLesson.slice(0, 80),
                hypothesis: autoLesson,
                interpretation: reason,
                card_ids: [],
                observations_summary: reason,
                next_check: nextCheck || '',
              }),
              evidenceJson: JSON.stringify(usage.cards.slice(0, 4).map(compactSts2CombatCard)),
              gameCharacter: autoChar,
              runMode: record.report.runMode,
              ...(autoConditions.length ? { conditions: autoConditions } : {}),
            });
          }
        }
      }

      issueUpdates.push({
        issueId: i.issueId,
        status,
        disposition: clip(i.disposition, 60) || status,
        reason,
        ...(linkedExpId ? { experienceId: linkedExpId } : {}),
        hypothesis,
        nextCheck,
        evidenceJson: JSON.stringify({ runId, outcomes: usage.cards.slice(0, 5).map(compactSts2CombatCard) }),
      });
    }

    const rawExpChecks = Array.isArray(parsed.experience_checks) ? parsed.experience_checks.slice(0, 12) : [];
    let experienceChecksCount = 0;
    for (const rawCheck of rawExpChecks) {
      const row = rawCheck as Record<string, unknown> | null;
      if (!row || typeof row.experienceId !== 'string') continue;
      const expId = row.experienceId.trim();
      const target = expMap.get(expId);
      if (!target || checkedExpIds.has(expId)) continue;
      const stance = String(row.stance ?? '').trim().toLowerCase();
      if (stance !== 'support' && stance !== 'challenge') continue;
      checkedExpIds.add(expId);
      experienceChecksCount += 1;
      const evidence = clip(row.evidence, 300) || target.principle;
      experienceWrites.push({
        experienceId: expId,
        decisionType: target.decision_type || 'strategy',
        lesson: target.principle,
        reasoning: '',
        stance,
        evidence,
        decisionId: '',
        principleKey: target.principle.slice(0, 80),
        learningJson: JSON.stringify({
          version: 2,
          kind: 'strategy',
          principle_key: target.principle.slice(0, 80),
          hypothesis: target.principle,
          interpretation: evidence,
          card_ids: [],
          observations_summary: evidence,
          next_check: '',
        }),
        evidenceJson: JSON.stringify(usage.cards.slice(0, 4).map(compactSts2CombatCard)),
      });
    }

    const playbookVerdicts = parsePlaybookVerdicts(parsed.playbook_verdicts, appliedRuleIds);

    const psRaw = parsed.playstyle_update && typeof parsed.playstyle_update === 'object' && !Array.isArray(parsed.playstyle_update)
      ? (parsed.playstyle_update as Record<string, unknown>)
      : null;
    const playstyleAudit: {
      shouldUpdate: boolean;
      applied: boolean;
      skippedReason?: string;
      revision?: number;
      winningBuildAction?: 'merge' | 'add';
      winningBuildLossApplied?: boolean;
    } = {
      shouldUpdate: psRaw?.should_update === true,
      applied: false,
    };

    if (psRaw?.should_update === true) {
      if (currentPlaystyle?.locked_by_operator) {
        playstyleAudit.skippedReason = 'locked_by_operator';
      } else {
        const cleanList = (raw: unknown, maxLen: number, maxItems: number) => (Array.isArray(raw)
          ? raw.map(x => clipPlaystyleText(x, maxLen)).filter(x => x && !isRunSnapshotSts2Rule(x)).slice(0, maxItems)
          : undefined);

        const lossRaw = record.report.outcome === 'loss'
          && psRaw.winning_build_loss && typeof psRaw.winning_build_loss === 'object' && !Array.isArray(psRaw.winning_build_loss)
          ? (psRaw.winning_build_loss as Record<string, unknown>)
          : null;
        let winningBuildLossUpdate: {
          name: string;
          matchName?: string;
          lastFailure?: string;
          lastFailureAct?: number;
          lastFailureBoss?: string;
        } | undefined;
        if (lossRaw && isBossLoss(record.report, battles)) {
          // 只有终局牌库已成型（持 ≥2 张不同 core）的 Boss 败局才计入 losses，未成型暴毙不计。
          const deckNames: string[] = Array.isArray(record.report.deckCards) && record.report.deckCards.length > 0
            ? record.report.deckCards.map(card => String(card?.name ?? ''))
            : (record.report.deckSummary ?? []);
          const deckTokens = new Set(deckNames.map(normalizeDeckCardToken).filter(Boolean));
          const formed = (currentPlaystyle?.winning_builds ?? [])
            .map(build => ({ build, ...evaluateFormedWinningBuild(build, deckTokens) }))
            .filter(item => item.formed)
            .sort((a, b) => b.matched - a.matched || b.build.wins - a.build.wins);
          if (formed.length > 0) {
            const wanted = clipPlaystyleText(lossRaw.match_name ?? lossRaw.matchName, 40);
            const normName = (s: string) => s.replace(/\s+/gu, '').toLowerCase();
            const picked = (wanted && formed.find(item => normName(item.build.name) === normName(wanted))) || formed[0];
            const lastFailureRaw = clipPlaystyleText(lossRaw.last_failure ?? lossRaw.lastFailure, 120);
            const lastFailure = lastFailureRaw && !isRunSnapshotSts2Rule(lastFailureRaw) ? lastFailureRaw : '';
            winningBuildLossUpdate = {
              name: picked.build.name,
              ...(lastFailure ? { lastFailure } : {}),
              ...(typeof record.report.act === 'number' && record.report.act > 0 ? { lastFailureAct: record.report.act } : {}),
              ...(record.report.killer ? { lastFailureBoss: record.report.killer } : {}),
            };
          }
        }

        const rawStyleSummary = clipPlaystyleText(psRaw.style_summary ?? psRaw.styleSummary, 150);
        const styleSummary = rawStyleSummary || (winningBuildLossUpdate ? currentPlaystyle?.style_summary ?? '' : '');
        if (!styleSummary) {
          playstyleAudit.skippedReason = 'empty_style_summary';
        } else if (isRunSnapshotSts2Rule(styleSummary)) {
          playstyleAudit.skippedReason = 'snapshot_filtered';
        } else {
          const favorites = cleanList(psRaw.favorites, 45, 6);
          const aversions = cleanList(psRaw.aversions, 45, 6);
          const preferredArchetypes = cleanList(psRaw.preferred_archetypes ?? psRaw.preferredArchetypes, 80, 4);
          const rawDraftStyle = clipPlaystyleText(psRaw.draft_style ?? psRaw.draftStyle, 150);
          const draftStyle = rawDraftStyle && !isRunSnapshotSts2Rule(rawDraftStyle) ? rawDraftStyle : undefined;
          const rawRouteRiskStyle = clipPlaystyleText(psRaw.route_risk_style ?? psRaw.routeRiskStyle, 140);
          const routeRiskStyle = rawRouteRiskStyle && !isRunSnapshotSts2Rule(rawRouteRiskStyle) ? rawRouteRiskStyle : undefined;
          const rawWinArchetype = record.report.outcome === 'victory'
            ? stripRunCardCountSuffix(clipPlaystyleText(psRaw.win_archetype ?? psRaw.winArchetype, 60))
            : '';
          const winArchetype = rawWinArchetype && !isSingleRunLedgerText(rawWinArchetype) ? rawWinArchetype : undefined;

          const wbRaw = record.report.outcome === 'victory'
            && psRaw.winning_build && typeof psRaw.winning_build === 'object' && !Array.isArray(psRaw.winning_build)
            ? (psRaw.winning_build as Record<string, unknown>)
            : null;
          let winningBuildUpdate: {
            action: 'merge' | 'add';
            matchName?: string;
            name: string;
            coreCards: string[];
            glueCards?: string[];
            engine: string;
          } | undefined;
          if (wbRaw) {
            const wbName = clipPlaystyleText(wbRaw.name, 40);
            const wbEngine = clipPlaystyleText(wbRaw.engine, 120);
            const wbMatch = clipPlaystyleText(wbRaw.match_name ?? wbRaw.matchName, 40);
            // 润滑件仅作展示参考、不触发唤醒：只剔基础/垃圾牌，最多 3 张。
            const wbGluesRaw = cleanList(wbRaw.glue_cards ?? wbRaw.glueCards, 24, 3) ?? [];
            const wbGlues: string[] = [];
            for (const card of wbGluesRaw) {
              const key = card.replace(/\++$/u, '').trim();
              if (!key || isStarterOrJunkCardForPlaystyle(key) || wbGlues.includes(key)) continue;
              wbGlues.push(key);
            }
            let wbCards = cleanList(wbRaw.core_cards ?? wbRaw.coreCards, 24, 6) ?? [];
            const wbAction: 'merge' | 'add' = wbRaw.action === 'merge' ? 'merge' : 'add';
            // 写回前按本局真实战斗贡献度过滤凑数卡；缺战斗明细时降级为全部保留。
            if (wbCards.length > 0) {
              const contribution = this.store.validatePlaystyleCardContribution(runId, wbCards);
              if (contribution.has_battle_detail) {
                const passedNames = new Set(
                  contribution.results.filter(item => item.passed).map(item => item.card.replace(/\++$/u, '').trim()),
                );
                wbCards = wbCards.filter(card => passedNames.has(card.replace(/\++$/u, '').trim()));
              }
            }
            wbCards = wbCards.slice(0, 6);
            const hasValidCore = wbAction === 'merge' || wbCards.length > 0;
            if (wbName && hasValidCore
              && !isRunSnapshotSts2Rule(wbName) && !isRunSnapshotSts2Rule(wbEngine)
              && !isSingleRunLedgerText(wbEngine)) {
              winningBuildUpdate = {
                action: wbAction,
                ...(wbMatch ? { matchName: wbMatch } : {}),
                name: wbName,
                coreCards: wbCards,
                ...(wbGlues.length > 0 ? { glueCards: wbGlues } : {}),
                engine: wbEngine,
              };
            }
          }

          try {
            const updatedPs = this.store.upsertCharacterPlaystyle({
              gameCharacter: record.report.character,
              styleSummary,
              ...(favorites !== undefined ? { favorites } : {}),
              ...(aversions !== undefined ? { aversions } : {}),
              ...(preferredArchetypes !== undefined ? { preferredArchetypes } : {}),
              ...(draftStyle !== undefined ? { draftStyle } : {}),
              ...(routeRiskStyle !== undefined ? { routeRiskStyle } : {}),
              ...(winArchetype !== undefined ? { winArchetype } : {}),
              ...(winningBuildUpdate ? { winningBuildUpdate } : {}),
              ...(winningBuildLossUpdate ? { winningBuildLossUpdate } : {}),
              ...(stapleSnapshot ? { stapleCards: stapleSnapshot.cards } : {}),
              runOutcome: record.report.outcome === 'victory' ? 'victory' : 'loss',
              runId,
            });
            if (updatedPs) {
              playstyleAudit.applied = true;
              playstyleAudit.revision = updatedPs.revision;
              if (winningBuildUpdate) {
                playstyleAudit.winningBuildAction = winningBuildUpdate.action;
              }
              if (winningBuildLossUpdate) {
                playstyleAudit.winningBuildLossApplied = true;
              }
            } else {
              playstyleAudit.skippedReason = 'upsert_returned_null';
            }
          } catch {
            playstyleAudit.skippedReason = 'upsert_error';
          }
        }
      }
    }

    // 即使本次不更新牌风文案（如第 1/2 幕败局或已人工锁定），仍独立记账真实胜负，防止战绩失真。
    if (!playstyleAudit.applied && record.report.character
      && (record.report.outcome === 'victory' || record.report.outcome === 'loss')) {
      try {
        this.store.recordPlaystyleRunOutcome(
          record.report.character,
          record.report.outcome === 'victory' ? 'victory' : 'loss',
          runId,
        );
      } catch {
        // 战绩记账失败不阻塞复盘落库
      }
    }

    const reviewSnapshot = {
      version: 2,
      strategyCount: lessons.length,
      lessons,
      experienceChecks: experienceChecksCount,
      practiceReviews: practiceUpdates.length,
      issueReviews: issueUpdates.length,
      playbookVerdicts: playbookVerdicts.length,
      playstyleUpdate: playstyleAudit,
    };

    this.store.saveRunReviewResult({
      runId,
      reviewSnapshot,
      practiceUpdates,
      issueUpdates,
      experiences: experienceWrites,
    });

    if (playbookVerdicts.length) {
      try {
        this.store.applyPlaybookVerdicts(runId, playbookVerdicts);
      } catch { /* 活手册核验写入失败不影响主复盘结果 */ }
    }

    const candidateOps = parsePlaybookOps(parsed.playbook_ops, { sourceKind: 'self', validRuleIds })
      .filter(op => !(op.op === 'add' && (op.scopeKind !== 'entity' || isShallowSts2Lesson(op.ruleText))))
      .filter(op => !((op.op === 'add' || op.op === 'update') && isRunSnapshotSts2Rule(op.ruleText)));

    const parsedOps: typeof candidateOps = [];
    for (const op of candidateOps) {
      if (op.op !== 'add') {
        parsedOps.push(op);
        continue;
      }
      if (!this.knowledge) {
        parsedOps.push(op);
        continue;
      }
      const verification = await verifySts2ClaimAgainstSource({
        claim: `${op.ruleText} ${op.rationale ?? ''}`.trim(),
        entityHint: op.scopeKey,
        knowledge: this.knowledge,
        completer: this.completer,
        signal,
      });
      if (verification.verdict === 'verified') {
        parsedOps.push(op);
      }
    }

    if (parsedOps.length) {
      try {
        this.store.applyPlaybookOps(parsedOps, {
          runId,
          defaultCharacter: record.report.character,
          defaultRunMode: record.report.runMode,
        });
      } catch { /* 活手册写入失败不影响主复盘结果 */ }
    }

    return {
      reviewed: true,
      strategyCount: lessons.length,
      lessons,
    };
  }
}
