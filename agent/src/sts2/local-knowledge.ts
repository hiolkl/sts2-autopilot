/**
 * STS2 本地知识与源码检索服务：接管 `sts2_knowledge`、`sts2_source_code` 与零模型开销 `match`。
 * 读取部署知识目录中的版本化索引（`sts2_source_index.json`、`sts2_build_index.json`、
 * `sts2WorkshopModFaqs.json`、`sts2_verified_findings.json`）与本地反编译 `.cs` 源码目录。
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readTextFile } from '../compat/util.ts';
import {
  executeLocalSourceCodeAction,
  renderSourceCodeResult,
  type Sts2SourceCodeActionArgs,
} from './local-source-code.ts';
import {
  Sts2FindingSedimenter,
  Sts2FindingsStore,
  type Sts2FindingSedimentOptions,
  type Sts2VerifiedFinding,
} from './local-findings.ts';
import { MECHANIC_NOTES_FILE, Sts2MechanicNotesStore, selectSts2MechanicNotes } from './mechanic-notes.ts';
import {
  STALE_STAT_CARDS_FILE,
  Sts2StaleStatCardsStore,
} from './stale-stat-cards.ts';
import {
  extractEnchantHookSemantics,
  renderEnchantHookSemantics,
  type EnchantHookSemantics,
} from './enchant-semantics.ts';
import { expandSts2BossMonsterIds } from './boss-briefs.ts';

/** 会产生可引用源码依据的动作；`list`/`grep` 只用于定位，不作为沉淀证据。 */
const SOURCE_EVIDENCE_ACTIONS = new Set<Sts2SourceCodeActionArgs['action']>(['read', 'read_method', 'outline', 'locate']);

/** 计算两个归一化字符串之间的 Levenshtein 编辑距离，用于错别字模糊兜底。 */
function levenshteinDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  let curr = new Array<number>(n + 1);
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[n]!;
}

export const STS2_SOURCE_KINDS: Record<string, string> = {
  cards: '卡牌',
  relics: '遗物',
  enchantments: '附魔',
  potions: '药水',
  powers: '状态',
  events: '事件',
  monsters: '怪物',
  characters: '角色',
  orbs: '充能球',
  afflictions: '负面附魔',
  interactions: '交互动作',
  badges: '结算徽章',
  achievements: '平台成就',
  card_keywords: '卡牌关键词',
  static_hover_tips: '机制说明',
  acts: '章节遭遇',
};

export interface Sts2EnchantHookInfo {
  id: string;
  title: string;
  semantics: EnchantHookSemantics;
}

export interface Sts2SourceEntry {
  id: string;
  title: string;
  kind: string;
  aliases: string[];
  content: string;
  source_paths?: string[];
  /** 附魔条目的伤害钩子语义；由 `scripts/enrich-sts2-enchant-semantics.ts` 写入。 */
  hook_semantics?: EnchantHookSemantics;
  related_mechanics?: Array<{ id?: string; kind?: string; title?: string; via?: string; depth?: number }>;
  facts?: {
    type?: string;
    rarity?: string;
    pool_ids?: string[];
    base?: { text?: string };
    upgraded?: { text?: string };
    monster?: {
      hp?: { min?: number; max?: number };
      encounters?: unknown[];
      action_order?: unknown;
      gaps?: unknown[];
    };
  };
}

/** 反查结果：源码中直接引用某条目的另一个条目。 */
interface Sts2SourceReferrer {
  id: string;
  title: string;
  kind: string;
}

interface Sts2SourceCorpus {
  provider: 'sts2_source';
  schema_version: number;
  imported_at?: string;
  source: {
    version: string;
    commit: string;
    source_dir: string;
    game_dir?: string;
    pck?: { size: number; mtime_ms: number };
    files?: Record<string, { size: number; mtime_ms: number; sha256: string }>;
  };
  entries: Sts2SourceEntry[];
  support?: Record<string, { source_path: string; base_type?: string; methods: Record<string, string[]> }>;
}

export type Sts2CommunityScene = 'card_reward' | 'shop' | 'card_upgrade';

export type Sts2CommunitySignal = 'strong' | 'dilution_risk';

export interface Sts2CommunitySlice {
  rate: number;
  act_wr_delta?: number;
  run_wr_delta?: number;
  samples: number;
  state: 'ok' | 'low' | 'insufficient';
  /** 基于同职业同幕同场景大样本（>=300）内部百分位的两头轻量锚点：中间档位与低样本留空。 */
  signal?: Sts2CommunitySignal;
  /**
   * 跨职业牌标记：该牌属于其他职业卡池（值为其本职业池键，如 `regent`），
   * 统计来自本职业构筑，当前职业可能缺少其专属机制（如星星/铸造），只能作弱参考。
   * 无色与事件牌池跨职业通用，不标此字段。
   */
  cross_class_from?: string;
}

export interface Sts2CommunityRelicStats extends Sts2CommunitySlice {
  pool: 'regular' | 'ancient';
}

export interface Sts2SpireCodexRelicSlice {
  win_rate: number;
  picks: number;
  /**
   * 同 cohort 条件基线：`win_rate - baseline` 必须等于 `lift`。
   * 遗物胜率只统计走到该遗物决策点的局，不能拿全量胜率（如 solo_dread 17.1）直接相减。
   */
  baseline: number;
  /** 同 cohort 配对差值（快照原值）：正负才是这件遗物真正带来的增量。 */
  lift?: number;
}

export interface Sts2SpireCodexRelicStats {
  character?: string;
  character_a10?: Sts2SpireCodexRelicSlice;
  solo_a10?: Sts2SpireCodexRelicSlice;
  solo_dread?: Sts2SpireCodexRelicSlice;
}

export interface Sts2SpireCodexEventOptionStats {
  share: number;
  win_rate: number;
  lift?: number;
  samples: number;
  /** 恐惧局请求但 dread 切片样本不足被省略时，顶层数值实际来自 solo_a10。 */
  primary_basis?: 'solo_a10';
  dread?: {
    share: number;
    win_rate: number;
    lift?: number;
    samples: number;
  };
}

interface Sts2SpireCodexRawRelicSlice {
  win_rate: number;
  picks: number;
  lift?: number;
}

interface Sts2SpireCodexRelicsPack {
  provider: 'sts2_spirecodex_relics';
  schema_version: number;
  baselines?: {
    solo_a10?: { win_rate?: number; total_runs?: number };
    solo_dread?: { win_rate?: number; total_runs?: number };
    characters_a10?: Record<string, { win_rate?: number; total_runs?: number }>;
  };
  relics: Record<string, {
    solo_a10?: Sts2SpireCodexRawRelicSlice;
    solo_dread?: Sts2SpireCodexRawRelicSlice;
    by_character_a10?: Record<string, Sts2SpireCodexRawRelicSlice>;
  }>;
}

interface Sts2SpireCodexRawEventSlice {
  share: number;
  win_rate: number;
  samples: number;
  lift?: number;
}

interface Sts2SpireCodexEventsPack {
  provider: 'sts2_spirecodex_events';
  schema_version: number;
  events: Record<string, Record<string, {
    solo_a10?: Sts2SpireCodexRawEventSlice;
    solo_dread?: Sts2SpireCodexRawEventSlice;
  }>>;
}

interface Sts2UntappedRelicEntry {
  slug?: string;
  name?: string;
  pool: 'regular' | 'ancient';
  act1?: Sts2UntappedRawSlice;
  act2?: Sts2UntappedRawSlice;
  act3?: Sts2UntappedRawSlice;
}

interface Sts2UntappedRelicsPack {
  provider: 'sts2_untapped_relics';
  schema_version: number;
  game_version?: string;
  relics: Record<string, Sts2UntappedRelicEntry>;
}

interface Sts2UntappedRawSlice {
  rate?: number;
  act_wr_delta?: number;
  run_wr_delta?: number;
  samples?: number;
  state?: 'ok' | 'low' | 'insufficient';
}

interface Sts2UntappedActStats {
  pick?: Sts2UntappedRawSlice;
  buy?: Sts2UntappedRawSlice;
  smith?: Sts2UntappedRawSlice;
  pick_plus?: Sts2UntappedRawSlice;
  buy_plus?: Sts2UntappedRawSlice;
}

interface Sts2UntappedCardEntry {
  slug?: string;
  act1?: Sts2UntappedActStats;
  act2?: Sts2UntappedActStats;
  act3?: Sts2UntappedActStats;
}

interface Sts2UntappedCardsPack {
  provider: 'sts2_untapped_cards';
  schema_version: number;
  game_version?: string;
  characters: Record<string, Record<string, Sts2UntappedCardEntry>>;
}

export interface Sts2BuildEntityRef {
  id?: string;
  kind?: string;
  name: string;
}

export interface Sts2BuildModule {
  id: string;
  character: string;
  name: string;
  type?: string;
  core?: Sts2BuildEntityRef[];
  supports?: Sts2BuildEntityRef[];
  directional_relics?: Sts2BuildEntityRef[];
  reasons?: string[];
  limitations?: string;
  strategy_parameters?: {
    weights?: number[];
    directional_relics?: string[];
  };
}

interface Sts2BuildPack {
  provider: 'sts2_build';
  schema_version: number;
  source_version: string;
  source_commit: string;
  modules: Sts2BuildModule[];
}

const BUILD_CHARACTER_ALIASES: Readonly<Record<string, string>> = {
  ironclad: 'ironclad',
  铁甲战士: 'ironclad',
  铁甲: 'ironclad',
  silent: 'silent',
  静默猎手: 'silent',
  猎手: 'silent',
  defect: 'defect',
  故障机器人: 'defect',
  机器人: 'defect',
  regent: 'regent',
  储君: 'regent',
  necrobinder: 'necrobinder',
  亡灵契约师: 'necrobinder',
  亡灵: 'necrobinder',
  fool: 'fool',
  愚者: 'fool',
};

/** 将中英文/带前缀的职业名归一化为构筑索引使用的标准键（如 ironclad、fool）。 */
export function normalizeBuildCharacterKey(raw?: string): string {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '';
  const stripped = (trimmed.includes('.') ? trimmed.slice(trimmed.lastIndexOf('.') + 1) : trimmed)
    .replace(/^THE[\s_]+/iu, '')
    .replace(/\s+/gu, '_')
    .trim();
  const lower = stripped.toLowerCase();
  return BUILD_CHARACTER_ALIASES[stripped] ?? BUILD_CHARACTER_ALIASES[lower] ?? lower;
}

interface Sts2FaqPack {
  provider: 'sts2_workshop_mod_faqs' | 'sts2_workshop_faq';
  source_checked_at: string;
  game_facts?: Array<{ id: string; title: string; content: string; source: string; match_any: string[] }>;
  mods: Array<{
    id: string;
    name: string;
    aliases: string[];
    topic_aliases?: string[];
    topic_question_signals?: string[];
    source_url: string;
    overview: string;
    entries: Array<{ title: string; content: string; match_any: string[]; source_urls?: string[] }>;
  }>;
}

export interface Sts2LocalKnowledgeOptions {
  knowledgeDir: string;
  sourceCodeDir?: string;
  verifyGameVersion?: boolean;
  /** 已验证机制沉淀；不提供时只读历史条目，不产生新的沉淀。 */
  findings?: Omit<Sts2FindingSedimentOptions, 'store'>;
}

export interface Sts2KnowledgeQueryArgs {
  query: string;
  provider?: 'sts2' | 'faq' | 'build';
  kind?: string;
  depth?: 'summary' | 'implementation' | 'flow';
  limit?: number;
  /** 群友发来截图：放宽视觉症状条目的召回门槛。 */
  hasImage?: boolean;
}

export interface Sts2KnowledgeQueryResponse {
  query: string;
  status: 'matched' | 'candidate' | 'not_found';
  results: Array<Record<string, unknown>>;
  text: string;
}

const sha256 = (value: Buffer | string): string => createHash('sha256').update(value).digest('hex');
const normalizeQuery = (value: string): string =>
  value.normalize('NFKC').toLowerCase().replace(/[\s「」《》“”"。！!]/gu, '');
const normalizeFaqText = (value: string): string =>
  value.normalize('NFKC').toLowerCase().replace(/[^\p{Script=Han}\p{L}\p{N}]+/gu, ' ').replace(/\s+/gu, ' ').trim();
/** 中文按二元组、西文按整词切分，供 FAQ 词面重叠打分使用。 */
const faqTokens = (value: string): string[] => {
  const tokens = new Set<string>();
  for (const run of value.match(/[\p{Script=Han}]+|[a-z0-9]+/gu) ?? []) {
    if (/^[\p{Script=Han}]+$/u.test(run)) {
      if (run.length === 1) tokens.add(run);
      for (let i = 0; i < run.length - 1; i++) tokens.add(run.slice(i, i + 2));
    } else if (run.length >= 2) {
      tokens.add(run);
    }
  }
  return [...tokens];
};

/** 具体症状：只有问句里真的出现才给分，避免近义词堆得多的条目在任意排障问句下白拿分。 */
const FAQ_SPECIFIC_SYMPTOMS = ['黑屏', '白屏', '小框'];

/** 通用症状：只说「看不到/不显示」时，用来把排障条目托到前面。 */
const FAQ_GENERIC_SYMPTOMS = [
  '看不到', '看不见', '看不了', '不显示', '没显示', '没有显示', '显示不出来',
  '消失', '没了', '没反应', '不出来',
];

/** 显隐操作词：界面整个不见时，先要的是「按 P / 中键」这类条目，而不是某个具体预览缺项。 */
const FAQ_HIDE_SIGNALS = ['按钮', '图标', '小框', '按p', 'p键', '中键', '隐藏'];

/** 均衡召回说明提问没指明模组：让模型先反问，而不是把两个模组的步骤全铺开。 */
const FAQ_MOD_AMBIGUOUS_HINT = '【排障提示：当前提问未明确指明是哪个模组。如果结合截图和上下文仍无法确定，请用自然简短的一句话反问对方确认具体模组或补充截图/日志（最多顺手提 1 个最常见快查），不要把多个模组的排查步骤全盘列出来。】';

interface FaqHit { id: string; title: string; content: string; score: number; modId?: string }

/**
 * 未点名模组时按模组轮询取前 N。同类症状在两个模组里都有条目，
 * 按总分截断会让关键词更多的那一个占满槽位，另一个模组的排查条目被挤掉。
 */
function selectFaqHits(hits: readonly FaqHit[], limit: number, balanceByMod: boolean): { hits: FaqHit[]; balanced: boolean } {
  const ranked = [...hits].sort((left, right) => right.score - left.score);
  if (!balanceByMod) return { hits: ranked.slice(0, limit), balanced: false };
  const lanes = new Map<string, FaqHit[]>();
  for (const hit of ranked) {
    const key = hit.modId ?? '';
    lanes.set(key, [...(lanes.get(key) ?? []), hit]);
  }
  if (lanes.size < 2) return { hits: ranked.slice(0, limit), balanced: false };
  const ordered = [...lanes.values()].sort((left, right) => right[0].score - left[0].score);
  const chosen: FaqHit[] = [];
  for (let rank = 0; chosen.length < limit; rank++) {
    let picked = false;
    for (const lane of ordered) {
      const hit = lane[rank];
      if (!hit) continue;
      chosen.push(hit);
      picked = true;
      if (chosen.length >= limit) break;
    }
    if (!picked) break;
  }
  return { hits: chosen, balanced: true };
}

function resolveKnowledgeSnapshot(dataPath: string): { dataPath: string; manifestPath: string; snapshot?: string } {
  const pointer = `${dataPath}.active.json`;
  if (!existsSync(pointer)) return { dataPath, manifestPath: `${dataPath}.manifest.json` };
  const parsed = JSON.parse(readTextFile(pointer)) as { snapshot?: string };
  if (typeof parsed.snapshot !== 'string' || !/^[a-f0-9]{64}$/u.test(parsed.snapshot)) {
    throw new Error('无效的知识快照指针');
  }
  const dir = path.join(`${dataPath}.snapshots`, parsed.snapshot);
  return {
    dataPath: path.join(dir, 'index.json'),
    manifestPath: path.join(dir, 'manifest.json'),
    snapshot: parsed.snapshot,
  };
}

function pairStamp(pair: { dataPath: string; manifestPath: string; snapshot?: string }): string {
  const a = statSync(pair.dataPath);
  const b = statSync(pair.manifestPath);
  return `${pair.snapshot || pair.dataPath}:${a.size}:${a.mtimeMs}:${b.size}:${b.mtimeMs}`;
}

function summarizeSourceEntry(content: string): string {
  let out = content.split(/\n\n(?:效果源码（|实现源码：|关联交互「)/u)[0];
  for (const pattern of [
    /^游戏版本：[^\n]*\n+/mu,
    /^通常所属牌池：[^\n]*\n+/mu,
    /^关键词的升级变化、生成范围和触发条件以源码为准[^\n]*\n*/mu,
  ]) {
    out = out.replace(pattern, '');
  }
  return out.replace(/\n{3,}/gu, '\n\n').trim();
}

const VISUAL_BOILERPLATE_METHODS = [
  'GenerateAnimator', 'SetupSkins', 'LoadVfx', 'CreateVfx',
  'DefineDialogue', 'InitialPortrait', 'CreateInitialPortrait',
  'GetPortraitPath', 'SetupNode',
  'IncrementBuildUpAnimationTrack', 'StopAmbientSfx', 'BeforeRemovedFromRoom',
  'ShouldShowMoveInBestiary', 'GenerateBestiaryMoveList',
] as const;

const COMMON_GENERIC_MONSTER_POWERS = new Set([
  'STRENGTH_POWER', 'WEAK_POWER', 'VULNERABLE_POWER', 'FRAIL_POWER',
  'DEXTERITY_POWER', 'ARTIFACT_POWER', 'PLATING_POWER', 'RITUAL_POWER',
  'THORNS_POWER', 'METALLICIZE_POWER', 'REGEN_POWER',
]);

/** 在跳过 C# 字符串与注释的前提下查找从左花括号起配对的右花括号下标；失败返回 -1。 */
function findMatchingBraceEnd(code: string, openBraceIdx: number): number {
  let depth = 1;
  let i = openBraceIdx + 1;
  while (i < code.length && depth > 0) {
    const ch = code[i];
    if (ch === '/' && code[i + 1] === '/') {
      const nl = code.indexOf('\n', i + 2);
      i = nl >= 0 ? nl + 1 : code.length;
      continue;
    }
    if (ch === '/' && code[i + 1] === '*') {
      const end = code.indexOf('*/', i + 2);
      i = end >= 0 ? end + 2 : code.length;
      continue;
    }
    if (ch === '@' && code[i + 1] === '"') {
      i += 2;
      while (i < code.length) {
        if (code[i] === '"' && code[i + 1] === '"') { i += 2; continue; }
        if (code[i] === '"') { i += 1; break; }
        i += 1;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      while (i < code.length) {
        if (code[i] === '\\') { i += 2; continue; }
        if (code[i] === quote) { i += 1; break; }
        i += 1;
      }
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') depth -= 1;
    i += 1;
  }
  return depth === 0 ? i : -1;
}

/** 安全剥离纯界面提示/资源路径属性（支持 `=> ...;` 表达式体与 `{ ... }` 块体）。 */
function stripCSharpPropertyBoilerplate(code: string, names: readonly string[]): string {
  const re = new RegExp(
    `[ \\t]*(?:public|protected|private|internal)\\s+override\\s+[^{;=\\n]+\\b(?:${names.join('|')})\\b\\s*(?:=>|\\{)`,
    'gu',
  );
  let out = code;
  let match: RegExpExecArray | null;
  while ((match = re.exec(out)) !== null) {
    const start = match.index;
    const token = match[0];
    if (token.endsWith('{')) {
      const end = findMatchingBraceEnd(out, start + token.length - 1);
      if (end < 0) break;
      out = `${out.slice(0, start)}${out.slice(end)}`;
      re.lastIndex = start;
      continue;
    }
    // 表达式体 `=> ...;`：追踪大括号与圆括号深度，直到顶层分号结束
    let i = start + token.length;
    let braceDepth = 0;
    let parenDepth = 0;
    let foundEnd = -1;
    while (i < out.length) {
      const ch = out[i];
      if (ch === '"' || ch === '\'') {
        const quote = ch;
        i += 1;
        while (i < out.length) {
          if (out[i] === '\\') { i += 2; continue; }
          if (out[i] === quote) { i += 1; break; }
          i += 1;
        }
        continue;
      }
      if (ch === '{') braceDepth += 1;
      else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
      else if (ch === '(') parenDepth += 1;
      else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
      else if (ch === ';' && braceDepth === 0 && parenDepth === 0) {
        foundEnd = i + 1;
        break;
      }
      i += 1;
    }
    if (foundEnd < 0) break;
    out = `${out.slice(0, start)}${out.slice(foundEnd)}`;
    re.lastIndex = start;
  }
  return out;
}

/** 剥离纯动画/皮肤/对话/立绘/音画/AssertMutable 样板并压缩反编译 C# 冗余前缀，保留完整机制与分支逻辑。 */
export function compactSts2CSharpSource(raw: string): string {
  let code = String(raw ?? '').replace(/\r\n/gu, '\n');
  // 去掉反编译的纯字段包装属性（get { return _x; } set { AssertMutable(); _x = value; }）
  code = code.replace(
    /[ \t]*(?:public|protected|private|internal)\s+[\w<>?[\]]+\s+\w+\s*\{\s*get\s*\{\s*return\s+_\w+;\s*\}\s*set\s*\{\s*AssertMutable\(\);\s*_\w+\s*=\s*value;\s*\}\s*\}/gu,
    '',
  );
  code = stripCSharpPropertyBoilerplate(code, ['ExtraHoverTips', 'AssetPaths']);
  for (const methodName of VISUAL_BOILERPLATE_METHODS) {
    const re = new RegExp(
      `[ \\t]*(?:public|protected|private|internal)[^{;]*\\b${methodName}\\s*\\([^)]*\\)\\s*\\{`,
      'gu',
    );
    let match: RegExpExecArray | null;
    while ((match = re.exec(code)) !== null) {
      const end = findMatchingBraceEnd(code, match.index + match[0].length - 1);
      if (end < 0) break;
      code = `${code.slice(0, match.index)}${code.slice(end)}`;
      re.lastIndex = match.index;
    }
  }
  return code
    .replace(/global::_003C_003Ez__ReadOnly(?:SingleElementList|Array)<([^>]+)>/gu, 'List<$1>')
    .replace(/MegaCrit\.Sts2\.Core\.Models\./gu, '')
    .replace(/\.(?:WithAttackerAnim|WithAttackerFx|WithHitFx|WithWaitBeforeHit)\([^)]*\)/gu, '')
    .split('\n')
    .filter(line => {
      const t = line.trim().replace(/^L\d+:\s*/u, '');
      if (!t) return false;
      if (/^private const (?:string|int) _.*(?:Sfx|Trigger|TrackName|Bgm|Anim|Vfx)/iu.test(t)) return false;
      if (/^(?:SfxCmd\.|VfxCmd\.|TalkCmd\.|NRunMusicController\.|IncrementBuildUpAnimationTrack\(|StopAmbientSfx\(|await CreatureCmd\.TriggerAnim\(|await Cmd\.(?:Wait|CustomScaledWait)\(|Flash\(\);$)/u.test(t)) return false;
      if (/^(?:public|protected)\s+override\s+(?:DamageSfxType|RelicRarity\s+Rarity|PowerType\s+Type|PowerStackType\s+StackType|float\s+DeathAnimLengthOverride|bool\s+HasDeathSfx|bool\s+ShouldFadeAfterDeath|string\s+DeathSfx|string\s+AttackSfx|string\s+HurtSfx)\b/u.test(t)) return false;
      return true;
    })
    .map(line => line.replace(/^[ \t]+/u, indent => {
      const spaces = indent.replace(/\t/gu, '  ').length;
      return ' '.repeat(Math.min(4, Math.ceil(spaces / 2)));
    }))
    .join('\n')
    .replace(/\n[ \t]*\{/gu, ' {')
    .trim();
}

/** 识别遗物主源码中直接覆写的逐段伤害/格挡与手牌自选钩子，避免按牌面文案低估多段收益或误判随机。 */
function annotateRelicDirectHookContracts(primarySource: string): string | undefined {
  const lines: string[] = [];
  if (/\boverride\s+decimal\s+ModifyDamageAdditive\b/u.test(primarySource)) {
    lines.push('直接覆写 ModifyDamageAdditive：每次伤害计算逐段加算，多段攻击逐段生效（非整牌只加一次）。');
  }
  if (/\boverride\s+decimal\s+ModifyDamageMultiplicative\b/u.test(primarySource)
    && /\bIsPoweredAttack\b/u.test(primarySource)) {
    lines.push('直接覆写 ModifyDamageMultiplicative：每次攻击伤害计算逐段乘算（多段攻击逐段生效）。');
  }
  if (/\boverride\s+decimal\s+ModifyBlock(?:Additive|Multiplicative)\b/u.test(primarySource)) {
    lines.push('直接覆写 ModifyBlock：每次格挡计算逐段生效（多段/分回合格挡逐段触发）。');
  }
  if (/\bCardSelectCmd\.FromHand\b/u.test(primarySource)) {
    lines.push('调用 CardSelectCmd.FromHand：由玩家从手牌手动自选目标，并非随机。');
  }
  if (/GainBlock\([^)]*ValueProp\.Unpowered/u.test(primarySource)) {
    lines.push('通过 ValueProp.Unpowered 赋予格挡：不吃敏捷（如光滑石头/苦无）加成，也不受脆弱减益。');
  }
  if (/Damage\([^)]*ValueProp\.Unpowered/u.test(primarySource)) {
    lines.push('通过 ValueProp.Unpowered 造成非攻击伤害：不吃力量与易伤加成。');
  }
  if (/EnergyCost\.GetResolved\s*\(\s*\)/u.test(primarySource)) {
    lines.push('按战斗内实际结算费用（EnergyCost.GetResolved()）判定门槛：临时加费使低费牌抬至门槛以上同样触发（如预借时间使1费牌变2费），临时减费至低于门槛则不触发。');
  }
  return lines.length ? `【引擎契约】${lines.join(' ')}` : undefined;
}

function annotatePowerDirectHookContracts(primarySource: string, cardSource?: string): string | undefined {
  const lines: string[] = [];
  const inheritsPoweredBlockFromCard = Boolean(
    cardSource && /\b(?:CreatureCmd\.GainBlock|Hook\.ModifyBlock)\s*\(/u.test(cardSource),
  );
  if (/GainBlock\([^)]*ValueProp\.Unpowered/u.test(primarySource)) {
    if (inheritsPoweredBlockFromCard) {
      lines.push('卡牌打出当回合已先按卡牌格挡结算敏捷、脆弱、拉伸及翻倍等修饰，再把算完的实际格挡值继承到下回合通过 ValueProp.Unpowered 等量发放（两段格挡均吃打出当回合的敏捷/脆弱/翻倍，下回合发放本身不再二次结算）。');
    } else {
      lines.push('通过 ValueProp.Unpowered 赋予格挡：不吃敏捷（如光滑石头/苦无）加成，也不受脆弱减益。');
    }
  }
  if (/Damage\([^)]*ValueProp\.Unpowered/u.test(primarySource)) {
    lines.push('通过 ValueProp.Unpowered 造成非攻击伤害：不吃力量与易伤加成。');
  }
  if (/EnergyCost\.GetResolved\s*\(\s*\)/u.test(primarySource)) {
    lines.push('按战斗内实际结算费用（EnergyCost.GetResolved()）判定门槛：临时加费使低费牌抬至门槛以上同样触发（如预借时间使1费牌变2费），临时减费至低于门槛则不触发。');
  }
  return lines.length ? `【引擎契约】${lines.join(' ')}` : undefined;
}

/** 提取索引条目的主源码段（截断在首个「关联*：」附带段之前）并压缩视觉样板。 */
function extractEntryPrimarySource(content: string): string | undefined {
  const csIdx = content.search(/(?:效果源码（|实现源码：)/u);
  if (csIdx < 0) return undefined;
  const after = content.slice(csIdx);
  const nextRel = after.search(/\n\n关联[^\n]{1,120}：/u);
  const block = nextRel >= 0 ? after.slice(0, nextRel) : after;
  const compacted = compactSts2CSharpSource(block);
  return compacted || undefined;
}

/** 压缩 summary 里冗长的「关联机制摘要」JSON 数组，防止前部文案把效果源码挤出预算。 */
function compactRelatedSummaryInText(summary: string): string {
  return summary.replace(
    /(关联机制摘要[^\n]*：\n)(\[[^\n]*\])/u,
    (full, header: string, jsonText: string) => {
      try {
        const list = JSON.parse(jsonText) as Array<{ id?: string; title?: string; kind?: string }>;
        if (!Array.isArray(list) || !list.length) return full;
        const compact = list
          .map(item => `${item.title || item.id || '?'}(${item.id || '?'},${item.kind || '?'})`)
          .join('、');
        return `${header}${compact}`;
      } catch {
        return full;
      }
    },
  );
}

function projectImplementation(content: string, summary: string, maxChars: number): { content: string; omitted: string[] } {
  if (content.length <= maxChars) return { content, omitted: [] };
  const sections = content.split(/(?=\n\n(?:效果源码（|实现源码：|关联[^\n]{1,120}：[^\n]*\.cs))/u);
  const compactSummary = summary.length > 600 ? compactRelatedSummaryInText(summary) : summary;
  const chosen = [compactSummary];
  const omitted: string[] = [];
  let size = compactSummary.length;
  let includedSourceCount = 0;
  for (const section of sections.slice(1)) {
    const compacted = `\n\n${compactSts2CSharpSource(section.trim())}`;
    const candidate = size + section.length <= maxChars ? section : compacted;
    if (size + candidate.length <= maxChars) {
      chosen.push(candidate);
      size += candidate.length;
      includedSourceCount += 1;
    } else if (includedSourceCount === 0 && maxChars - size >= 600) {
      // 至少保证主源码块前段可见，不因单块超预算就彻底空白
      const room = maxChars - size - 24;
      chosen.push(`${candidate.slice(0, room)}\n…（已截断）`);
      size = maxChars;
      includedSourceCount += 1;
      omitted.push(section.trim().split('\n')[0]);
    } else {
      omitted.push(section.trim().split('\n')[0]);
    }
  }
  return { content: chosen.join('\n\n'), omitted };
}

function buildSourceFlowContext(corpus: Sts2SourceCorpus, entries: Sts2SourceEntry[], maxCharacters: number) {
  const support = corpus.support || {};
  const queue: Array<[string, string]> = [];
  const enqueueCalls = (code: string) => {
    for (const match of code.matchAll(/\b([A-Z]\w*)(?:\.Instance)?\.(\w+)(?:<[^>]+>)?\s*\(/gu)) {
      if (support[match[1]]) queue.push([match[1], match[2]]);
    }
  };
  const input = entries.map(e => e.content).join('\n');
  const hooks = [...new Set(
    [...input.matchAll(/\b(?:AfterPlayerTurnStart|AfterSideTurnStart|BeforeHandDraw)(?:Early|Late)?\s*\(/gu)]
      .map(m => m[0].replace(/\s*\($/u, '').replace(/(?:Early|Late)$/u, '')),
  )];
  if (hooks.length) {
    for (const [method, codes] of Object.entries(support.CombatManager?.methods || {})) {
      if (codes.some(code => code.includes('WaitForPauseOrCompletionWithoutAssigningTask(')
        || hooks.some(hook => code.includes(`Hook.${hook}(`)))) {
        queue.push(['CombatManager', method]);
      }
    }
    for (const hook of new Set([...hooks, 'BeforeHandDraw', 'AfterPlayerTurnStart', 'AfterSideTurnStart'])) {
      queue.push(['Hook', hook]);
    }
  }
  enqueueCalls(input);

  const seen = new Set<string>();
  const chunks: string[] = [];
  const paths: string[] = [];
  const missing: string[] = [];
  const expanded: string[] = [];
  let size = 0;

  while (queue.length) {
    const [owner, method] = queue.shift()!;
    const key = `${owner}.${method}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const item = support[owner];
    const codes = item?.methods[method];
    if (!codes) { missing.push(key); continue; }
    const code = codes.join('\n');
    if (chunks.length >= 18 || size + code.length > maxCharacters) {
      missing.push(key);
      continue;
    }
    size += code.length;
    expanded.push(key);
    chunks.push(`调用实现 ${key}：${item.source_path}\n${code}`);
    paths.push(item.source_path);
    enqueueCalls(code);
    for (const match of code.matchAll(/\b(\w+)\s*\(/gu)) {
      if (item.methods[match[1]] && match[1] !== method) queue.push([owner, match[1]]);
    }
  }

  return {
    content: '\n\n【源码调用链核对】仅将下面实际展开的代码作为依据。\n'
      + (chunks.length ? chunks.join('\n\n') : '当前索引未提供对应调用方实现。')
      + (missing.length ? `\n未展开的调用：${missing.join('、')}；可用类名.方法名单独查询。` : ''),
    paths: [...new Set(paths)],
    expanded,
    unexpanded: missing,
  };
}

function candidateBrief(content: string): string {
  const raw = content
    .replace(/^(?:游戏版本|通常所属牌池|类型|机制适用范围)[^\n]*\n+/gmu, '')
    .replace(/\s+/gu, ' ')
    .trim();
  return raw.length > 50 ? `${raw.slice(0, 49)}…` : raw;
}

const RARITY_GROUP_ORDER: Array<[string, string]> = [
  ['Basic', '基础'],
  ['Common', '普通'],
  ['Uncommon', '罕见'],
  ['Rare', '稀有'],
];

/** 为角色条目汇总同版本索引中已实装的所属牌池卡牌，避免风味文案“制作中”被误判为无卡池。 */
function buildCharacterPoolSummary(corpus: Sts2SourceCorpus, characterId: string, characterTitle: string): string {
  const cards = corpus.entries.filter(entry => entry.kind === 'cards' && entry.facts?.pool_ids?.includes(characterId));
  if (!cards.length) return '';

  const grouped = new Map<string, string[]>();
  for (const card of cards) {
    const rarity = card.facts?.rarity || 'Other';
    const list = grouped.get(rarity);
    if (list) list.push(card.title);
    else grouped.set(rarity, [card.title]);
  }

  const lines: string[] = [
    `【所属牌池（${characterTitle}）】共 ${cards.length} 张已实装卡牌（注：角色本地化字段中的“制作中”仅指风味文案未补全，不代表卡池未实装）：`,
  ];
  const seen = new Set<string>();
  for (const [key, label] of RARITY_GROUP_ORDER) {
    const names = grouped.get(key);
    if (!names?.length) continue;
    seen.add(key);
    lines.push(`- ${label}（${names.length}）：${names.join('、')}`);
  }
  const otherNames = [...grouped.entries()]
    .filter(([key]) => !seen.has(key))
    .flatMap(([, names]) => names);
  if (otherNames.length) {
    lines.push(`- 其他（${otherNames.length}）：${otherNames.join('、')}`);
  }
  return lines.join('\n');
}

/** 索引卡牌页的两段牌面：基础牌面与升级一次后的牌面。 */
export interface Sts2CardPagePreview {
  base: { cost?: string; keywords: string[]; text: string };
  upgraded: { cost?: string; keywords: string[]; text: string };
}

/** 索引卡牌页的基础/可选升级牌面（含不可升级的衍生牌、状态牌与诅咒牌）。 */
export interface Sts2CardBasePreview {
  id: string;
  title: string;
  base: { cost?: string; keywords: string[]; text: string };
  upgraded?: { cost?: string; keywords: string[]; text: string };
}

function parseCardPageBlock(block: string): { cost?: string; keywords: string[]; text: string } | undefined {
  const [header = '', ...rest] = block.split('\n');
  const cost = header.match(/费用\s*([^\s；;，,]+)/u)?.[1];
  const keywordRaw = header.match(/关键词[：:]\s*([^；;\n]*)/u)?.[1] ?? '';
  const keywords = keywordRaw.split(/[、,，]/u).map(s => s.trim()).filter(s => s && s !== '无');
  const text = rest.join(' ').trim();
  if (!cost && !keywords.length && !text) return undefined;
  return { ...(cost ? { cost } : {}), keywords, text };
}

function parseSts2CardBlocks(content: string): {
  base?: Sts2CardPagePreview['base'];
  upgraded?: Sts2CardPagePreview['upgraded'];
} {
  let base: Sts2CardPagePreview['base'] | undefined;
  let upgraded: Sts2CardPagePreview['upgraded'] | undefined;
  for (const block of content.split(/\n{2,}/u)) {
    const firstLine = block.split('\n')[0] ?? '';
    if (firstLine.startsWith('基础牌面')) base = parseCardPageBlock(block);
    else if (firstLine.startsWith('升级一次后的牌面')) upgraded = parseCardPageBlock(block);
  }
  return { base, upgraded };
}

const CARD_UPGRADE_VAR_LABELS: ReadonlyArray<{
  prop: string;
  ctor: string;
  label: string;
}> = [
  { prop: 'CalculationBase', ctor: 'CalculationBaseVar', label: '基础值' },
  { prop: 'CalculationExtra', ctor: 'CalculationExtraVar', label: '每项倍率' },
  { prop: 'ExtraDamage', ctor: 'ExtraDamageVar', label: '额外伤害' },
  { prop: 'Damage', ctor: 'DamageVar', label: '伤害' },
  { prop: 'Block', ctor: 'BlockVar', label: '格挡' },
  { prop: 'Summon', ctor: 'SummonVar', label: '召唤' },
  { prop: 'Cards', ctor: 'CardsVar', label: '抽牌' },
  { prop: 'Stars', ctor: 'StarsVar', label: '辉星' },
];

/** 从主卡牌源码的 CanonicalVars 与 OnUpgrade() 解析动态模板牌的升级数值/费用/关键词增量。 */
export function extractCardSourceUpgradeSummary(content: string): string | undefined {
  const mainSrc = extractEntryPrimarySource(content);
  if (!mainSrc) return undefined;
  const onUpgMatch = mainSrc.match(/\bvoid\s+OnUpgrade\s*\([^)]*\)\s*\{/u);
  if (!onUpgMatch || onUpgMatch.index === undefined) return undefined;
  const bodyEnd = findMatchingBraceEnd(mainSrc, onUpgMatch.index + onUpgMatch[0].length - 1);
  if (bodyEnd < 0) return undefined;
  const body = mainSrc.slice(onUpgMatch.index + onUpgMatch[0].length, bodyEnd - 1);

  const items: string[] = [];
  const seen = new Set<string>();
  const addItem = (item: string) => {
    if (!seen.has(item)) {
      seen.add(item);
      items.push(item);
    }
  };

  for (const { prop, ctor, label } of CARD_UPGRADE_VAR_LABELS) {
    const upgRe = new RegExp(`DynamicVars\\.${prop}\\.UpgradeValueBy\\(\\s*(-?\\d+(?:\\.\\d+)?)m?\\s*\\)`, 'gu');
    for (const m of body.matchAll(upgRe)) {
      const delta = Number(m[1]);
      if (!Number.isFinite(delta) || delta === 0) continue;
      const baseMatch = mainSrc.match(new RegExp(`new\\s+${ctor}\\(\\s*(-?\\d+(?:\\.\\d+)?)m?\\s*[,)]`, 'u'));
      const baseVal = baseMatch ? Number(baseMatch[1]) : undefined;
      if (baseVal !== undefined && Number.isFinite(baseVal)) {
        addItem(`${label} ${baseVal}→${baseVal + delta}`);
      } else {
        addItem(`${label} ${delta > 0 ? `+${delta}` : delta}`);
      }
    }
  }

  for (const m of body.matchAll(/DynamicVars\["([^"]+)"\]\.UpgradeValueBy\(\s*(-?\d+(?:\.\d+)?)m?\s*\)/gu)) {
    const key = m[1];
    const delta = Number(m[2]);
    if (!Number.isFinite(delta) || delta === 0) continue;
    const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    const baseMatch = mainSrc.match(new RegExp(`new\\s+\\w*Var\\(\\s*"${escapedKey}"\\s*,\\s*(-?\\d+(?:\\.\\d+)?)m?`, 'u'))
      ?? mainSrc.match(new RegExp(`new\\s+PowerVar<\\s*${escapedKey}\\s*>\\(\\s*(-?\\d+(?:\\.\\d+)?)m?`, 'u'));
    const baseVal = baseMatch ? Number(baseMatch[1]) : undefined;
    if (baseVal !== undefined && Number.isFinite(baseVal)) {
      addItem(`${key} ${baseVal}→${baseVal + delta}`);
    } else {
      addItem(`${key} ${delta > 0 ? `+${delta}` : delta}`);
    }
  }

  for (const m of body.matchAll(/EnergyCost\.UpgradeBy\(\s*(-?\d+)\s*\)/gu)) {
    const delta = Number(m[1]);
    if (Number.isFinite(delta) && delta !== 0) {
      addItem(`费用 ${delta > 0 ? `+${delta}` : delta}`);
    }
  }

  for (const m of body.matchAll(/AddKeyword\(\s*CardKeyword\.(\w+)\s*\)/gu)) {
    addItem(`+关键词 ${m[1]}`);
  }
  for (const m of body.matchAll(/RemoveKeyword\(\s*CardKeyword\.(\w+)\s*\)/gu)) {
    addItem(`-关键词 ${m[1]}`);
  }

  return items.length ? items.join('、') : undefined;
}

/** 解析索引卡牌页：只认「基础牌面」「升级一次后的牌面」两段，缺任一段都不算可用。 */
export function parseSts2CardPage(content: string): Sts2CardPagePreview | undefined {
  const { base, upgraded } = parseSts2CardBlocks(content);
  if (!base || !upgraded) return undefined;
  if (base.text === upgraded.text && /\{[^}]+\}/u.test(base.text)) {
    const summary = extractCardSourceUpgradeSummary(content);
    if (summary) {
      return {
        base,
        upgraded: {
          ...upgraded,
          text: `${upgraded.text}（源码升级增量：${summary}）`,
        },
      };
    }
  }
  return { base, upgraded };
}

export class Sts2LocalKnowledge {
  private readonly knowledgeDir: string;
  private readonly explicitSourceCodeDir: string;
  private readonly verifyGameVersion: boolean;

  private sourceCorpus: Sts2SourceCorpus | null = null;
  private sourceStamp = '';
  private referrers: Map<string, Sts2SourceReferrer[]> | null = null;
  private referrerStamp = '';
  private relicNameIndex: Map<string, string> | null = null;
  private relicNameIndexStamp = '';
  private buildPack: Sts2BuildPack | null = null;
  private buildStamp = '';
  private untappedPack: Sts2UntappedCardsPack | null = null;
  private untappedStamp = '';
  private untappedPercentiles = new Map<string, { rate_pct?: number; act_wr_pct?: number; run_wr_pct?: number }>();
  private untappedRelicsPack: Sts2UntappedRelicsPack | null = null;
  private untappedRelicsStamp = '';
  private spireCodexRelicsPack: Sts2SpireCodexRelicsPack | null = null;
  private spireCodexRelicsStamp = '';
  private spireCodexRelicLiftOffsets: {
    stamp: string;
    solo_dread: number;
    by_character_a10: Record<string, number>;
  } | null = null;
  private spireCodexEventsPack: Sts2SpireCodexEventsPack | null = null;
  private spireCodexEventsStamp = '';
  private spireCodexEventDreadTotal: { stamp: string; count: number } | null = null;
  private faqPack: Sts2FaqPack | null = null;
  private faqStamp = '';
  private wikiPagesCache: { stamp: string; pages: Array<{ title: string; content: string }> } | null = null;
  private readonly findingsStore: Sts2FindingsStore;
  private readonly sedimenter: Sts2FindingSedimenter;
  private readonly mechanicNotes: Sts2MechanicNotesStore;
  private readonly staleStatCards: Sts2StaleStatCardsStore;

  constructor(options: Sts2LocalKnowledgeOptions) {
    this.knowledgeDir = path.resolve(options.knowledgeDir);
    this.explicitSourceCodeDir = options.sourceCodeDir?.trim() || '';
    this.verifyGameVersion = options.verifyGameVersion ?? true;
    this.findingsStore = new Sts2FindingsStore(path.join(this.knowledgeDir, 'sts2_verified_findings.json'));
    this.sedimenter = new Sts2FindingSedimenter({ store: this.findingsStore, ...(options.findings ?? {}) });
    this.mechanicNotes = new Sts2MechanicNotesStore(path.join(this.knowledgeDir, MECHANIC_NOTES_FILE));
    this.staleStatCards = new Sts2StaleStatCardsStore(path.join(this.knowledgeDir, STALE_STAT_CARDS_FILE));
  }

  /**
   * 该卡的社区统计是否被屏蔽。
   *
   * 名单在 `<knowledgeDir>/sts2_stale_stat_cards.json`，按 `size:mtime` 热加载；文件缺失或不可解析时
   * 回退内置兜底表，文件合法但 `cards: []` 时表示不屏蔽任何卡。
   */
  isStaleStatCard(cardId?: string, cardName?: string): boolean {
    return this.staleStatCards.isStale(cardId, cardName);
  }

  /** 命中屏蔽时给候选的中性占位说明（可由名单文件的 `note` 覆盖）。 */
  getStaleStatCardNote(): string {
    return this.staleStatCards.note();
  }

  /** 查卡牌所属卡池键（ironclad/silent/defect/necrobinder/regent/fool/colorless/event）；未知牌返回 undefined。 */
  getCommunityCardPoolKey(cardId?: string): string | undefined {
    try {
      const pack = this.loadUntappedCardsPack();
      const rawId = cardId?.trim() ?? '';
      const id = (rawId.includes('.') ? rawId.slice(rawId.lastIndexOf('.') + 1) : rawId)
        .replace(/^CARD\./i, '')
        .trim()
        .toUpperCase();
      if (!id) return undefined;
      for (const [key, pool] of Object.entries(pack.characters)) {
        if (pool?.[id]) return key;
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  /** 从 Untapped.gg 快照读取单卡在指定场景、幕次与升级态的社区切片；样本不足或缺失时返回 undefined。 */
  getCommunityCardSlice(opts: {
    cardId?: string;
    character?: string;
    act?: number;
    scene: Sts2CommunityScene;
    isUpgraded?: boolean;
    /** 只取升级形态切片；该形态无数据时返回 undefined，不回落到底形态。 */
    onlyUpgraded?: boolean;
  }): Sts2CommunitySlice | undefined {
    try {
      const pack = this.loadUntappedCardsPack();
      const rawId = opts.cardId?.trim() ?? '';
      const cardId = (rawId.includes('.') ? rawId.slice(rawId.lastIndexOf('.') + 1) : rawId)
        .replace(/^CARD\./i, '')
        .trim()
        .toUpperCase();
      if (!cardId) return undefined;

      const charKey = normalizeBuildCharacterKey(opts.character);

      let entry: Sts2UntappedCardEntry | undefined;
      let poolCharKey = '';
      let crossClassFrom: string | undefined;
      if (charKey && pack.characters[charKey]?.[cardId]) {
        entry = pack.characters[charKey][cardId];
        poolCharKey = charKey;
      } else if (pack.characters.colorless?.[cardId]) {
        entry = pack.characters.colorless[cardId];
        poolCharKey = 'colorless';
      } else if (pack.characters.event?.[cardId]) {
        entry = pack.characters.event[cardId];
        poolCharKey = 'event';
      } else {
        /**
         * 跨职业牌（棱彩宝石/事件/万花筒等把其他职业卡带进本局）：
         * 统计仍可作参考，但样本来自该牌本职业卡池，当前职业没有它的专属机制（如星星/铸造），
         * 不能当成本职业强度照搬，所以打上 cross_class_from 交给下游降权并提示自判适配。
         */
        for (const [k, pool] of Object.entries(pack.characters)) {
          if (pool?.[cardId]) {
            entry = pool[cardId];
            poolCharKey = k;
            crossClassFrom = k;
            break;
          }
        }
      }
      if (!entry) return undefined;

      const actKey = opts.act === 2 ? 'act2' : opts.act === 3 ? 'act3' : 'act1';
      const actStats = entry[actKey];
      if (!actStats) return undefined;

      const upgradedSlice = opts.scene === 'card_reward'
        ? actStats.pick_plus
        : opts.scene === 'shop'
          ? actStats.buy_plus
          : undefined;
      let slice: Sts2UntappedRawSlice | undefined;
      let metricKey: 'pick' | 'buy' | 'smith' | 'pick_plus' | 'buy_plus' = 'pick';
      if (opts.scene === 'card_upgrade') {
        slice = actStats.smith;
        metricKey = 'smith';
      } else if (opts.isUpgraded && upgradedSlice) {
        slice = upgradedSlice;
        metricKey = opts.scene === 'card_reward' ? 'pick_plus' : 'buy_plus';
      } else if (!opts.onlyUpgraded) {
        slice = opts.scene === 'card_reward' ? actStats.pick : actStats.buy;
        metricKey = opts.scene === 'card_reward' ? 'pick' : 'buy';
      }

      if (!slice || typeof slice.rate !== 'number') {
        return undefined;
      }
      /**
       * insufficient 不再整条丢弃。抓取率在 n<100 时依然说明「这卡在社区里有多冷」，
       * 砍掉它只会让模型在完全没有统计的情况下选牌（act1 有 39% 的候选是这种）。
       *
       * 胜率差与 rate 同口径全量透传：`ok` / `low` / `insufficient` 都在源头原样下发，
       * 低样本的可信度问题交给下游用 low_sample 标注，
       * 而不是在源头抹掉数值——抹掉后模型无从知道差多少，也无从判断方向。
       */
      const state: 'ok' | 'low' | 'insufficient' = slice.state === 'insufficient'
        ? 'insufficient'
        : slice.state === 'low' ? 'low' : 'ok';
      const samples = typeof slice.samples === 'number' ? slice.samples : 0;
      const pct = state === 'ok' && samples >= 300
        ? this.untappedPercentiles.get(`${poolCharKey}:${actKey}:${metricKey}:${cardId}`)
        : undefined;
      let signal: Sts2CommunitySignal | undefined;
      // 跨职业牌不产出 strong/dilution_risk：那是其本职业卡池内部的百分位定性，换个职业不能照搬。
      if (!crossClassFrom && opts.scene !== 'card_upgrade' && state === 'ok' && samples >= 300 && pct?.run_wr_pct !== undefined && typeof slice.run_wr_delta === 'number') {
        if (pct.run_wr_pct >= 80 && slice.run_wr_delta > 0) {
          signal = 'strong';
        } else if (pct.run_wr_pct <= 35 && slice.run_wr_delta < 0) {
          signal = 'dilution_risk';
        }
      }
      return {
        rate: slice.rate,
        ...(typeof slice.act_wr_delta === 'number' ? { act_wr_delta: slice.act_wr_delta } : {}),
        ...(typeof slice.run_wr_delta === 'number' ? { run_wr_delta: slice.run_wr_delta } : {}),
        samples,
        state,
        ...(signal ? { signal } : {}),
        ...(crossClassFrom ? { cross_class_from: crossClassFrom } : {}),
      };
    } catch {
      return undefined;
    }
  }

  /** 从 Untapped.gg 遗物快照读取常规/商店或远古遗物在指定幕次的购买/抓取率与胜率差；低样本与 insufficient 同样透传。 */
  getCommunityRelicStats(opts: {
    relicId?: string;
    name?: string;
    act?: number;
  }): Sts2CommunityRelicStats | undefined {
    try {
      const pack = this.loadUntappedRelicsPack();
      const rawId = opts.relicId?.trim() ?? '';
      const relicId = (rawId.includes('.') ? rawId.slice(rawId.lastIndexOf('.') + 1) : rawId)
        .replace(/^RELIC\./i, '')
        .trim()
        .toUpperCase();

      let entry: Sts2UntappedRelicEntry | undefined = relicId ? pack.relics[relicId] : undefined;
      if (!entry && opts.name) {
        const target = opts.name.trim().toLowerCase();
        if (target) {
          entry = Object.values(pack.relics).find(r => r.name?.trim().toLowerCase() === target);
        }
      }
      if (!entry) return undefined;

      const actKeys: Array<'act1' | 'act2' | 'act3'> = opts.act === 2
        ? ['act2']
        : opts.act === 3
          ? ['act3']
          : opts.act === 1
            ? ['act1']
            : ['act1', 'act2', 'act3'];

      let slice: Sts2UntappedRawSlice | undefined;
      for (const k of actKeys) {
        const cand = entry[k];
        if (cand && cand.state !== 'insufficient' && typeof cand.rate === 'number') {
          slice = cand;
          break;
        }
      }
      if (!slice) {
        for (const k of actKeys) {
          const cand = entry[k];
          if (cand && typeof cand.rate === 'number') {
            slice = cand;
            break;
          }
        }
      }
      if (!slice || typeof slice.rate !== 'number') {
        return undefined;
      }
      const state: 'ok' | 'low' | 'insufficient' = slice.state === 'insufficient'
        ? 'insufficient'
        : slice.state === 'low' ? 'low' : 'ok';
      return {
        rate: slice.rate,
        ...(typeof slice.act_wr_delta === 'number' ? { act_wr_delta: slice.act_wr_delta } : {}),
        ...(typeof slice.run_wr_delta === 'number' ? { run_wr_delta: slice.run_wr_delta } : {}),
        samples: typeof slice.samples === 'number' ? slice.samples : 0,
        state,
        pool: entry.pool === 'ancient' ? 'ancient' : 'regular',
      };
    } catch {
      return undefined;
    }
  }

  private getSpireCodexRelicLiftOffsets(pack: Sts2SpireCodexRelicsPack): {
    solo_dread: number;
    by_character_a10: Record<string, number>;
  } {
    if (this.spireCodexRelicLiftOffsets && this.spireCodexRelicLiftOffsets.stamp === this.spireCodexRelicsStamp) {
      return this.spireCodexRelicLiftOffsets;
    }
    const minSliceRelics = 20;
    const minSkewAbs = 1.5;
    const minPicks = 200;
    const medianOf = (vals: number[]): number => {
      if (vals.length < minSliceRelics) return 0;
      const sorted = [...vals].sort((a, b) => a - b);
      const mid = Math.floor(sorted.length / 2);
      const med = sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
      return Math.abs(med) >= minSkewAbs ? med : 0;
    };

    const dreadLifts: number[] = [];
    const byCharLifts = new Map<string, number[]>();
    for (const entry of Object.values(pack.relics)) {
      if (entry.solo_dread && entry.solo_dread.picks >= minPicks
        && typeof entry.solo_dread.lift === 'number' && Number.isFinite(entry.solo_dread.lift)) {
        dreadLifts.push(entry.solo_dread.lift);
      }
      for (const [ch, slice] of Object.entries(entry.by_character_a10 ?? {})) {
        if (!slice || slice.picks < minPicks || typeof slice.lift !== 'number' || !Number.isFinite(slice.lift)) continue;
        const arr = byCharLifts.get(ch) ?? [];
        arr.push(slice.lift);
        byCharLifts.set(ch, arr);
      }
    }

    const byCharOffsets: Record<string, number> = {};
    for (const [ch, vals] of byCharLifts.entries()) {
      const offset = medianOf(vals);
      if (offset !== 0) byCharOffsets[ch] = offset;
    }
    const computed = {
      stamp: this.spireCodexRelicsStamp,
      solo_dread: medianOf(dreadLifts),
      by_character_a10: byCharOffsets,
    };
    this.spireCodexRelicLiftOffsets = computed;
    return computed;
  }

  private getSpireCodexEventDreadTotal(pack: Sts2SpireCodexEventsPack): number {
    if (this.spireCodexEventDreadTotal && this.spireCodexEventDreadTotal.stamp === this.spireCodexEventsStamp) {
      return this.spireCodexEventDreadTotal.count;
    }
    let count = 0;
    for (const opts of Object.values(pack.events)) {
      for (const [optKey, opt] of Object.entries(opts)) {
        if (optKey === 'PROCEED' || optKey === 'CONTINUE' || optKey === 'NO_OPTIONS') continue;
        if (opt?.solo_dread && opt.solo_dread.samples >= 200) count += 1;
      }
    }
    this.spireCodexEventDreadTotal = { stamp: this.spireCodexEventsStamp, count };
    return count;
  }

  /** 从 Spire Codex 离线快照读取分职业 A10 与恐惧模式遗物胜率；样本低于 200 或文件缺失时返回 undefined。 */
  getSpireCodexRelicStats(opts: {
    relicId?: string;
    character?: string;
    runMode?: string;
  }): Sts2SpireCodexRelicStats | undefined {
    try {
      const pack = this.loadSpireCodexRelicsPack();
      if (!pack) return undefined;
      const rawId = opts.relicId?.trim() ?? '';
      const relicKey = (rawId.includes('.') ? rawId.slice(rawId.lastIndexOf('.') + 1) : rawId)
        .replace(/^RELIC\./i, '')
        .trim()
        .toUpperCase();
      if (!relicKey) return undefined;

      const entry = pack.relics[relicKey];
      if (!entry) return undefined;

      const minSamples = 200;
      const charKey = opts.character ? normalizeBuildCharacterKey(opts.character).toUpperCase() : '';
      const charSlice = charKey ? entry.by_character_a10?.[charKey] : undefined;
      const offsets = this.getSpireCodexRelicLiftOffsets(pack);
      const out: Sts2SpireCodexRelicStats = {};
      const round1 = (v: number): number => Math.round(v * 10) / 10;

      /**
       * 上游 Spire Codex 对 solo_dread 与低胜率职业仍按全职业 A10 基线计算 lift，造成整体系统负偏。
       * 当完整切片（>=20 件）的中位数显著偏离零点时扣除该切片中位数，并反推同口径基线（win_rate - lift）。
       */
      const cohortBaseline = (winRate: number, lift: number | undefined, fallback: number): number => {
        if (typeof lift === 'number' && Number.isFinite(lift)) {
          return Math.max(0, Math.min(100, round1(winRate - lift)));
        }
        return fallback;
      };

      if (charSlice && charSlice.picks >= minSamples) {
        const charOffset = offsets.by_character_a10[charKey] ?? 0;
        const calibratedLift = typeof charSlice.lift === 'number' && Number.isFinite(charSlice.lift)
          ? round1(charSlice.lift - charOffset)
          : undefined;
        out.character = charKey;
        out.character_a10 = {
          win_rate: charSlice.win_rate,
          picks: charSlice.picks,
          baseline: cohortBaseline(
            charSlice.win_rate,
            calibratedLift,
            Number(pack.baselines?.characters_a10?.[charKey]?.win_rate ?? pack.baselines?.solo_a10?.win_rate ?? 0),
          ),
          ...(calibratedLift !== undefined ? { lift: calibratedLift } : {}),
        };
      } else if (entry.solo_a10 && entry.solo_a10.picks >= minSamples) {
        out.solo_a10 = {
          win_rate: entry.solo_a10.win_rate,
          picks: entry.solo_a10.picks,
          baseline: cohortBaseline(
            entry.solo_a10.win_rate,
            entry.solo_a10.lift,
            Number(pack.baselines?.solo_a10?.win_rate ?? 0),
          ),
          ...(typeof entry.solo_a10.lift === 'number' ? { lift: entry.solo_a10.lift } : {}),
        };
      }

      if (opts.runMode?.toLowerCase() === 'dread' && entry.solo_dread && entry.solo_dread.picks >= minSamples) {
        const calibratedLift = typeof entry.solo_dread.lift === 'number' && Number.isFinite(entry.solo_dread.lift)
          ? round1(entry.solo_dread.lift - offsets.solo_dread)
          : undefined;
        out.solo_dread = {
          win_rate: entry.solo_dread.win_rate,
          picks: entry.solo_dread.picks,
          baseline: cohortBaseline(
            entry.solo_dread.win_rate,
            calibratedLift,
            Number(pack.baselines?.solo_dread?.win_rate ?? 0),
          ),
          ...(calibratedLift !== undefined ? { lift: calibratedLift } : {}),
        };
      }

      return out.character_a10 || out.solo_a10 || out.solo_dread ? out : undefined;
    } catch {
      return undefined;
    }
  }

  /** 从 Spire Codex 离线快照读取事件单个选项的选择占比与胜率；PROCEED、样本低于 200 或缺失时返回 undefined。 */
  getSpireCodexEventOptionStats(opts: {
    eventId?: string;
    optionId?: string;
    runMode?: string;
  }): Sts2SpireCodexEventOptionStats | undefined {
    try {
      const pack = this.loadSpireCodexEventsPack();
      if (!pack) return undefined;
      const rawEv = opts.eventId?.trim() ?? '';
      const eventKey = (rawEv.includes('.') ? rawEv.slice(rawEv.lastIndexOf('.') + 1) : rawEv)
        .replace(/^EVENT\./i, '')
        .trim()
        .toUpperCase();
      if (!eventKey) return undefined;

      const rawOpt = opts.optionId?.trim() ?? '';
      if (!rawOpt) return undefined;
      const optTail = rawOpt.includes('.options.')
        ? rawOpt.slice(rawOpt.lastIndexOf('.options.') + '.options.'.length)
        : rawOpt.includes('.')
          ? rawOpt.slice(rawOpt.lastIndexOf('.') + 1)
          : rawOpt;
      const optionKey = optTail.trim().toUpperCase();
      if (!optionKey || optionKey === 'PROCEED' || optionKey === 'CONTINUE' || optionKey === 'NO_OPTIONS') {
        return undefined;
      }

      const eventOpts = pack.events[eventKey];
      const entry = eventOpts?.[optionKey];
      if (!entry) return undefined;

      const minSamples = 200;
      const a10 = entry.solo_a10 && entry.solo_a10.samples >= minSamples ? entry.solo_a10 : undefined;
      const dread = entry.solo_dread && entry.solo_dread.samples >= minSamples ? entry.solo_dread : undefined;
      const primary = a10 ?? dread;
      if (!primary) return undefined;

      let dreadOut: { share: number; win_rate: number; lift?: number; samples: number } | undefined;
      if (opts.runMode?.toLowerCase() === 'dread' && a10 && dread) {
        const siblingDreads = Object.entries(eventOpts ?? {})
          .filter(([k, o]) => k !== 'PROCEED' && k !== 'CONTINUE' && k !== 'NO_OPTIONS'
            && o?.solo_dread && o.solo_dread.samples >= minSamples)
          .map(([, o]) => o.solo_dread!);
        let calibratedDreadLift: number | undefined;
        if (siblingDreads.length >= 2) {
          const totalSamples = siblingDreads.reduce((sum, s) => sum + s.samples, 0);
          const weightedWr = totalSamples > 0
            ? siblingDreads.reduce((sum, s) => sum + s.win_rate * s.samples, 0) / totalSamples
            : dread.win_rate;
          calibratedDreadLift = Math.round((dread.win_rate - weightedWr) * 10) / 10;
        } else if (this.getSpireCodexEventDreadTotal(pack) < 20 && typeof dread.lift === 'number') {
          calibratedDreadLift = dread.lift;
        }
        dreadOut = {
          share: dread.share,
          win_rate: dread.win_rate,
          ...(calibratedDreadLift !== undefined ? { lift: calibratedDreadLift } : {}),
          samples: dread.samples,
        };
      }

      return {
        share: primary.share,
        win_rate: primary.win_rate,
        ...(typeof primary.lift === 'number' ? { lift: primary.lift } : {}),
        samples: primary.samples,
        ...(opts.runMode?.toLowerCase() === 'dread' && a10 && !dread ? { primary_basis: 'solo_a10' as const } : {}),
        ...(dreadOut ? { dread: dreadOut } : {}),
      };
    } catch {
      return undefined;
    }
  }

  /** 按遗物中文名或别名精确反查规范化后的遗物 ID（去 RELIC. 前缀并转大写）；未命中或语料不可用时返回 undefined。 */
  resolveRelicIdByName(name?: string): string | undefined {
    const raw = name?.trim();
    if (!raw) return undefined;
    try {
      const corpus = this.loadSourceCorpus();
      let index = this.relicNameIndex;
      if (!index || this.relicNameIndexStamp !== this.sourceStamp) {
        index = new Map<string, string>();
        for (const entry of corpus.entries) {
          if (entry.kind !== 'relics') continue;
          const normalizedId = entry.id.trim().replace(/^RELIC\./i, '').toUpperCase();
          if (!normalizedId) continue;
          for (const candidateName of [entry.title, ...(entry.aliases ?? [])]) {
            const key = candidateName?.trim().toLowerCase();
            if (key && !index.has(key)) index.set(key, normalizedId);
          }
        }
        this.relicNameIndex = index;
        this.relicNameIndexStamp = this.sourceStamp;
      }
      const exactKey = raw.toLowerCase();
      const exactHit = index.get(exactKey);
      if (exactHit) return exactHit;
      const stripped = raw.replace(/^(?:领取|获得)/u, '').trim().toLowerCase();
      return stripped && stripped !== exactKey ? index.get(stripped) : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * 当前决策可见文本命中的机制词条。未命中返回空数组，调用方不写 `mechanic_notes` 字段。
   * 索引不可用（缺文件或游戏已更新）时不带提交号，只放行未绑定版本的词条。
   */
  selectMechanicNotes(texts: readonly string[], priorityTexts?: readonly string[]): string[] {
    try {
      return selectSts2MechanicNotes(this.mechanicNotes.list(this.currentSourceCommit()), texts, priorityTexts);
    } catch {
      return [];
    }
  }

  private currentSourceCommit(): string | undefined {
    try {
      return this.loadSourceCorpus().source.commit || undefined;
    } catch {
      return undefined;
    }
  }

  /** 按附魔条目提取结构化 Hook 语义（优先用索引缓存，缺失时回退反编译源码或条目内嵌源码）。 */
  private resolveEnchantEntrySemantics(
    entry: Sts2SourceCorpus['entries'][number],
    corpus: Sts2SourceCorpus,
  ): EnchantHookSemantics | null {
    if (entry.hook_semantics) return entry.hook_semantics;
    const relative = entry.source_paths?.[0];
    if (relative) {
      const root = this.localSourceSnapshot(corpus.source.version, corpus.source.commit);
      if (root) {
        const file = path.join(root, relative);
        if (existsSync(file)) {
          try {
            const parsed = extractEnchantHookSemantics(readTextFile(file));
            if (parsed) return parsed;
          } catch {
            // 回退到索引条目内嵌源码继续解析
          }
        }
      }
    }
    if (entry.content) {
      return extractEnchantHookSemantics(entry.content);
    }
    return null;
  }

  /** 按附魔条目提取渲染后的 Hook 语义。 */
  private renderEnchantEntrySemantics(
    entry: Sts2SourceCorpus['entries'][number],
    corpus: Sts2SourceCorpus,
  ): string[] {
    return renderEnchantHookSemantics(this.resolveEnchantEntrySemantics(entry, corpus));
  }

  /**
   * 按附魔 id 获取结构化 Hook 语义（含 id/title/semantics）。
   * 解析不出语义时返回 null，调用方不猜。
   */
  getEnchantHookSemantics(enchantId: string): Sts2EnchantHookInfo | null {
    const wanted = enchantId.trim().toUpperCase();
    if (!wanted) return null;
    let corpus: Sts2SourceCorpus;
    try {
      corpus = this.loadSourceCorpus();
    } catch {
      return null;
    }
    const entry = corpus.entries.find(item => item.kind === 'enchantments'
      && (item.id.toUpperCase() === wanted
        || (item.aliases ?? []).some(alias => alias.toUpperCase() === wanted)));
    if (!entry) return null;
    const semantics = this.resolveEnchantEntrySemantics(entry, corpus);
    if (!semantics) return null;
    return {
      id: entry.id,
      title: String(entry.title ?? '').trim() || entry.id,
      semantics,
    };
  }

  /**
   * 按附魔 id 取源码 Hook 语义（加算/乘算/格挡/打出次数/时机，是否逐段生效、何时失效）。
   * 索引已带 `hook_semantics` 时直接用；未重跑同步的旧索引回退到反编译源码现场解析。
   * 解析不出语义时返回空数组，调用方不写该字段，也不按附魔名猜。
   */
  describeEnchantSemantics(enchantId: string): string[] {
    const info = this.getEnchantHookSemantics(enchantId);
    return info ? renderEnchantHookSemantics(info.semantics) : [];
  }

  /**
   * 从事件候选/选项文本中识别提到的附魔（需包含“附魔”或“enchant”字样，避免普通中文词误命中），
   * 返回去重后的结构化附魔 Hook 信息列表。
   */
  findMentionedEnchants(texts: readonly string[]): Sts2EnchantHookInfo[] {
    const relevant = texts
      .map(t => String(t ?? '').trim())
      .filter(t => /附魔|enchant/iu.test(t));
    if (!relevant.length) return [];
    const joined = relevant.join('\n');
    let corpus: Sts2SourceCorpus;
    try {
      corpus = this.loadSourceCorpus();
    } catch {
      return [];
    }
    const results: Sts2EnchantHookInfo[] = [];
    const seen = new Set<string>();
    for (const entry of corpus.entries) {
      if (entry.kind !== 'enchantments') continue;
      if (entry.id === 'ENCHANTMENT_CATALOG' || entry.id === 'DEPRECATED_ENCHANTMENT') continue;
      if (seen.has(entry.id)) continue;
      const title = String(entry.title ?? '').trim();
      const titleHit = title.length >= 2 && joined.includes(title);
      const aliasHit = [entry.id, ...(entry.aliases ?? [])]
        .map(a => String(a ?? '').trim())
        .filter(a => a.length >= 3)
        .some(a => new RegExp(`\\b${a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'iu').test(joined));
      if (!titleHit && !aliasHit) continue;
      const semantics = this.resolveEnchantEntrySemantics(entry, corpus);
      if (!semantics) continue;
      seen.add(entry.id);
      results.push({
        id: entry.id,
        title: title || entry.id,
        semantics,
      });
    }
    return results;
  }

  /**
   * 从事件候选/选项文本中识别提到的附魔（需包含“附魔”或“enchant”字样，避免普通中文词误命中），
   * 自动返回去重后的附魔 Hook 语义，供事件页对比不同附魔选项时直接参考。
   */
  describeMentionedEnchantSemantics(texts: readonly string[]): string[] {
    return this.findMentionedEnchants(texts).flatMap(info => {
      const lines = renderEnchantHookSemantics(info.semantics);
      return lines.length ? [`【${info.title}（${info.id}）】${lines.join(' ')}`] : [];
    });
  }

  /**
   * 按候选遗物、卡牌或显式附魔 ID 自动提取关联附魔的 Hook 语义（零普通中文词误命中），
   * 覆盖奖励牌自带附魔及给予附魔的遗物（如羽翼护符→迅捷）。
   */
  describeEntityEnchantSemantics(opts: {
    relicIds?: readonly string[];
    cardIds?: readonly string[];
    enchantIds?: readonly string[];
    texts?: readonly string[];
  }): string[] {
    let corpus: Sts2SourceCorpus;
    try {
      corpus = this.loadSourceCorpus();
    } catch {
      return [];
    }
    const results: string[] = [];
    const seen = new Set<string>();
    const seenEnchantIds = new Set<string>();

    const appendEnchantEntry = (entry: Sts2SourceEntry | undefined) => {
      if (!entry || entry.kind !== 'enchantments') return;
      if (entry.id === 'ENCHANTMENT_CATALOG' || entry.id === 'DEPRECATED_ENCHANTMENT') return;
      if (seenEnchantIds.has(entry.id)) return;
      const lines = this.renderEnchantEntrySemantics(entry, corpus);
      if (!lines.length) return;
      seenEnchantIds.add(entry.id);
      const formatted = `【${entry.title || entry.id}（${entry.id}）】${lines.join(' ')}`;
      if (!seen.has(formatted)) {
        seen.add(formatted);
        results.push(formatted);
      }
    };

    for (const rawId of opts.enchantIds ?? []) {
      const wanted = String(rawId || '').trim().toUpperCase();
      if (!wanted) continue;
      appendEnchantEntry(corpus.entries.find(item => item.kind === 'enchantments'
        && (item.id.toUpperCase() === wanted
          || (item.aliases ?? []).some(alias => alias.toUpperCase() === wanted))));
    }

    const collectRelatedEnchants = (kind: 'relics' | 'cards', rawIds?: readonly string[]) => {
      for (const rawId of rawIds ?? []) {
        const normId = String(rawId || '')
          .trim()
          .replace(/^(?:RELIC|CARD)[.:]/iu, '')
          .toUpperCase();
        if (!normId) continue;
        const entry = corpus.entries.find(e => e.kind === kind && e.id.toUpperCase() === normId);
        if (!entry) continue;
        for (const rel of entry.related_mechanics ?? []) {
          if (rel.depth !== 1 || rel.kind !== 'enchantments' || !rel.id) continue;
          const eId = rel.id.toUpperCase();
          appendEnchantEntry(corpus.entries.find(e => e.kind === 'enchantments' && e.id.toUpperCase() === eId));
        }
      }
    };

    collectRelatedEnchants('relics', opts.relicIds);
    collectRelatedEnchants('cards', opts.cardIds);

    if (opts.texts?.length) {
      for (const line of this.describeMentionedEnchantSemantics(opts.texts)) {
        if (!seen.has(line)) {
          seen.add(line);
          results.push(line);
        }
      }
    }
    return results;
  }

  private findCardEntry(cardId: string) {
    const wanted = cardId.trim().replace(/^CARD[.:]/iu, '').toUpperCase();
    if (!wanted) return undefined;
    let corpus: Sts2SourceCorpus;
    try {
      corpus = this.loadSourceCorpus();
    } catch {
      return undefined;
    }
    return corpus.entries.find(item => item.kind === 'cards' && item.id.toUpperCase() === wanted);
  }

  /**
   * 按卡牌 id 取索引里的基础/升级牌面。
   * 营地等场景牌组只带牌名、没有 `upgrade_*`，强化预览只能从这里回填；
   * 索引缺该卡或没有升级段时返回 undefined，调用方不写该字段。
   */
  getCardUpgradePreview(cardId: string): Sts2CardPagePreview | undefined {
    const entry = this.findCardEntry(cardId);
    return entry ? parseSts2CardPage(entry.content) : undefined;
  }

  /** 按卡牌 id 取基础牌面与可选升级牌面（适用于衍生牌、状态牌与事件变化目标牌）。 */
  getCardPreview(cardId: string): Sts2CardBasePreview | undefined {
    const entry = this.findCardEntry(cardId);
    if (!entry) return undefined;
    const { base, upgraded } = parseSts2CardBlocks(entry.content);
    if (!base) return undefined;
    return {
      id: entry.id,
      title: entry.title,
      base,
      ...(upgraded ? { upgraded } : {}),
    };
  }

  /** 查卡牌稀有度（Basic/Common/Uncommon/Rare/Ancient/Event/Curse…）；支持按卡牌 id 或中文牌名查询，未知返回 undefined。 */
  getCardRarity(cardId?: string): string | undefined {
    try {
      const raw = String(cardId ?? '').replace(/\++$/u, '').trim();
      if (!raw) return undefined;
      let entry = this.findCardEntry(raw);
      if (!entry) {
        const wantedTitle = raw.toLowerCase();
        entry = this.loadSourceCorpus().entries.find(item => (
          item.kind === 'cards' && String(item.title ?? '').trim().toLowerCase() === wantedTitle
        ));
      }
      const rarity = entry?.facts?.rarity;
      return typeof rarity === 'string' && rarity.trim() ? rarity.trim() : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * 为事件决策提取精简后的同版本 C# 源码逻辑：
   * - 先古之民事件优先提取选项对应的候选遗物源码（无命中则回退到事件本身）；
   * - 常规事件提取事件主源码，并附带深度 1 关联怪物及怪物关联状态的去重精简源码。
   */
  getEventSourceContext(opts: {
    eventId?: string;
    eventName?: string;
    isAncient?: boolean;
    optionRelicIds?: readonly string[];
    maxChars?: number;
  }): string | undefined {
    let corpus: Sts2SourceCorpus;
    try {
      corpus = this.loadSourceCorpus();
    } catch {
      return undefined;
    }
    const maxChars = Math.max(800, opts.maxChars ?? 7500);
    const blocks: Array<{ label: string; body: string }> = [];

    if (opts.isAncient && opts.optionRelicIds?.length) {
      const seenRelics = new Set<string>();
      for (const rawId of opts.optionRelicIds) {
        const normId = String(rawId || '').trim().replace(/^RELIC[.:]/iu, '').toUpperCase();
        if (!normId || seenRelics.has(normId)) continue;
        seenRelics.add(normId);
        const relicEntry = corpus.entries.find(e => e.kind === 'relics' && e.id.toUpperCase() === normId)
          ?? corpus.entries.find(e => e.kind === 'monsters' && e.id.toUpperCase() === normId);
        const src = relicEntry ? extractEntryPrimarySource(relicEntry.content) : undefined;
        if (relicEntry && src) {
          blocks.push({ label: `【候选遗物源码：${relicEntry.title}（${relicEntry.id}）】`, body: src });
        }
      }
    }

    if (!blocks.length) {
      const rawEventId = String(opts.eventId || '').trim().replace(/^EVENT[.:]/iu, '').toUpperCase();
      const normName = normalizeQuery(String(opts.eventName || ''));
      const eventEntry = (rawEventId
        ? corpus.entries.find(e => e.kind === 'events' && e.id.toUpperCase() === rawEventId)
        : undefined)
        ?? (normName
          ? corpus.entries.find(e => e.kind === 'events'
            && [e.title, e.id, ...(e.aliases ?? [])].some(name => normalizeQuery(name) === normName))
          : undefined);
      if (!eventEntry) return undefined;
      const mainSrc = extractEntryPrimarySource(eventEntry.content);
      if (mainSrc) {
        blocks.push({ label: `【事件源码：${eventEntry.title}（${eventEntry.id}）】`, body: mainSrc });
      }
      const seenMonsters = new Set<string>();
      const seenPowers = new Set<string>();
      for (const rel of eventEntry.related_mechanics ?? []) {
        if (rel.depth !== 1 || rel.kind !== 'monsters' || !rel.id) continue;
        const mId = rel.id.toUpperCase();
        if (seenMonsters.has(mId)) continue;
        seenMonsters.add(mId);
        const mEntry = corpus.entries.find(e => e.kind === 'monsters' && e.id.toUpperCase() === mId);
        const mSrc = mEntry ? extractEntryPrimarySource(mEntry.content) : undefined;
        if (mEntry && mSrc) {
          blocks.push({ label: `【关联怪物源码：${mEntry.title}（${mEntry.id}）】`, body: mSrc });
        }
        for (const pRel of mEntry?.related_mechanics ?? []) {
          if (pRel.depth !== 1 || pRel.kind !== 'powers' || !pRel.id) continue;
          const pId = pRel.id.toUpperCase();
          if (seenPowers.has(pId)) continue;
          seenPowers.add(pId);
          const pEntry = corpus.entries.find(e => e.kind === 'powers' && e.id.toUpperCase() === pId);
          const pSrc = pEntry ? extractEntryPrimarySource(pEntry.content) : undefined;
          if (pEntry && pSrc) {
            blocks.push({ label: `【关联状态源码：${pEntry.title}（${pEntry.id}）】`, body: pSrc });
          }
        }
      }
    }

    if (!blocks.length) return undefined;
    const chunks: string[] = [];
    const omitted: string[] = [];
    let size = 0;
    for (let i = 0; i < blocks.length; i += 1) {
      const section = `${blocks[i].label}\n${blocks[i].body}`;
      const sep = chunks.length ? 2 : 0;
      if (size + sep + section.length <= maxChars) {
        chunks.push(section);
        size += sep + section.length;
      } else if (chunks.length === 0 || maxChars - size - sep >= 450) {
        const room = Math.max(200, maxChars - size - sep - 48);
        chunks.push(`${section.slice(0, room)}\n…（已截断，可用 source: 查完整实现）`);
        size = maxChars;
      } else {
        omitted.push(blocks[i].label);
      }
    }
    if (omitted.length) {
      chunks.push(`未展开关联源码：${omitted.join('、')}（需要时可用 source: 查证）`);
    }
    return chunks.join('\n\n');
  }

  /**
   * 为临近首领战的营地决策提取当前幕首领与专属状态的精简源码，避免反复查证或因截断误判机制。
   */
  getBossSourceContext(opts: {
    bossIds?: readonly string[];
    bossNames?: readonly string[];
    maxChars?: number;
  }): string | undefined {
    let corpus: Sts2SourceCorpus;
    try {
      corpus = this.loadSourceCorpus();
    } catch {
      return undefined;
    }
    const maxChars = Math.max(1000, opts.maxChars ?? 6500);
    const matchedMonsters: Sts2SourceEntry[] = [];
    const seenMonsterIds = new Set<string>();
    const pushMonster = (entry?: Sts2SourceEntry) => {
      if (!entry || entry.kind !== 'monsters') return;
      const key = entry.id.toUpperCase();
      if (seenMonsterIds.has(key)) return;
      seenMonsterIds.add(key);
      matchedMonsters.push(entry);
    };

    for (const norm of expandSts2BossMonsterIds(opts.bossIds, opts.bossNames)) {
      pushMonster(corpus.entries.find(e => e.kind === 'monsters' && e.id.toUpperCase() === norm));
    }
    if (!matchedMonsters.length) {
      for (const rawName of opts.bossNames ?? []) {
        const normName = normalizeQuery(String(rawName || ''));
        if (!normName) continue;
        pushMonster(corpus.entries.find(e => e.kind === 'monsters'
          && [e.title, e.id, ...(e.aliases ?? [])].some(n => normalizeQuery(n) === normName)));
      }
    }
    if (!matchedMonsters.length) return undefined;

    const blocks: Array<{ label: string; body: string }> = [];
    const seenPowers = new Set<string>();
    for (const monster of matchedMonsters) {
      const mSrc = extractEntryPrimarySource(monster.content);
      if (mSrc) {
        blocks.push({ label: `【首领源码：${monster.title}（${monster.id}）】`, body: mSrc });
      }
      for (const rel of monster.related_mechanics ?? []) {
        if (rel.depth !== 1 || rel.kind !== 'powers' || !rel.id) continue;
        const pId = rel.id.toUpperCase();
        if (COMMON_GENERIC_MONSTER_POWERS.has(pId) || seenPowers.has(pId)) continue;
        seenPowers.add(pId);
        const pEntry = corpus.entries.find(e => e.kind === 'powers' && e.id.toUpperCase() === pId);
        const pSrc = pEntry ? extractEntryPrimarySource(pEntry.content) : undefined;
        if (pEntry && pSrc) {
          blocks.push({ label: `【首领专属状态源码：${pEntry.title}（${pEntry.id}）】`, body: pSrc });
        }
      }
    }
    if (!blocks.length) return undefined;

    const chunks: string[] = [];
    const omitted: string[] = [];
    let size = 0;
    for (const block of blocks) {
      const section = `${block.label}\n${block.body}`;
      const sep = chunks.length ? 2 : 0;
      if (size + sep + section.length <= maxChars) {
        chunks.push(section);
        size += sep + section.length;
      } else if (chunks.length === 0 || maxChars - size - sep >= 450) {
        const room = Math.max(200, maxChars - size - sep - 48);
        chunks.push(`${section.slice(0, room)}\n…（已截断，可用 source: 查完整实现）`);
        size = maxChars;
      } else {
        omitted.push(block.label);
      }
    }
    if (omitted.length) {
      chunks.push(`未展开首领关联源码：${omitted.join('、')}（需要时可用 source: 查证）`);
    }
    return chunks.join('\n\n');
  }

  /**
   * 在线轻提炼候选遗物与高隐含规则卡牌（能力牌、打出条件受限牌、含特殊状态/触发钩子的稀有牌）的精简源码，
   * 仅在命中时下发，常规白板攻击/技能牌不占用提示词预算。
   */
  getCandidateMechanicContext(opts: {
    cardIds?: readonly string[];
    relicIds?: readonly string[];
    relicNames?: readonly string[];
    maxChars?: number;
  }): string | undefined {
    let corpus: Sts2SourceCorpus;
    try {
      corpus = this.loadSourceCorpus();
    } catch {
      return undefined;
    }
    const maxChars = Math.max(800, opts.maxChars ?? 3200);
    const blocks: Array<{ label: string; body: string; priority: number; order: number }> = [];
    const seenCardIds = new Set<string>();
    const seenRelicIds = new Set<string>();

    const clipBlock = (text: string, limit: number): string =>
      text.length <= limit ? text : `${text.slice(0, limit)}\n…（已截断）`;

    const genericPowers = new Set([
      ...COMMON_GENERIC_MONSTER_POWERS,
      'DEXTERITY_POWER',
      'ARTIFACT_POWER',
    ]);

    for (const rawCardId of opts.cardIds ?? []) {
      const normId = String(rawCardId || '').trim().replace(/^CARD[.:]/iu, '').toUpperCase();
      if (!normId || seenCardIds.has(normId)) continue;
      seenCardIds.add(normId);
      const cardEntry = corpus.entries.find(e => e.kind === 'cards' && e.id.toUpperCase() === normId);
      if (!cardEntry) continue;

      const cardType = String(cardEntry.facts?.type ?? '');
      const cardRarity = String(cardEntry.facts?.rarity ?? '');
      const isPower = /^Power$/iu.test(cardType);
      const isUnplayable = (cardEntry.facts?.base as { keywords?: string[] } | undefined)?.keywords?.some(k => /不能被打出|Unplayable/iu.test(k)) ?? false;
      const hasPlayGate = !isUnplayable && /\b(?:IsPlayable|CanPlay|ShouldPlay)\b/u.test(cardEntry.content);
      const nonGenericRelPowers = (cardEntry.related_mechanics ?? [])
        .filter(r => r.depth === 1 && r.kind === 'powers' && r.id && !genericPowers.has(r.id.toUpperCase()));
      const relPowerEntries: Array<{ entry: Sts2SourceEntry; source: string }> = [];
      for (const rel of nonGenericRelPowers.slice(0, 2)) {
        const pId = rel.id!.toUpperCase();
        const pEntry = corpus.entries.find(e => e.kind === 'powers' && e.id.toUpperCase() === pId);
        const pSrc = pEntry ? extractEntryPrimarySource(pEntry.content) : undefined;
        if (pEntry && pSrc) relPowerEntries.push({ entry: pEntry, source: pSrc });
      }
      const hasDedicatedPower = relPowerEntries.some(({ source }) =>
        /\b(?:ValueProp\.Unpowered|AfterCardPlayed|AfterCardExhausted|BeforeSideTurnEnd|AfterDamageReceived|ModifyBlock|ModifyDamage)\b/u.test(source),
      );
      const isComplexRare = /^Rare$/iu.test(cardRarity) && (
        nonGenericRelPowers.length > 0
        || /\b(?:AfterExhaust|BeforeSideTurnEnd|AfterCardGeneratedForCombat|AfterForge)\b/u.test(cardEntry.content)
      );

      if (!isPower && !hasPlayGate && !isComplexRare && !hasDedicatedPower) continue;
      const priority = (isPower || hasDedicatedPower || isComplexRare) ? 0 : 1;

      const mainSrc = extractEntryPrimarySource(cardEntry.content);
      if (relPowerEntries.length > 0) {
        const powerSnippets = relPowerEntries.map(({ source }) => {
          const contract = annotatePowerDirectHookContracts(source, mainSrc);
          const body = clipBlock(source, 900);
          return contract ? `${contract}\n${body}` : body;
        });
        const parts = !isPower && mainSrc
          ? [clipBlock(mainSrc, 700), ...powerSnippets]
          : powerSnippets;
        blocks.push({
          label: `【卡牌机制：${cardEntry.title}（${cardEntry.id}）】`,
          body: parts.join('\n'),
          priority,
          order: blocks.length,
        });
        continue;
      }

      if (mainSrc) {
        const contract = annotatePowerDirectHookContracts(mainSrc);
        const body = clipBlock(mainSrc, 1200);
        blocks.push({
          label: `【卡牌机制：${cardEntry.title}（${cardEntry.id}）】`,
          body: contract ? `${contract}\n${body}` : body,
          priority,
          order: blocks.length,
        });
      }
    }

    const appendRelicBlock = (relicEntry: Sts2SourceEntry | undefined) => {
      if (!relicEntry || seenRelicIds.has(relicEntry.id.toUpperCase())) return;
      const rSrc = extractEntryPrimarySource(relicEntry.content);
      if (!rSrc) return;
      seenRelicIds.add(relicEntry.id.toUpperCase());
      const contract = annotateRelicDirectHookContracts(rSrc);
      const body = contract ? `${contract}\n${clipBlock(rSrc, 1200)}` : clipBlock(rSrc, 1200);
      blocks.push({
        label: `【遗物源码：${relicEntry.title}（${relicEntry.id}）】`,
        body,
        priority: 0,
        order: blocks.length,
      });
    };

    for (const rawRelicId of opts.relicIds ?? []) {
      const normId = String(rawRelicId || '').trim().replace(/^RELIC[.:]/iu, '').toUpperCase();
      if (!normId || seenRelicIds.has(normId)) continue;
      appendRelicBlock(corpus.entries.find(e => e.kind === 'relics' && e.id.toUpperCase() === normId));
    }

    for (const rawRelicName of opts.relicNames ?? []) {
      const normName = normalizeQuery(String(rawRelicName || ''));
      if (!normName) continue;
      appendRelicBlock(corpus.entries.find(e => e.kind === 'relics'
        && [e.title, e.id, ...(e.aliases ?? [])].some(n => normalizeQuery(n) === normName)));
    }

    if (!blocks.length) return undefined;
    blocks.sort((a, b) => a.priority - b.priority || a.order - b.order);
    const chunks: string[] = [];
    const omitted: string[] = [];
    let size = 0;
    for (const block of blocks) {
      const section = `${block.label}\n${block.body}`;
      const sep = chunks.length ? 2 : 0;
      if (size + sep + section.length <= maxChars) {
        chunks.push(section);
        size += sep + section.length;
      } else if (chunks.length === 0 || maxChars - size - sep >= 360) {
        const room = Math.max(200, maxChars - size - sep - 48);
        chunks.push(`${section.slice(0, room)}\n…（已截断，可用 source: 查完整实现）`);
        size = maxChars;
      } else {
        omitted.push(block.label);
      }
    }
    if (omitted.length) {
      chunks.push(`未展开候选源码：${omitted.join('、')}（需要时可用 source: 查证）`);
    }
    return chunks.join('\n\n');
  }

  /** 立即处理待沉淀会话；进程退出与测试使用。 */
  flushFindings(): Promise<void> {
    return this.sedimenter.flush();
  }

  private loadSourceCorpus(): Sts2SourceCorpus {
    const base = path.join(this.knowledgeDir, 'sts2_source_index.json');
    const pair = resolveKnowledgeSnapshot(base);
    if (!existsSync(pair.dataPath) || !existsSync(pair.manifestPath)) {
      throw new Error(`本地 STS2 源码索引缺失：${pair.dataPath}`);
    }
    const stamp = pairStamp(pair);
    if (stamp === this.sourceStamp && this.sourceCorpus) return this.sourceCorpus;
    const raw = readFileSync(pair.dataPath);
    const manifest = JSON.parse(readTextFile(pair.manifestPath)) as {
      provider?: string; sha256?: string; entries?: number;
    };
    const corpus = JSON.parse(raw.toString('utf8')) as Sts2SourceCorpus;
    if (manifest.provider !== 'sts2_source' || manifest.sha256 !== sha256(raw)
      || corpus.provider !== 'sts2_source' || !Array.isArray(corpus.entries)
      || corpus.entries.length !== manifest.entries) {
      throw new Error('本地 STS2 源码索引 SHA-256 或结构校验失败');
    }
    if (this.verifyGameVersion && corpus.source.game_dir && existsSync(corpus.source.game_dir)) {
      const releasePath = path.join(corpus.source.game_dir, 'release_info.json');
      const pckPath = path.join(corpus.source.game_dir, 'SlayTheSpire2.pck');
      if (existsSync(releasePath) && existsSync(pckPath)) {
        const release = JSON.parse(readTextFile(releasePath)) as { commit?: string; version?: string };
        const pck = statSync(pckPath);
        if (release.commit !== corpus.source.commit || release.version !== corpus.source.version
          || (corpus.source.pck && (pck.size !== corpus.source.pck.size || pck.mtimeMs !== corpus.source.pck.mtime_ms))) {
          throw new Error('游戏版本已更新，需要重新同步 STS2 源码索引');
        }
      }
    }
    this.sourceCorpus = corpus;
    this.sourceStamp = stamp;
    return corpus;
  }

  /**
   * 反查表：目标条目 id → 源码中直接引用它的条目。
   * `related_mechanics` 只记正向边（自己引用了谁），反查要倒着聚合；depth=1 才是本条目自身源码里的引用，
   * depth=2 是经中间条目传递的二级关联，算进来会把无关的牌当成施加者。
   */
  private referrerIndex(corpus: Sts2SourceCorpus): Map<string, Sts2SourceReferrer[]> {
    if (this.referrerStamp === this.sourceStamp && this.referrers) return this.referrers;
    const index = new Map<string, Sts2SourceReferrer[]>();
    for (const entry of corpus.entries) {
      for (const related of entry.related_mechanics ?? []) {
        if (related.depth !== 1 || !related.id) continue;
        const list = index.get(related.id) ?? [];
        if (!list.some(item => item.id === entry.id)) list.push({ id: entry.id, title: entry.title, kind: entry.kind });
        index.set(related.id, list);
      }
    }
    this.referrers = index;
    this.referrerStamp = this.sourceStamp;
    return index;
  }

  /** 反查行的可读形式：超过上限只报总数，避免高频状态（如力量）把回执撑满。 */
  private formatReferrers(refs: Sts2SourceReferrer[]): string {
    if (!refs.length) return '';
    const shown = refs.slice(0, 12)
      .map(ref => `${ref.title}（${ref.id}，${STS2_SOURCE_KINDS[ref.kind] ?? ref.kind}）`);
    const rest = refs.length - shown.length;
    return `源码中直接引用此条目的条目（同版本，可作施加者/来源线索）：${shown.join('、')}${rest > 0 ? `，另有 ${rest} 条未列出` : ''}。`;
  }

  private loadBuildPack(): Sts2BuildPack {
    const base = path.join(this.knowledgeDir, 'sts2_build_index.json');
    const pair = resolveKnowledgeSnapshot(base);
    if (!existsSync(pair.dataPath) || !existsSync(pair.manifestPath)) {
      throw new Error(`本地 STS2 构筑索引缺失：${pair.dataPath}`);
    }
    const stamp = pairStamp(pair);
    if (stamp === this.buildStamp && this.buildPack) return this.buildPack;
    const raw = readFileSync(pair.dataPath);
    const manifest = JSON.parse(readTextFile(pair.manifestPath)) as { provider?: string; sha256?: string };
    const pack = JSON.parse(raw.toString('utf8')) as Sts2BuildPack;
    if (manifest.provider !== 'sts2_build' || manifest.sha256 !== sha256(raw)
      || pack.provider !== 'sts2_build' || !Array.isArray(pack.modules)) {
      throw new Error('本地 STS2 构筑索引校验失败');
    }
    this.buildPack = pack;
    this.buildStamp = stamp;
    return pack;
  }

  private loadUntappedCardsPack(): Sts2UntappedCardsPack {
    const base = path.join(this.knowledgeDir, 'sts2_untapped_cards.json');
    const pair = resolveKnowledgeSnapshot(base);
    if (!existsSync(pair.dataPath) || !existsSync(pair.manifestPath)) {
      throw new Error(`本地 STS2 Untapped 卡牌统计缺失：${pair.dataPath}`);
    }
    const stamp = pairStamp(pair);
    if (stamp === this.untappedStamp && this.untappedPack) return this.untappedPack;
    const raw = readFileSync(pair.dataPath);
    const manifest = JSON.parse(readTextFile(pair.manifestPath)) as { provider?: string; sha256?: string };
    const pack = JSON.parse(raw.toString('utf8')) as Sts2UntappedCardsPack;
    if (manifest.provider !== 'sts2_untapped_cards' || manifest.sha256 !== sha256(raw)
      || pack.provider !== 'sts2_untapped_cards' || !pack.characters || typeof pack.characters !== 'object') {
      throw new Error('本地 STS2 Untapped 卡牌统计校验失败');
    }
    this.untappedPack = pack;
    this.untappedStamp = stamp;
    this.untappedPercentiles = computeUntappedPoolPercentiles(pack);
    return pack;
  }

  private loadUntappedRelicsPack(): Sts2UntappedRelicsPack {
    const base = path.join(this.knowledgeDir, 'sts2_untapped_relics.json');
    const pair = resolveKnowledgeSnapshot(base);
    if (!existsSync(pair.dataPath) || !existsSync(pair.manifestPath)) {
      throw new Error(`本地 STS2 Untapped 遗物统计缺失：${pair.dataPath}`);
    }
    const stamp = pairStamp(pair);
    if (stamp === this.untappedRelicsStamp && this.untappedRelicsPack) return this.untappedRelicsPack;
    const raw = readFileSync(pair.dataPath);
    const manifest = JSON.parse(readTextFile(pair.manifestPath)) as { provider?: string; sha256?: string };
    const pack = JSON.parse(raw.toString('utf8')) as Sts2UntappedRelicsPack;
    if (manifest.provider !== 'sts2_untapped_relics' || manifest.sha256 !== sha256(raw)
      || pack.provider !== 'sts2_untapped_relics' || !pack.relics || typeof pack.relics !== 'object') {
      throw new Error('本地 STS2 Untapped 遗物统计校验失败');
    }
    this.untappedRelicsPack = pack;
    this.untappedRelicsStamp = stamp;
    return pack;
  }

  private loadSpireCodexRelicsPack(): Sts2SpireCodexRelicsPack | null {
    const base = path.join(this.knowledgeDir, 'sts2_spirecodex_relics.json');
    const pair = resolveKnowledgeSnapshot(base);
    if (!existsSync(pair.dataPath) || !existsSync(pair.manifestPath)) return null;
    const stamp = pairStamp(pair);
    if (stamp === this.spireCodexRelicsStamp && this.spireCodexRelicsPack) return this.spireCodexRelicsPack;
    const raw = readFileSync(pair.dataPath);
    const manifest = JSON.parse(readTextFile(pair.manifestPath)) as { provider?: string; sha256?: string };
    const pack = JSON.parse(raw.toString('utf8')) as Sts2SpireCodexRelicsPack;
    if (manifest.provider !== 'sts2_spirecodex_relics' || manifest.sha256 !== sha256(raw)
      || pack.provider !== 'sts2_spirecodex_relics' || !pack.relics || typeof pack.relics !== 'object') {
      throw new Error('本地 STS2 Spire Codex 遗物统计校验失败');
    }
    this.spireCodexRelicsPack = pack;
    this.spireCodexRelicsStamp = stamp;
    return pack;
  }

  private loadSpireCodexEventsPack(): Sts2SpireCodexEventsPack | null {
    const base = path.join(this.knowledgeDir, 'sts2_spirecodex_events.json');
    const pair = resolveKnowledgeSnapshot(base);
    if (!existsSync(pair.dataPath) || !existsSync(pair.manifestPath)) return null;
    const stamp = pairStamp(pair);
    if (stamp === this.spireCodexEventsStamp && this.spireCodexEventsPack) return this.spireCodexEventsPack;
    const raw = readFileSync(pair.dataPath);
    const manifest = JSON.parse(readTextFile(pair.manifestPath)) as { provider?: string; sha256?: string };
    const pack = JSON.parse(raw.toString('utf8')) as Sts2SpireCodexEventsPack;
    if (manifest.provider !== 'sts2_spirecodex_events' || manifest.sha256 !== sha256(raw)
      || pack.provider !== 'sts2_spirecodex_events' || !pack.events || typeof pack.events !== 'object') {
      throw new Error('本地 STS2 Spire Codex 事件统计校验失败');
    }
    this.spireCodexEventsPack = pack;
    this.spireCodexEventsStamp = stamp;
    return pack;
  }

  private loadFaqPack(): Sts2FaqPack {
    const faqPath = path.join(this.knowledgeDir, 'sts2WorkshopModFaqs.json');
    if (!existsSync(faqPath)) {
      throw new Error(`本地 STS2 Mod FAQ 文件缺失：${faqPath}`);
    }
    const stat = statSync(faqPath);
    const stamp = `${stat.size}:${stat.mtimeMs}`;
    if (stamp === this.faqStamp && this.faqPack) return this.faqPack;
    const data = JSON.parse(readTextFile(faqPath)) as Sts2FaqPack;
    if ((data.provider !== 'sts2_workshop_mod_faqs' && data.provider !== 'sts2_workshop_faq') || !Array.isArray(data.mods)) {
      throw new Error('STS2 Mod FAQ 数据格式无效');
    }
    this.faqPack = data;
    this.faqStamp = stamp;
    return data;
  }

  private searchVerifiedFindings(query: string, sourceCommit: string, limit = 2): Sts2VerifiedFinding[] {
    if (!sourceCommit) return [];
    try {
      return this.findingsStore.search(query, sourceCommit, limit);
    } catch {
      return [];
    }
  }

  /** 百科页快照，按 `size:mtime` 热加载；仅供实体词表与源码未命中时的兜底检索使用。 */
  private loadWikiPages(): Array<{ title: string; content: string }> {
    const wikiPath = path.join(this.knowledgeDir, 'sts2_knowledge_index.json');
    if (!existsSync(wikiPath)) return [];
    const stat = statSync(wikiPath);
    const stamp = `${stat.size}:${stat.mtimeMs}`;
    if (this.wikiPagesCache && this.wikiPagesCache.stamp === stamp) return this.wikiPagesCache.pages;
    const wiki = JSON.parse(readTextFile(wikiPath)) as { pages?: Array<{ title?: string; content?: string }> };
    const pages = (wiki.pages || [])
      .map(page => ({ title: String(page.title || '').trim(), content: String(page.content || '').trim() }))
      .filter(page => Boolean(page.title) && Boolean(page.content));
    this.wikiPagesCache = { stamp, pages };
    return pages;
  }

  /**
   * 源码语料里没有的对象（概念词条、补丁日志）只存在于百科页：按标题字面、版本号与二元组重叠检索。
   * 命中只作背景资料，不作为机制或数值证据。
   */
  private searchWikiPages(query: string, limit: number): Array<{ title: string; matchType: string; excerpt: string }> {
    const text = normalizeQuery(query);
    if (!text) return [];
    const pages = this.loadWikiPages();
    if (!pages.length) return [];
    const versions = (query.match(/\d+\.\d+(?:\.\d+)?/gu) ?? []).map(v => v.toLowerCase());
    const queryTokens = new Set(faqTokens(query));
    const scored: Array<{ title: string; matchType: string; score: number; content: string }> = [];
    for (const page of pages) {
      const title = normalizeQuery(page.title);
      if (title.length < 2) continue;
      const exact = title === text;
      // 版本号只认标题命中：「0.103.2 改了哪些」要能落到对应补丁日志。
      const versionHit = versions.some(v => v.length >= 3 && page.title.toLowerCase().includes(v));
      const contained = text.includes(title) || (title.length >= 4 && title.includes(text));
      if (!exact && !contained && !versionHit) continue;
      scored.push({
        title: page.title,
        matchType: exact || versionHit ? 'exact' : 'mentioned',
        score: exact ? 100 : versionHit ? 80 : 60 + title.length,
        content: page.content,
      });
    }
    if (!scored.length) {
      // 标题没对上时退回二元组重叠，容忍「这个数值哪个版本改的」这类描述式提问。
      for (const page of pages) {
        const shared = faqTokens(page.title).filter(token => queryTokens.has(token)).length;
        if (shared >= 2) {
          scored.push({ title: page.title, matchType: 'candidate', score: shared * 6, content: page.content });
        }
      }
    }
    return scored
      .sort((a, b) => b.score - a.score || a.title.localeCompare(b.title))
      .slice(0, Math.max(1, limit))
      .map(({ title, matchType, content }) => ({ title, matchType, excerpt: content.slice(0, 1200) }));
  }

  /** 返回卡牌/实体目录，供 `sts2_plan_trial` 校验试行目标。 */
  getCatalog(): Array<{ id: string; kind: string; title: string; aliases: string[] }> {
    const corpus = this.loadSourceCorpus();
    return corpus.entries.map(({ id, kind, title, aliases }) => ({ id, kind, title, aliases }));
  }

  private entityLexiconCache?: Array<{
    key: string;
    id: string;
    kind: string;
    title: string;
    summary: string;
    names: Array<{ norm: string; ascii: boolean; isShort: boolean }>;
  }>;

  private loadEntityLexicon() {
    if (this.entityLexiconCache) return this.entityLexiconCache;
    const allowedKinds = new Set([
      'cards', 'relics', 'powers', 'potions', 'enchantments', 'events', 'monsters', 'characters', 'orbs', 'afflictions',
    ]);
    const stopWords = new Set([
      '打击', '防御', '休息', '商店', '事件', '卡牌', '遗物', '药水', '怪物', '角色', '升级', '随机',
      '伤害', '格挡', '费用', '抽牌', '弃牌', '消耗', '虚无', '保留', '固有', '力量', '敏捷', '集中',
      '中毒', '虚弱', '易伤', '恐惧', '愤怒', '闪电', '火焰', '诅咒', '状态', '金币', '生命', '死亡',
      '胜利', '失败', '攻击', '技能', '能力', '祝福', '净化', '删除', '变化', '复制', '探索', '战斗',
      '精英', '首领', '普通', '稀有', '罕见', '初始', '无色', '测试', '弃用', 'sl',
    ]);
    const entries: Array<{
      key: string;
      id: string;
      kind: string;
      title: string;
      summary: string;
      names: Array<{ norm: string; ascii: boolean; isShort: boolean }>;
    }> = [];
    const seenKeys = new Set<string>();
    const addNames = (rawNames: string[]) => {
      const out: Array<{ norm: string; ascii: boolean; isShort: boolean }> = [];
      for (const raw of rawNames) {
        const norm = raw.trim().toLowerCase();
        if (norm.length < 2 || /^\d+$/u.test(norm) || stopWords.has(norm)) continue;
        const ascii = /^[a-z0-9_ ]+$/u.test(norm);
        const isShort = ascii ? norm.length <= 4 : norm.length <= 2;
        out.push({ norm, ascii, isShort });
      }
      return out;
    };

    try {
      for (const item of this.loadSourceCorpus().entries) {
        if (!allowedKinds.has(item.kind)) continue;
        const key = `${item.kind}:${item.id}`;
        if (seenKeys.has(key)) continue;
        const names = addNames([item.title, ...(item.aliases || [])]);
        if (!names.length) continue;
        seenKeys.add(key);
        entries.push({
          key,
          id: item.id,
          kind: item.kind,
          title: item.title,
          summary: summarizeSourceEntry(item.content).slice(0, 320),
          names,
        });
      }
    } catch {
      // 源码索引缺失时词表为空，实体识别整体降级
    }

    // 百科页刻意不进词表：它们的标题多是日常汉语词（准备、继续、锁定、未知、强化、回复、分数、徽章…），
    // 混进词表会让「我准备抓牌了」被判成在聊一张叫「准备」的牌，并把无关页面注入上下文。
    // 百科内容仍可由 `querySts2Source` 在源码未命中时按需检索。

    entries.sort((a, b) => b.title.length - a.title.length);
    this.entityLexiconCache = entries;
    return entries;
  }

  getFindingsStore(): Sts2FindingsStore {
    return this.findingsStore;
  }

  /**
   * 把一次机制纠错沉淀成可检索结论。
   *
   * 群聊问答走 `querySts2Source` 的结论库分支，而活手册只有局内决策读
   * （`listEntityNotesForDecision` 的唯一调用点在 `local-decision.ts`）。
   * 所以只写活手册的纠正在群里永远召回不到，核实之后必须同时落这里。
   *
   * `confirm` 为 true 时直接标 verified（源码核验已给出定论）；为 false 时只留 candidate，
   * 交给 Dream 后的 `verifyCandidateFindings` 用 flow 级证据复核后晋升。
   */
  recordCorrectionFinding(input: {
    question: string;
    summary: string;
    keywords?: string[];
    evidenceRefs?: string[];
    confirm?: boolean;
    evidence?: string;
  }): Sts2VerifiedFinding | null {
    let source: { version?: string; commit?: string } | undefined;
    try {
      source = this.loadSourceCorpus().source;
    } catch {
      return null; // 没有源码索引就没有版本锚，不写无法门控的结论
    }
    if (!source?.version || !source.commit) return null;
    const saved = this.findingsStore.save({
      question: input.question,
      summary: input.summary,
      ...(input.keywords?.length ? { keywords: input.keywords } : {}),
      ...(input.evidenceRefs?.length ? { evidence_refs: input.evidenceRefs } : {}),
      source_version: source.version,
      source_commit: source.commit,
      ...(input.confirm ? {} : { keepVerifiedTarget: true }),
    });
    if (!saved) return null;
    if (!input.confirm) return saved;
    // save() 一律产出 candidate，且命中同主题条目时会把已核实条目降级；这里立刻翻回 verified。
    return this.findingsStore.applyVerificationResult(saved.id, {
      verdict: 'confirmed',
      ...(input.evidence ? { evidence: input.evidence } : {}),
    }) ?? saved;
  }

  /** 零模型开销实体直查；与 `POST /sts2/knowledge/match` 同返回结构。 */
  matchEntities(text: string, limit = 6): { items: Array<{ id: string; kind: string; title: string; summary: string }> } {
    const rawText = String(text || '').slice(0, 4000);
    if (!rawText.trim()) return { items: [] };
    const safeLimit = Math.max(1, Math.min(10, Math.floor(limit) || 6));
    const lexicon = this.loadEntityLexicon();
    if (!lexicon.length) return { items: [] };

    const lowerText = rawText.toLowerCase();
    const hasGameContext = /(?:杀戮尖塔|尖塔|sts2|遗物|卡牌|卡组|牌|卡|药水|事件|词条|机制|效果|数值|选项|触发|升级|结算|回合|boss|精英|商店|篝火|涅奥|牌池|流派|攻略|图鉴|怎么|什么|啥)/iu.test(rawText);
    const seen = new Set<string>();
    const seenTitles = new Set<string>();
    const items: Array<{ id: string; kind: string; title: string; summary: string }> = [];

    for (const item of lexicon) {
      if (items.length >= safeLimit) break;
      if (seen.has(item.key) || seenTitles.has(item.title)) continue;
      const hit = item.names.some(({ norm, ascii, isShort }) => {
        if (isShort && !hasGameContext) return false;
        if (ascii) {
          const escaped = norm.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
          return new RegExp(`(?<![a-z0-9_])${escaped}(?![a-z0-9_])`, 'iu').test(lowerText);
        }
        return lowerText.includes(norm);
      });
      if (!hit) continue;
      seen.add(item.key);
      seenTitles.add(item.title);
      items.push({
        id: item.id,
        kind: item.kind,
        title: item.title,
        summary: item.summary,
      });
    }
    return { items };
  }

  /**
   * 前置确定性路由与单实体事实预取：
   * - 命中 >=2 个不同实体时强制开启深度源码推理模式（forceSourceReasoning）。
   * - 命中实体且有查事实/问效果意图时，代码层直接预取 summary 注入上下文。
   */
  scanEntitiesAndPrefetch(text: string, limit = 6): {
    entities: Array<{ id: string; kind: string; title: string; summary: string }>;
    forceSourceReasoning: boolean;
    prefetchedFacts: Array<{ id: string; kind: string; title: string; summary: string }>;
  } {
    const rawText = String(text || '').trim();
    if (!rawText) return { entities: [], forceSourceReasoning: false, prefetchedFacts: [] };
    const entities = this.matchEntities(rawText, limit).items;
    if (!entities.length) return { entities: [], forceSourceReasoning: false, prefetchedFacts: [] };

    const forceSourceReasoning = entities.length >= 2;
    const hasFactIntent = /(?:有什么|什么|啥|多少|怎么|咋|如何|能否|能不能|可不可以|会不会|是不是|效果|选项|数值|机制|触发|结算|条件|介绍|说明|图鉴|攻略|对比|区别|有用吗|好不好用|强不强|事件|遗物|卡牌|药水)/u.test(rawText);
    const prefetchedFacts: Array<{ id: string; kind: string; title: string; summary: string }> = [];

    if (hasFactIntent || forceSourceReasoning) {
      for (const ent of entities.slice(0, 3)) {
        let summaryText = ent.summary;
        try {
          if (ent.kind !== 'wiki') {
            const rep = this.queryKnowledge({
              query: ent.id || ent.title,
              kind: ent.kind as Sts2KnowledgeQueryArgs['kind'],
              depth: 'summary',
              limit: 1,
            });
            if (rep.status === 'matched' && rep.text.trim()) {
              summaryText = rep.text.slice(0, 1200);
            }
          }
        } catch {
          // 预取失败保留轻量摘要
        }
        prefetchedFacts.push({
          id: ent.id,
          kind: ent.kind,
          title: ent.title,
          summary: summaryText,
        });
      }
    }

    return { entities, forceSourceReasoning, prefetchedFacts };
  }

  /** 查询百科/源码机制/Mod FAQ/构筑先验；`context.conversationId` 用于沉淀本轮源码证据。 */
  queryKnowledge(args: Sts2KnowledgeQueryArgs, context?: { conversationId?: string }): Sts2KnowledgeQueryResponse {
    const query = String(args.query || '').trim();
    if (!query || query.length > 2000) throw new Error('无效的 sts2_knowledge 查询词');
    const provider = args.provider ?? 'sts2';
    const limit = Math.max(1, Math.min(5, Number(args.limit) || 3));

    if (provider === 'faq') {
      return this.queryFaq(query, limit, args.hasImage === true);
    }
    if (provider === 'build') {
      return this.queryBuild(query, limit);
    }
    return this.querySts2Source(query, args.kind, args.depth ?? 'summary', limit, context);
  }

  private queryFaq(query: string, limit: number, hasImage = false): Sts2KnowledgeQueryResponse {
    const data = this.loadFaqPack();
    const text = normalizeFaqText(query);
    const queryTokens = faqTokens(text);
    const visualSymptom = hasImage || [...FAQ_SPECIFIC_SYMPTOMS, ...FAQ_GENERIC_SYMPTOMS].some(signal => text.includes(signal));
    const prepared = data.mods.map(mod => {
      const aliases = [...mod.aliases, ...(mod.topic_aliases || [])]
        .map(alias => normalizeFaqText(alias))
        .filter(alias => alias.length >= 2 && text.includes(alias));
      return {
        mod,
        aliases,
        aliasTokens: [...new Set(aliases.flatMap(alias => faqTokens(alias)))],
        rows: mod.entries.map(entry => {
          const matchText = normalizeFaqText(entry.match_any.join(' '));
          return {
            entry,
            matchText,
            title: normalizeFaqText(entry.title),
            haystack: `${normalizeFaqText(entry.title)} ${matchText}`.trim(),
            symptomFocus: FAQ_GENERIC_SYMPTOMS.filter(signal => matchText.includes(signal)).length,
            hideFocus: FAQ_HIDE_SIGNALS.filter(signal => matchText.includes(signal)).length,
          };
        }),
      };
    });
    const namedMod = prepared.some(row => row.aliases.length > 0);
    const querySpecificSymptoms = FAQ_SPECIFIC_SYMPTOMS.filter(signal => text.includes(signal));
    const allRows = prepared.flatMap(row => row.rows);
    // 按条目出现频率给词面重叠加权：'看不'/'mod' 这类词几乎每条都有，不能和'商店'同权。
    const documentFrequency = new Map<string, number>();
    for (const { haystack } of allRows) {
      for (const token of new Set(faqTokens(haystack))) {
        documentFrequency.set(token, (documentFrequency.get(token) ?? 0) + 1);
      }
    }
    const tokenWeight = (token: string): number => {
      const weight = Math.log(1 + allRows.length / Math.max(1, documentFrequency.get(token) ?? 0));
      return weight * weight;
    };
    const genericTokens = new Set(FAQ_GENERIC_SYMPTOMS.flatMap(signal => faqTokens(normalizeFaqText(signal))));
    const nameTokens = new Set(prepared.flatMap(row => row.mod.aliases.flatMap(alias => faqTokens(normalizeFaqText(alias)))));
    // 稀有实体词：只被一条条目用到、且不是模组名或通用症状的碎片（如「商店」「往昔之章」）。
    const rareTokens = queryTokens.filter(token => documentFrequency.get(token) === 1
      && !genericTokens.has(token) && !nameTokens.has(token));
    const specificQuery = rareTokens.length > 0;
    // 泛化排障问句：没点名模组、没给具体症状或实体。命中短语本身已足够拿分，不靠这档加分。
    const genericQuery = !namedMod && visualSymptom && querySpecificSymptoms.length === 0 && !specificQuery;
    const hits: FaqHit[] = [];

    for (const fact of data.game_facts || []) {
      const score = fact.match_any.filter(m => text.includes(normalizeFaqText(m))).length;
      if (score > 0) {
        hits.push({
          id: fact.id,
          title: `杀戮尖塔 2｜${fact.title}`,
          content: `${fact.content}\n资料来源：${fact.source}。`,
          score: score + 2,
        });
      }
    }
    for (const { mod, aliases, aliasTokens, rows } of prepared) {
      const modMatched = aliases.length > 0;
      for (const { entry, matchText, title, haystack, symptomFocus, hideFocus } of rows) {
        const entryScore = entry.match_any.filter(m => text.includes(normalizeFaqText(m))).length;
        // 标题优先于关键词：问句常直接复述条目标题，而 match_any 只覆盖口语变体。
        const titleScore = title === text ? 30 : title.length >= 2 && title.includes(text) ? 20 : 0;
        const overlapTokens = queryTokens.filter(token => haystack.includes(token));
        const overlap = overlapTokens.reduce((sum, token) => sum + tokenWeight(token), 0);
        const aliasScore = aliasTokens.filter(token => haystack.includes(token))
          .reduce((sum, token) => sum + tokenWeight(token), 0);
        // 多词问句至少要对上两个词才算命中，避免只靠「游戏」「商店」这类单词误召；有截图时放宽到一个词。
        if (!titleScore && !entryScore && !aliasScore
          && overlapTokens.length < (queryTokens.length >= 2 ? (hasImage ? 1 : 2) : 1)) continue;
        const score = titleScore + entryScore * 10
          + Math.min(aliasScore, 4) + Math.min(overlap, 12) + (modMatched ? 1 : 0)
          // 具体症状只按问句里真正出现的给分；通用症状与显隐词的加分封顶 4，
          // 低于一个稀有实词的重叠权重，避免近义词多的条目压过精准命中的条目。
          + querySpecificSymptoms.reduce((sum, signal) => sum + (matchText.includes(signal) ? 8 : 0), 0)
          + rareTokens.reduce((sum, token) => sum + (haystack.includes(token) ? 6 : 0), 0)
          + (genericQuery ? Math.min(symptomFocus, 2) + Math.min(hideFocus, 2) : 0);
        if (score < 4) continue;
        hits.push({
          id: `${mod.id}:${entry.title}`,
          modId: mod.id,
          title: `${mod.name}｜${entry.title}`,
          content: `${entry.content}\n资料核验日期：${data.source_checked_at}。`,
          score,
        });
      }
      if (modMatched && !hits.some(h => h.id.startsWith(`${mod.id}:`))) {
        hits.push({
          id: `${mod.id}:overview`,
          modId: mod.id,
          title: `${mod.name}｜功能概览`,
          content: mod.overview,
          score: 4 + aliases.length,
        });
      }
    }
    // 点名了某个模组就按总分取，未点名时按模组轮询，避免一个模组占满槽位。
    const selection = selectFaqHits(hits, limit, !namedMod);
    const chosen = selection.hits;
    if (!chosen.length) {
      return { query, status: 'not_found', results: [], text: '本次 FAQ 查询没有命中；不代表功能不存在，不补造结论。' };
    }
    const body = chosen.map(c => `- [sts2_workshop_faq] 《${c.title}》\n${c.content}`).join('\n\n').slice(0, 7000);
    return {
      query,
      status: 'matched',
      results: chosen.map(c => ({ id: c.id, title: c.title, kind: 'faq', match_type: 'exact' })),
      text: selection.balanced ? `${FAQ_MOD_AMBIGUOUS_HINT}\n\n${body}` : body,
    };
  }

  /** 只读读取指定职业的流派模块；缺失或该职业暂无模块时安全返回空数组。 */
  listBuildModules(character?: string): Sts2BuildModule[] {
    let pack: Sts2BuildPack;
    try {
      pack = this.loadBuildPack();
    } catch {
      return [];
    }
    const target = normalizeBuildCharacterKey(character);
    if (character && character.trim() && !target) return [];
    if (!target) return pack.modules;
    return pack.modules.filter(mod => normalizeBuildCharacterKey(mod.character) === target);
  }

  private queryBuild(query: string, limit: number): Sts2KnowledgeQueryResponse {
    const pack = this.loadBuildPack();
    const q = normalizeQuery(query);
    const ranked = pack.modules.map(mod => {
      const names = [mod.name, mod.id, mod.character, ...(mod.core || []).map(c => c.name), ...(mod.supports || []).map(s => s.name)];
      let score = 0;
      for (const n of names) {
        const nn = normalizeQuery(n);
        if (!nn) continue;
        if (nn === q) score += 100;
        else if (q.includes(nn) || nn.includes(q)) score += 30;
      }
      return { mod, score };
    }).filter(r => r.score > 0).sort((a, b) => b.score - a.score).slice(0, limit);

    if (!ranked.length) {
      return { query, status: 'not_found', results: [], text: '本次构筑策略检索没有命中；请使用具体流派或核心牌名重查。' };
    }
    const text = ranked.map(({ mod }) => [
      `- [sts2_build] 《${mod.name}》（职业：${mod.character}）`,
      `核心：${(mod.core || []).map(c => c.name).join('、') || '无'}`,
      `配合：${(mod.supports || []).map(s => s.name).join('、') || '无'}`,
      ...(mod.reasons || []),
      mod.limitations ? `边界：${mod.limitations}` : '',
    ].filter(Boolean).join('\n')).join('\n\n').slice(0, 7000);

    return {
      query,
      status: 'matched',
      results: ranked.map(({ mod }) => ({
        id: mod.id,
        title: mod.name,
        kind: 'strategy',
        match_type: 'exact',
        source_version: pack.source_version,
        source_commit: pack.source_commit,
      })),
      text,
    };
  }

  private hookLifecycleCache?: Array<{
    hookName: string;
    phase: string;
    phaseLabel: string;
    order: number;
    callerMethod: string;
    callerFile: string;
    notes: string;
    relativeOrder: string;
  }>;

  private loadHookLifecycle() {
    if (this.hookLifecycleCache) return this.hookLifecycleCache;
    const candidates = [
      path.join(this.knowledgeDir, 'sts2_hook_lifecycle.json'),
      fileURLToPath(new URL('./data/sts2_hook_lifecycle.json', import.meta.url)),
    ];
    for (const filePath of candidates) {
      if (!existsSync(filePath)) continue;
      try {
        const parsed = JSON.parse(readTextFile(filePath)) as { hooks?: Sts2LocalKnowledge['hookLifecycleCache'] };
        if (Array.isArray(parsed.hooks)) {
          this.hookLifecycleCache = parsed.hooks;
          return this.hookLifecycleCache;
        }
      } catch {
        // 损坏文件跳过，尝试下一个回退路径
      }
    }
    this.hookLifecycleCache = [];
    return this.hookLifecycleCache;
  }

  private annotateHookLifecycle(codeText: string): string {
    if (!codeText) return '';
    const hooks = this.loadHookLifecycle();
    if (!hooks.length) return '';
    const hits = hooks
      .filter(h => new RegExp(`\\b${h.hookName}\\b`, 'u').test(codeText))
      .sort((a, b) => a.order - b.order)
      .slice(0, 4);
    if (!hits.length) return '';
    const lines = hits.map(h =>
      `- ${h.hookName}（#${h.order}｜${h.phaseLabel}｜调度：${h.callerMethod}）：${h.relativeOrder}；${h.notes}`,
    );
    return `[Hook 生命周期时序]\n${lines.join('\n')}`;
  }

  private querySts2Source(
    query: string,
    requestedKind: string | undefined,
    depth: 'summary' | 'implementation' | 'flow',
    limit: number,
    context?: { conversationId?: string },
  ): Sts2KnowledgeQueryResponse {
    if (requestedKind !== undefined && !Object.hasOwn(STS2_SOURCE_KINDS, requestedKind)) {
      throw new Error(`无效的查询类别：${requestedKind}`);
    }
    const corpus = this.loadSourceCorpus();
    const methodQuery = query.match(/^([A-Z]\w*)\.(\w+)(?:#([1-9]\d*))?$/u);
    if (methodQuery && corpus.support?.[methodQuery[1]]) {
      if (requestedKind && requestedKind !== 'interactions') {
        return { query, status: 'not_found', results: [], text: '方法查询仅属于 interactions 类别。' };
      }
      const [, owner, method, index] = methodQuery;
      let declaredOn = owner;
      let item = corpus.support[owner];
      const lineage = new Set([owner]);
      while (!item.methods[method] && item.base_type && !lineage.has(item.base_type) && corpus.support[item.base_type]) {
        declaredOn = item.base_type;
        lineage.add(declaredOn);
        item = corpus.support[declaredOn];
      }
      const codes = item.methods[method];
      if (!codes || (index && !codes[Number(index) - 1])) {
        return { query, status: 'not_found', results: [], text: '同版本索引未提供该方法或重载，尚未取得证据。' };
      }
      const selected = index ? [Number(index) - 1] : codes.map((_, i) => i);
      const chunks: string[] = [];
      let size = 0;
      for (const i of selected) {
        const header = `实现源码：${item.source_path}\n方法重载 ${owner}.${method}#${i + 1}\n`;
        const body = codes[i];
        const room = 6000 - size - header.length;
        if (room <= 200) break;
        // 单个重载超过预算时截断而非跳过：只回表头等于没有证据。
        const truncated = body.length > room;
        const chunk = truncated
          ? `${header}${body.slice(0, room)}\n…（本重载共 ${body.length} 字符，已截断；全文用 sts2_source_code read_method 读取）`
          : `${header}${body}`;
        chunks.push(chunk);
        size += chunk.length;
      }
      const id = `${owner}.${method}${index ? `#${index}` : ''}`;
      return {
        query,
        status: 'matched',
        results: [{
          id,
          title: id,
          kind: 'interactions',
          depth: 'implementation',
          match_type: 'exact',
          source_version: corpus.source.version,
          source_commit: corpus.source.commit,
        }],
        text: `同版本方法证据：${id}；声明于 ${declaredOn}，共 ${codes.length} 个重载。\n\n${chunks.join('\n\n')}`.slice(0, 7000),
      };
    }

    const text = normalizeQuery(query);
    const inferredKind = requestedKind && STS2_SOURCE_KINDS[requestedKind] ? requestedKind : null;
    const scored = corpus.entries.map(entry => {
      const names = [entry.title, entry.id, ...(entry.aliases || [])].map(normalizeQuery);
      const exact = names.includes(text);
      const contained = names.some(n => n.length >= 2 && text.includes(n));
      const partial = names.some(n => text.length >= 2 && n.includes(text));
      const score = exact ? 100 : contained ? 60 + Math.max(...names.filter(n => text.includes(n)).map(n => n.length)) : partial ? 20 : 0;
      return { entry, exact, contained, score };
    })
      .filter(r => r.score > 0)
      .sort((a, b) => b.score - a.score || Number(b.entry.kind === 'cards') - Number(a.entry.kind === 'cards') || a.entry.id.localeCompare(b.entry.id));
    const kindScoped = inferredKind ? scored.filter(r => r.entry.kind === inferredKind) : scored;
    // 名称对上了、只是类别猜错时仍要给出条目：状态被当成怪物查是常见误判，回 not_found 会让她以为不存在。
    const kindFallback = Boolean(inferredKind) && !kindScoped.length && scored.length > 0;
    let ranked = kindFallback ? scored : kindScoped;

    // 精确与子串均未命中时，按编辑距离做模糊兜底，容忍单个错别字（如“铅质镇纸”->“铅制镇纸”）。
    if (!ranked.length && text.length >= 2) {
      const fuzzyScored = corpus.entries.map(entry => {
        const names = [entry.title, entry.id, ...(entry.aliases || [])].map(normalizeQuery).filter(n => n.length >= 2);
        let best = 0;
        for (const n of names) {
          const maxLen = Math.max(text.length, n.length);
          const dist = levenshteinDistance(text, n);
          const sim = 1 - dist / maxLen;
          if (dist <= 1 || (maxLen >= 4 && sim >= 0.65)) {
            best = Math.max(best, Math.round(sim * 50));
          }
        }
        return { entry, exact: false, contained: false, score: best };
      })
        .filter(r => r.score > 0)
        .sort((a, b) => b.score - a.score || a.entry.id.localeCompare(b.entry.id));
      const fuzzyScoped = inferredKind ? fuzzyScored.filter(r => r.entry.kind === inferredKind) : fuzzyScored;
      ranked = fuzzyScoped.length ? fuzzyScoped : fuzzyScored;
    }

    const exactMatches = ranked.filter(r => r.exact);
    const idMatches = exactMatches.filter(r => normalizeQuery(r.entry.id) === text);
    const matches = idMatches.length ? idMatches : exactMatches.length ? exactMatches : ranked;

    const picked: Array<{
      entry: Sts2SourceEntry;
      matchType: string;
      text: string;
      flowCoverage?: { expanded: string[]; unexpanded: string[] };
      detailOmitted?: string;
    }> = [];

    const flowPaths: string[] = [];
    for (const row of matches) {
      if (picked.some(p => p.entry.title === row.entry.title && p.entry.kind === row.entry.kind)) continue;
      const poolSummary = row.entry.kind === 'characters'
        ? buildCharacterPoolSummary(corpus, row.entry.id, row.entry.title)
        : '';
      const summary = summarizeSourceEntry(row.entry.content);
      const maxImplChars = Math.max(2000, 6000 - (poolSummary ? poolSummary.length + 2 : 0));
      const impl = projectImplementation(row.entry.content, summary, maxImplChars);
      const flow = depth === 'flow'
        ? buildSourceFlowContext(corpus, [row.entry], Math.max(0, maxImplChars - impl.content.length))
        : null;
      if (flow) flowPaths.push(...flow.paths, ...(row.entry.source_paths ?? []));
      const baseText = depth === 'summary' ? summary : impl.content + (flow?.content ?? '');
      const rawBodyText = poolSummary
        ? [summary, poolSummary, depth === 'summary' ? '' : baseText.slice(summary.length).trim()].filter(Boolean).join('\n\n')
        : baseText;
      const hookAnnotation = depth !== 'summary' ? this.annotateHookLifecycle(rawBodyText) : '';
      const bodyText = hookAnnotation ? `${hookAnnotation}\n\n${rawBodyText}` : rawBodyText;
      picked.push({
        entry: row.entry,
        matchType: row.exact ? 'exact' : row.contained ? 'mentioned' : 'candidate',
        text: bodyText,
        ...(flow ? { flowCoverage: { expanded: flow.expanded, unexpanded: flow.unexpanded } } : {}),
        ...(depth !== 'summary' && impl.omitted.length ? { detailOmitted: `未展开完整代码块：${impl.omitted.join('；')}` } : {}),
      });
      if (picked.length >= limit) break;
    }

    const verifiedHits = this.searchVerifiedFindings(query, corpus.source.commit, 2);
    // 源码语料没有的对象（概念词条、补丁日志）只在百科页里：命中时明确标注为非源码证据返回，
    // 避免把「源码查不到」误当成「游戏里不存在」，同时不污染源码证据链。
    // 源码只给出 candidate（模糊/向量兜底）时也算未命中——那批候选往往只是共享关键词的噪声条目。
    const sourceMissed = !picked.length || picked.every(p => p.matchType === 'candidate');
    if (sourceMissed && !verifiedHits.length) {
      const wikiHits = this.searchWikiPages(query, limit);
      if (wikiHits.length) {
        return {
          query,
          status: 'matched',
          results: wikiHits.map(page => ({
            id: `wiki:${page.title}`,
            title: page.title,
            kind: 'wiki',
            depth: 'summary',
            match_type: page.matchType,
          })),
          text: [
            '【百科词条（wiki，非源码证据）：机制细节与数值仍需用同版本源码核实；补丁日志可用于确认某个改动出现在哪个版本】',
            ...wikiHits.map(page => `- 《${page.title}》\n${page.excerpt}`),
          ].join('\n\n').slice(0, 7000),
        };
      }
    }
    const baseStatus = !picked.length ? 'not_found'
      : picked.every(p => p.matchType === 'candidate') ? 'candidate' : 'matched';
    const status = baseStatus === 'matched' || verifiedHits.length > 0 ? 'matched' : baseStatus;

    if (baseStatus === 'candidate' && verifiedHits.length === 0) {
      const dirLines = picked.map(p => `- [${p.entry.kind}] ${p.entry.title} (id: ${p.entry.id})：${candidateBrief(p.entry.content)}`);
      return {
        query,
        status: 'candidate',
        results: picked.map(p => ({
          id: p.entry.id, title: p.entry.title, kind: p.entry.kind, match_type: p.matchType,
          summary: candidateBrief(p.entry.content),
        })),
        text: `【候选条目目录（未精确命中，请用具体 id 或名称重查）】\n${dirLines.join('\n')}`.slice(0, 7000),
      };
    }

    const verifiedText = verifiedHits.length
      ? `【同版本已核实机制】\n${verifiedHits.map(v => [
        `- 《${v.question}》`,
        v.summary,
        `版本：${v.source_version} / ${v.source_commit}`,
        v.evidence_refs?.length ? `源码依据：${v.evidence_refs.join('、')}` : '',
      ].filter(Boolean).join('\n')).join('\n\n')}`
      : '';

    const referrerIndex = this.referrerIndex(corpus);
    const renderedEntries = picked.map(p => {
      const m = p.entry.facts?.monster;
      const referrers = this.formatReferrers(referrerIndex.get(p.entry.id) ?? []);
      const meta = [
        `类别：${STS2_SOURCE_KINDS[p.entry.kind] ?? p.entry.kind} (${p.entry.id})`,
        `版本：${corpus.source.version} / ${corpus.source.commit}`,
        p.detailOmitted ?? '',
        m ? `怪物覆盖：hp=${Boolean(m.hp?.min && m.hp?.max)} encounters=${(m.encounters?.length ?? 0) > 0}` : '',
      ].filter(Boolean).join('\n');
      return `- [sts2_source] 《${p.entry.title}》\n${p.text}${referrers ? `\n${referrers}` : ''}\n${meta}`;
    }).join('\n\n');

    const mechanicBullets = new Set<string>();
    const matchTexts = [query, ...picked.map(p => `${p.entry.title} ${p.entry.id}`)];
    for (const note of this.selectMechanicNotes(matchTexts)) {
      mechanicBullets.add(note);
    }
    for (const p of picked) {
      if (p.entry.kind !== 'enchantments') continue;
      for (const line of this.renderEnchantEntrySemantics(p.entry, corpus)) {
        mechanicBullets.add(`【${p.entry.title || p.entry.id}（${p.entry.id}）】${line}`);
      }
    }
    const mechanicHighlightsText = mechanicBullets.size
      ? `【机制核验要点】\n${[...mechanicBullets].map(line => `- ${line}`).join('\n')}`
      : '';

    const kindNote = kindFallback
      ? `（${STS2_SOURCE_KINDS[inferredKind ?? ''] ?? inferredKind}类别下没有同名条目，以下为其他类别，实际类别以条目末尾标注为准）`
      : '';
    const fullText = [
      kindNote,
      verifiedText,
      mechanicHighlightsText,
      renderedEntries || (verifiedText ? '' : `本轮查询未命中：${query}。缺口不代表不存在，具体机制与数值保持未知。`),
    ]
      .filter(Boolean)
      .join('\n\n')
      .slice(0, 7000);

    const results = [
      ...verifiedHits.map(v => ({
        id: v.id, title: v.question, kind: 'interactions', depth: 'summary', match_type: 'exact',
        source_version: v.source_version, source_commit: v.source_commit,
      })),
      ...picked.map(p => ({
        id: p.entry.id,
        title: p.entry.title,
        kind: p.entry.kind,
        depth,
        match_type: p.matchType,
        source_version: corpus.source.version,
        source_commit: corpus.source.commit,
        ...(p.flowCoverage ? { flow_coverage: p.flowCoverage } : {}),
      })),
    ];

    // 只有 flow 深度真正展开过源码路径时才沉淀；summary 深度没有可引用的文件依据。
    if (depth === 'flow' && status === 'matched' && context?.conversationId) {
      this.sedimenter.record({
        conversationId: context.conversationId,
        question: query,
        answer: fullText,
        refs: [...new Set(flowPaths)],
        sourceVersion: corpus.source.version,
        sourceCommit: corpus.source.commit,
      });
    }

    return { query, status, results, text: fullText };
  }

  /** 部署知识目录内的同版本源码快照；索引记录的 source_dir 只是构建时的绝对路径，不保证可迁移。 */
  private localSourceSnapshot(version: string, commit: string): string {
    if (!version || !commit) return '';
    const dir = path.join(this.knowledgeDir, 'sources', `${version}-${commit}`);
    return existsSync(dir) ? dir : '';
  }

  /** 执行本地反编译 C# 源码检索；`context.conversationId` 用于沉淀本轮源码证据。 */
  async querySourceCode(args: Sts2SourceCodeActionArgs, context?: { conversationId?: string }): Promise<{
    status: 'ok';
    action: Sts2SourceCodeActionArgs['action'];
    data: Record<string, unknown>;
    text: string;
  }> {
    let corpusEntries: Sts2SourceEntry[] = [];
    let corpusSourceDir = '';
    let snapshotDir = '';
    let sourceVersion = '';
    let sourceCommit = '';
    try {
      const corpus = this.loadSourceCorpus();
      corpusEntries = corpus.entries;
      corpusSourceDir = corpus.source.source_dir;
      snapshotDir = this.localSourceSnapshot(corpus.source.version, corpus.source.commit);
      sourceVersion = corpus.source.version;
      sourceCommit = corpus.source.commit;
    } catch {
      // 允许无索引时仅凭 sourceCodeDir 进行 list/grep/read/outline/read_method
    }
    const rootDir = path.resolve(
      this.explicitSourceCodeDir || process.env.STS2_SOURCE_ROOT || snapshotDir
        || corpusSourceDir || path.join(this.knowledgeDir, 'sources'),
    );
    const data = await executeLocalSourceCodeAction(rootDir, args, corpusEntries);
    const text = renderSourceCodeResult(data);
    if (SOURCE_EVIDENCE_ACTIONS.has(args.action) && context?.conversationId) {
      const ref = args.path
        ? (args.method_name ? `${args.path}:${args.method_name}` : args.path)
        : String(args.query ?? args.pattern ?? '').trim();
      this.sedimenter.record({
        conversationId: context.conversationId,
        question: String(args.query ?? args.path ?? args.pattern ?? '').trim(),
        answer: text,
        refs: ref ? [ref] : [],
        sourceVersion,
        sourceCommit,
      });
    }
    return {
      status: 'ok',
      action: args.action,
      data,
      text,
    };
  }
}

const sharedMatcherCache = new Map<string, Sts2LocalKnowledge>();

/** 供 Persona 聊天前零模型开销直查 STS2 实体；不依赖任何 World 实例或 HTTP 服务。 */
export function matchSts2EntitiesFromKnowledgeDir(
  knowledgeDir: string,
  text: string,
  limit = 6,
): Array<{ id: string; kind: string; title: string; summary: string }> {
  return scanSts2EntitiesAndPrefetch(knowledgeDir, text, limit).entities;
}

/** 按已命中的实体列表直接预取 summary 或 flow 摘要（自动含 Hook 时序标注），供 fact/mechanic 档位使用。 */
export function prefetchSts2FactsByEntities(
  knowledgeDir: string,
  entities: ReadonlyArray<{ id: string; kind: string; title: string; summary: string }>,
  maxEntities = 3,
  depth: 'summary' | 'flow' = 'summary',
  maxTotalChars = depth === 'flow' ? 5000 : 3600,
): Array<{ id: string; kind: string; title: string; summary: string }> {
  if (!knowledgeDir || !existsSync(knowledgeDir) || !entities.length) return [];
  const key = path.resolve(knowledgeDir);
  let instance = sharedMatcherCache.get(key);
  if (!instance) {
    instance = new Sts2LocalKnowledge({ knowledgeDir: key, verifyGameVersion: false });
    sharedMatcherCache.set(key, instance);
  }
  const prefetched: Array<{ id: string; kind: string; title: string; summary: string }> = [];
  let totalChars = 0;
  for (const ent of entities.slice(0, maxEntities)) {
    if (totalChars >= maxTotalChars) break;
    let summaryText = ent.summary;
    try {
      if (ent.kind !== 'wiki') {
        const rep = instance.queryKnowledge({
          query: ent.id || ent.title,
          kind: ent.kind as Sts2KnowledgeQueryArgs['kind'],
          depth,
          limit: 1,
        });
        if (rep.status === 'matched' && rep.text.trim()) {
          const perCap = depth === 'flow' ? Math.min(2600, maxTotalChars - totalChars) : Math.min(1200, maxTotalChars - totalChars);
          summaryText = rep.text.length > perCap ? `${rep.text.slice(0, Math.max(0, perCap - 12))}\n…（已截断）` : rep.text;
        }
      }
    } catch {
      // 预取失败保留轻量摘要
    }
    totalChars += summaryText.length;
    prefetched.push({ id: ent.id, kind: ent.kind, title: ent.title, summary: summaryText });
  }
  return prefetched;
}

/** 供 Persona 聊天前进行实体词表扫描、多实体深度推理路由与单实体事实预取。 */
export function scanSts2EntitiesAndPrefetch(
  knowledgeDir: string,
  text: string,
  limit = 6,
): {
  entities: Array<{ id: string; kind: string; title: string; summary: string }>;
  forceSourceReasoning: boolean;
  prefetchedFacts: Array<{ id: string; kind: string; title: string; summary: string }>;
} {
  if (!knowledgeDir || !existsSync(knowledgeDir)) {
    return { entities: [], forceSourceReasoning: false, prefetchedFacts: [] };
  }
  const key = path.resolve(knowledgeDir);
  let instance = sharedMatcherCache.get(key);
  if (!instance) {
    instance = new Sts2LocalKnowledge({ knowledgeDir: key, verifyGameVersion: false });
    sharedMatcherCache.set(key, instance);
  }
  return instance.scanEntitiesAndPrefetch(text, limit);
}

/**
 * Dream 阶段独立交叉核验：
 * 从 candidate 条目中拉取最多 maxCandidates 条，强制比对真实 flow 源码与 Hook 时序表，
 * 执行 confirmed -> verified / contradicted -> rejected / uncertain -> candidate(+1) 三态流转。
 */
export async function verifyCandidateFindings(opts: {
  knowledgeDir: string;
  verifyWithLlm: (prompt: string) => Promise<string>;
  maxCandidates?: number;
}): Promise<{ checked: number; verified: number; rejected: number; uncertain: number }> {
  const stats = { checked: 0, verified: 0, rejected: 0, uncertain: 0 };
  if (!opts.knowledgeDir || !existsSync(opts.knowledgeDir)) return stats;
  const key = path.resolve(opts.knowledgeDir);
  let kb = sharedMatcherCache.get(key);
  if (!kb) {
    kb = new Sts2LocalKnowledge({ knowledgeDir: key, verifyGameVersion: false });
    sharedMatcherCache.set(key, kb);
  }
  const store = kb.getFindingsStore();
  const candidates = store.listReviewableCandidates(opts.maxCandidates ?? 5, 2);
  if (!candidates.length) return stats;

  for (const cand of candidates) {
    stats.checked++;
    const matched = kb.matchEntities(`${cand.question}\n${cand.summary}`, 3).items;
    const flowPieces: string[] = [];
    for (const ent of matched) {
      if (ent.kind === 'wiki') continue;
      try {
        const rep = kb.queryKnowledge({
          query: ent.id || ent.title,
          kind: ent.kind as Sts2KnowledgeQueryArgs['kind'],
          depth: 'flow',
          limit: 1,
        });
        if (rep.status === 'matched' && rep.text.trim()) {
          flowPieces.push(rep.text.slice(0, 2200));
        }
      } catch {
        // 单个实体检索失败忽略
      }
    }
    for (const ref of cand.evidence_refs ?? []) {
      const m = ref.match(/^([A-Z]\w*)\.(\w+)/u) || ref.match(/\/([A-Z]\w*)\.cs(?::(\w+))?$/u);
      if (m?.[1] && m?.[2]) {
        try {
          const rep = kb.queryKnowledge({ query: `${m[1]}.${m[2]}`, depth: 'implementation', limit: 1 });
          if (rep.status === 'matched' && rep.text.trim()) {
            flowPieces.push(rep.text.slice(0, 1500));
          }
        } catch {
          // 忽略无法定位的 ref
        }
      }
    }

    const evidenceText = flowPieces.join('\n\n').slice(0, 5500).trim();
    // 强制读真实源码反证：完全没有有效源码依据时直接判 uncertain，不晋升、不消耗模型 token。
    if (!evidenceText) {
      store.applyVerificationResult(cand.id, { verdict: 'uncertain', evidence: '缺少有效源码证据，暂不晋升' });
      stats.uncertain++;
      continue;
    }

    const prompt = [
      '你是《杀戮尖塔2》源码事实独立核验器，没有任何聊天人设。请严格对照下方真实源码与 [Hook 生命周期时序]，核查待审核结论是否准确。',
      `待核验问题：${cand.question}`,
      `待核验结论：${cand.summary}`,
      `真实源码与时序证据：\n${evidenceText}`,
      '仅输出严格 JSON：{"verdict":"confirmed|contradicted|uncertain","evidence":"不超过120字的源码依据"}',
      '- confirmed：源码证据确凿支持待核验结论且无顺序/数值矛盾。',
      '- contradicted：源码或 Hook 时序明确反驳了待核验结论。',
      '- uncertain：源码证据不足以确定。',
    ].join('\n\n');

    let verdict: 'confirmed' | 'contradicted' | 'uncertain' = 'uncertain';
    let evidence = '';
    try {
      const raw = await opts.verifyWithLlm(prompt);
      const cleaned = raw.trim().replace(/^```(?:json)?\s*/iu, '').replace(/\s*```$/u, '').trim();
      const parsed = JSON.parse(cleaned) as { verdict?: unknown; evidence?: unknown };
      if (parsed.verdict === 'confirmed' || parsed.verdict === 'contradicted' || parsed.verdict === 'uncertain') {
        verdict = parsed.verdict;
      }
      if (typeof parsed.evidence === 'string') evidence = parsed.evidence.trim();
    } catch {
      verdict = 'uncertain';
    }

    store.applyVerificationResult(cand.id, { verdict, evidence });
    if (verdict === 'confirmed') stats.verified++;
    else if (verdict === 'contradicted') stats.rejected++;
    else stats.uncertain++;
  }

  return stats;
}

const UNTAPPED_PCT_MIN_SAMPLES = 300;
const UNTAPPED_PCT_MIN_POOL = 10;
const UNTAPPED_ACT_KEYS = ['act1', 'act2', 'act3'] as const;
const UNTAPPED_BASE_METRIC_KEYS = ['pick', 'buy', 'smith'] as const;
const UNTAPPED_PLUS_TO_BASE: Record<'pick_plus' | 'buy_plus', 'pick' | 'buy'> = {
  pick_plus: 'pick',
  buy_plus: 'buy',
};

function computePercentileInRefPool(value: number, sortedRef: number[]): number | undefined {
  const n = sortedRef.length;
  if (n < UNTAPPED_PCT_MIN_POOL) return undefined;
  let less = 0;
  let equal = 0;
  for (let i = 0; i < n; i++) {
    if (sortedRef[i] < value) less++;
    else if (sortedRef[i] === value) equal++;
    else break;
  }
  if (less >= n) return 100;
  if (less === 0 && equal === 0) return 0;
  const avgRank = equal > 0 ? less + (equal - 1) / 2 : less - 0.5;
  return Math.max(0, Math.min(100, Math.round((avgRank / (n - 1)) * 100)));
}

/** 按 (character × act × metric) 预计算同池客观 0-100 整数百分位；pick_plus/buy_plus 统一对照 pick/buy 基础池。 */
function computeUntappedPoolPercentiles(
  pack: Sts2UntappedCardsPack,
): Map<string, { rate_pct?: number; act_wr_pct?: number; run_wr_pct?: number }> {
  const result = new Map<string, { rate_pct?: number; act_wr_pct?: number; run_wr_pct?: number }>();
  for (const [charKey, charPool] of Object.entries(pack.characters ?? {})) {
    if (!charPool || typeof charPool !== 'object') continue;
    for (const actKey of UNTAPPED_ACT_KEYS) {
      const refPools: Record<'pick' | 'buy' | 'smith', { rate: number[]; actWr: number[]; runWr: number[] }> = {
        pick: { rate: [], actWr: [], runWr: [] },
        buy: { rate: [], actWr: [], runWr: [] },
        smith: { rate: [], actWr: [], runWr: [] },
      };

      for (const metricKey of UNTAPPED_BASE_METRIC_KEYS) {
        for (const entry of Object.values(charPool)) {
          const slice = entry?.[actKey]?.[metricKey];
          if (!slice || slice.state !== 'ok' || typeof slice.samples !== 'number' || slice.samples < UNTAPPED_PCT_MIN_SAMPLES) {
            continue;
          }
          if (typeof slice.rate === 'number') refPools[metricKey].rate.push(slice.rate);
          if (typeof slice.act_wr_delta === 'number') refPools[metricKey].actWr.push(slice.act_wr_delta);
          if (typeof slice.run_wr_delta === 'number') refPools[metricKey].runWr.push(slice.run_wr_delta);
        }
        refPools[metricKey].rate.sort((a, b) => a - b);
        refPools[metricKey].actWr.sort((a, b) => a - b);
        refPools[metricKey].runWr.sort((a, b) => a - b);
      }

      const allMetrics = ['pick', 'buy', 'smith', 'pick_plus', 'buy_plus'] as const;
      for (const metricKey of allMetrics) {
        const refKey = metricKey === 'pick_plus' || metricKey === 'buy_plus'
          ? UNTAPPED_PLUS_TO_BASE[metricKey]
          : metricKey;
        const ref = refPools[refKey];
        for (const [cardId, entry] of Object.entries(charPool)) {
          const slice = entry?.[actKey]?.[metricKey];
          if (!slice || slice.state !== 'ok' || typeof slice.samples !== 'number' || slice.samples < UNTAPPED_PCT_MIN_SAMPLES) {
            continue;
          }
          const rPct = typeof slice.rate === 'number' ? computePercentileInRefPool(slice.rate, ref.rate) : undefined;
          const aPct = typeof slice.act_wr_delta === 'number' ? computePercentileInRefPool(slice.act_wr_delta, ref.actWr) : undefined;
          const wPct = typeof slice.run_wr_delta === 'number' ? computePercentileInRefPool(slice.run_wr_delta, ref.runWr) : undefined;
          if (rPct === undefined && aPct === undefined && wPct === undefined) continue;
          result.set(`${charKey}:${actKey}:${metricKey}:${cardId}`, {
            ...(rPct !== undefined ? { rate_pct: rPct } : {}),
            ...(aPct !== undefined ? { act_wr_pct: aPct } : {}),
            ...(wPct !== undefined ? { run_wr_pct: wPct } : {}),
          });
        }
      }
    }
  }
  return result;
}
