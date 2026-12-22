/**
 * STS2 已验证机制沉淀：把源码核实过的机制结论绑定游戏版本落盘，供后续同类问题直接复用。
 * 与 `local-knowledge.ts` 同属知识层，不引入外部服务；提炼模型由调用方注入。
 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { readTextFile } from '../compat/util.ts';

export interface Sts2VerifiedFinding {
  id: string;
  question: string;
  keywords: string[];
  summary: string;
  /** 源码文件路径，`read_method` 记为 `<path>:<method>`。 */
  evidence_refs: string[];
  source_version: string;
  source_commit: string;
  /** 审核状态：自动提炼一律为 candidate，仅 verified（及历史无状态条目）参与线上召回；矛盾条目为 rejected。 */
  status?: 'verified' | 'candidate' | 'rejected';
  verifiedAt?: string;
  verification_evidence?: string;
  verify_attempts?: number;
  created_at: string;
  updated_at: string;
}

interface Sts2FindingsFile {
  schema_version: number;
  findings: Sts2VerifiedFinding[];
}

/** 提炼模型返回的结构化结果。 */
export interface Sts2FindingDraft {
  question: string;
  keywords?: string[];
  summary: string;
}

export interface Sts2FindingSaveInput {
  question: string;
  keywords?: string[];
  summary: string;
  evidence_refs?: string[];
  source_version: string;
  source_commit: string;
  /**
   * 只带 candidate 级新信息时置 true：命中已核实条目就不覆盖它的正文与状态。
   * 否则一条未核实的猜测会把已核实的结论降级成 candidate 并顶掉正文。
   */
  keepVerifiedTarget?: boolean;
}

/** 未解决信号：出现这些措辞的回复不能沉淀成结论。 */
export const UNRESOLVED_ANSWER = /没查到|未查到|尚未查到|暂时还没查到|不能瞎猜|保留未知|未能定位|未找到相关源码|不存在对应|未命中|没有命中|查询失败/u;

const MAX_FINDINGS = 200;
const MAX_QUESTION = 160;
const MAX_SUMMARY = 600;
const MAX_KEYWORDS = 18;
const MAX_REFS = 10;
const MERGE_SIMILARITY = 0.6;

/** 高频中文概念到英文符号扩展，提高同主题合并与检索召回率。 */
const CONCEPT_EXPANSION: Array<[RegExp, string[]]> = [
  [/极速/u, ['极速', 'Blitz']],
  [/恐惧/u, ['恐惧', 'Dread']],
  [/商店|商人/u, ['商店', 'Merchant', 'Shop']],
  [/宝箱/u, ['宝箱', 'Treasure']],
  [/奖励|掉落/u, ['奖励', 'Rewards']],
  [/抓袋|遗物池/u, ['抓袋', 'RelicGrabBag']],
  [/随机|随机数|rng/iu, ['随机', 'RNG', 'PlayerRng', 'RunRngType']],
];

/** 中文按二元组、西文按整词切分，与 FAQ 检索保持同一套词面口径。 */
function findingTokens(value: string): string[] {
  const raw = value.normalize('NFKC');
  const tokens = new Set<string>();
  for (const run of raw.match(/[\p{Script=Han}]+|[a-z0-9_]+/giu) ?? []) {
    if (/^[\p{Script=Han}]+$/u.test(run)) {
      if (run.length === 1) tokens.add(run);
      for (let i = 0; i < run.length - 1; i++) tokens.add(run.slice(i, i + 2));
    } else if (run.length >= 2) {
      tokens.add(run.toLowerCase());
    }
  }
  for (const [pattern, extra] of CONCEPT_EXPANSION) {
    if (pattern.test(raw)) for (const word of extra) tokens.add(word.toLowerCase());
  }
  return [...tokens];
}

const normalizeQuestion = (value: string): string =>
  value.normalize('NFKC').toLowerCase().replace(/[^\p{Script=Han}\p{L}\p{N}]+/gu, '');

function overlapRatio(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const token of a) if (b.has(token)) shared++;
  return shared / (a.size + b.size - shared);
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  const text = String(raw ?? '').trim().replace(/^```(?:json)?\s*|\s*```$/gu, '');
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

const clip = (value: unknown, max: number): string => String(value ?? '').trim().slice(0, max);

/** 已验证结论的持久化与检索；文件缺失或损坏时按空表处理。 */
export class Sts2FindingsStore {
  private readonly filePath: string;
  private cache: { stamp: string; data: Sts2FindingsFile } | null = null;

  constructor(filePath: string) {
    this.filePath = path.resolve(filePath);
  }

  private stamp(): string {
    if (!existsSync(this.filePath)) return 'missing';
    const stat = statSync(this.filePath);
    return `${stat.size}:${stat.mtimeMs}`;
  }

  private read(): Sts2FindingsFile {
    if (!existsSync(this.filePath)) return { schema_version: 1, findings: [] };
    try {
      const data = JSON.parse(readTextFile(this.filePath)) as Sts2FindingsFile;
      return data && Array.isArray(data.findings) ? data : { schema_version: 1, findings: [] };
    } catch {
      return { schema_version: 1, findings: [] };
    }
  }

  /** 文件被外部改写时按 mtime 重新读取，写入后由 `persist` 直接刷新缓存。 */
  private load(): Sts2FindingsFile {
    const stamp = this.stamp();
    if (this.cache && this.cache.stamp === stamp) return this.cache.data;
    const data = this.read();
    this.cache = { stamp, data };
    return data;
  }

  private persist(data: Sts2FindingsFile): void {
    const dir = path.dirname(this.filePath);
    mkdirSync(dir, { recursive: true });
    const tmp = `${this.filePath}.${randomUUID()}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    renameSync(tmp, this.filePath);
    this.cache = { stamp: this.stamp(), data };
  }

  list(): Sts2VerifiedFinding[] {
    return [...this.load().findings];
  }

  /** 返回待复核的 candidate 条目（核验超过 2 次仍未确认的跳过，避免重复消耗 token）。 */
  listReviewableCandidates(limit = 5, maxAttempts = 2): Sts2VerifiedFinding[] {
    return this.load().findings
      .filter(row => row.status === 'candidate' && (row.verify_attempts ?? 0) < maxAttempts)
      .slice(0, Math.max(0, limit));
  }

  /** 根据 Dream 交叉核验结果更新条目状态：confirmed -> verified；contradicted -> rejected；uncertain -> candidate(+1)。 */
  applyVerificationResult(
    id: string,
    outcome: { verdict: 'confirmed' | 'contradicted' | 'uncertain'; evidence?: string },
  ): Sts2VerifiedFinding | null {
    const data = this.load();
    const idx = data.findings.findIndex(row => row.id === id);
    if (idx < 0) return null;
    const now = new Date().toISOString();
    const current = data.findings[idx]!;
    const evidence = clip(outcome.evidence ?? '', 300);

    let updated: Sts2VerifiedFinding;
    if (outcome.verdict === 'confirmed') {
      updated = {
        ...current,
        status: 'verified',
        verifiedAt: now,
        ...(evidence ? { verification_evidence: evidence } : {}),
        updated_at: now,
      };
    } else if (outcome.verdict === 'contradicted') {
      updated = {
        ...current,
        status: 'rejected',
        ...(evidence ? { verification_evidence: evidence } : {}),
        updated_at: now,
      };
    } else {
      updated = {
        ...current,
        status: 'candidate',
        verify_attempts: (current.verify_attempts ?? 0) + 1,
        ...(evidence ? { verification_evidence: evidence } : {}),
        updated_at: now,
      };
    }

    const nextFindings = [...data.findings];
    nextFindings[idx] = updated;
    this.persist({ schema_version: 1, findings: nextFindings });
    return updated;
  }

  /**
   * 保存一条已验证结论：只保留当前 commit 的条目，同主题条目合并更新，上限 200 条。
   */
  save(input: Sts2FindingSaveInput): Sts2VerifiedFinding | null {
    const question = clip(input.question, MAX_QUESTION);
    const summary = clip(input.summary, MAX_SUMMARY);
    if (!question || !summary || !input.source_version || !input.source_commit) return null;

    const keywords = [...new Set([
      ...(input.keywords ?? []).map(word => clip(word, 40)).filter(Boolean),
      ...findingTokens(question).slice(0, 12),
    ])].slice(0, MAX_KEYWORDS);
    const refs = [...new Set((input.evidence_refs ?? []).map(ref => clip(ref, 200)).filter(Boolean))].slice(0, MAX_REFS);
    const now = new Date().toISOString();
    const data = this.load();
    const sameCommit = data.findings.filter(row => row.source_commit === input.source_commit);
    const keywordSet = new Set(keywords.map(word => word.toLowerCase()));
    const questionNorm = normalizeQuestion(question);

    let target: Sts2VerifiedFinding | undefined;
    let best = 0;
    for (const row of sameCommit) {
      const rowNorm = normalizeQuestion(row.question);
      const sameTopic = (questionNorm.length >= 6 && rowNorm.length >= 6
        && (rowNorm.includes(questionNorm) || questionNorm.includes(rowNorm)))
        || overlapRatio(keywordSet, new Set(row.keywords.map(word => word.toLowerCase()))) >= MERGE_SIMILARITY;
      if (!sameTopic) continue;
      const score = overlapRatio(keywordSet, new Set(row.keywords.map(word => word.toLowerCase())));
      if (score >= best) { best = score; target = row; }
    }

    let record: Sts2VerifiedFinding;
    if (target) {
      if (input.keepVerifiedTarget && target.status === 'verified') return target;
      record = {
        ...target,
        keywords: [...new Set([...target.keywords, ...keywords])].slice(0, MAX_KEYWORDS),
        summary,
        evidence_refs: [...new Set([...refs, ...target.evidence_refs])].slice(0, MAX_REFS),
        status: 'candidate',
        updated_at: now,
      };
    } else {
      record = {
        id: `finding_${createHash('sha256').update(`${input.source_commit}:${question}`).digest('hex').slice(0, 12)}`,
        question,
        keywords,
        summary,
        evidence_refs: refs,
        source_version: input.source_version,
        source_commit: input.source_commit,
        status: 'candidate',
        created_at: now,
        updated_at: now,
      };
    }

    const merged = target
      ? sameCommit.map(row => (row.id === target!.id ? record : row))
      : [record, ...sameCommit];
    this.persist({ schema_version: 1, findings: merged.slice(0, MAX_FINDINGS) });
    return record;
  }

  /** 只检索与当前激活版本 commit 一致且已核实的条目（屏蔽 candidate 与 rejected）。 */
  search(query: string, sourceCommit: string, limit = 2): Sts2VerifiedFinding[] {
    if (!query || !sourceCommit) return [];
    const candidates = this.load().findings.filter(
      row => row.source_commit === sourceCommit && row.status !== 'candidate' && row.status !== 'rejected',
    );
    if (!candidates.length) return [];
    const queryTokens = findingTokens(query);
    if (!queryTokens.length) return [];

    const scored: Array<{ row: Sts2VerifiedFinding; score: number }> = [];
    for (const row of candidates) {
      const keywords = new Set(row.keywords.map(word => word.toLowerCase()));
      const questionText = row.question.toLowerCase();
      const summaryText = row.summary.toLowerCase();
      let score = 0;
      let hits = 0;
      let keywordHits = 0;
      for (const token of queryTokens) {
        if (keywords.has(token)) { score += token.length >= 3 ? 12 : 8; hits++; keywordHits++; }
        else if (questionText.includes(token)) { score += token.length >= 3 ? 10 : 6; hits++; }
        else if (summaryText.includes(token)) { score += 2; }
      }
      // 至少命中一个关键词，且累计两个特征词或达到高分，避免误召回。
      // 只靠问句字面重合不够：「充能球栏位怎么算」与「散射炮…伤害段数怎么算」共享「怎么/么算」，
      // 曾把散射炮的结论当成充能球栏位的答案返回。
      if (keywordHits >= 1 && (hits >= 2 || score >= 18)) scored.push({ row, score });
    }
    return scored.sort((a, b) => b.score - a.score).slice(0, Math.max(1, limit)).map(item => item.row);
  }
}

export interface Sts2FindingSedimentOptions {
  store: Sts2FindingsStore;
  /** 防抖窗口，缺省 40 秒。 */
  delayMs?: number;
  /** 提炼模型；缺省时只收集证据不落盘。 */
  summarize?: (input: { question: string; answer: string; evidenceRefs: string[] }) => Promise<Sts2FindingDraft | null>;
  /** 会话消息读取；提供时按助手实际回复门控，否则用工具证据正文门控。 */
  readRecentMessages?: (conversationId: string) => Promise<Array<{ role: string; content: string }>> | Array<{ role: string; content: string }>;
  warn?: (message: string, detail?: unknown) => void;
}

interface SedimentTrace {
  questions: string[];
  answers: string[];
  refs: Set<string>;
  sourceVersion: string;
  sourceCommit: string;
  timer: NodeJS.Timeout | null;
}

const ANSWER_MIN_LENGTH = 30;
const MAX_TRACE_ITEMS = 6;
const MAX_TRACE_ANSWERS_CHARS = 3600;

/** 源码证据的会话内沉淀器：防抖收集 → 门控 → 提炼 → 原子落盘。 */
export class Sts2FindingSedimenter {
  private readonly store: Sts2FindingsStore;
  private readonly delayMs: number;
  private readonly summarize?: Sts2FindingSedimentOptions['summarize'];
  private readonly readRecentMessages?: Sts2FindingSedimentOptions['readRecentMessages'];
  private readonly warn: (message: string, detail?: unknown) => void;
  private readonly traces = new Map<string, SedimentTrace>();

  constructor(options: Sts2FindingSedimentOptions) {
    this.store = options.store;
    this.delayMs = options.delayMs ?? 40_000;
    this.summarize = options.summarize;
    this.readRecentMessages = options.readRecentMessages;
    this.warn = options.warn ?? (() => {});
  }

  /** 记录一次源码证据访问；同一会话的连续访问在防抖窗口内合并。 */
  record(input: {
    conversationId?: string;
    question?: string;
    answer: string;
    refs: string[];
    sourceVersion: string;
    sourceCommit: string;
  }): void {
    const conversationId = input.conversationId?.trim();
    if (!conversationId || !input.sourceVersion || !input.sourceCommit) return;
    if (!input.answer || !input.refs.length) return;

    let trace = this.traces.get(conversationId);
    if (!trace || trace.sourceCommit !== input.sourceCommit) {
      trace = { questions: [], answers: [], refs: new Set(), sourceVersion: input.sourceVersion, sourceCommit: input.sourceCommit, timer: null };
      this.traces.set(conversationId, trace);
    }
    const question = clip(input.question, 400);
    if (question && !trace.questions.includes(question) && trace.questions.length < MAX_TRACE_ITEMS) {
      trace.questions.push(question);
    }
    const answer = input.answer.trim();
    if (answer && !trace.answers.includes(answer) && trace.answers.length < MAX_TRACE_ITEMS) {
      const currentChars = trace.answers.reduce((sum, item) => sum + item.length, 0);
      if (currentChars < MAX_TRACE_ANSWERS_CHARS) {
        trace.answers.push(answer.slice(0, Math.max(400, MAX_TRACE_ANSWERS_CHARS - currentChars)));
      }
    }
    for (const ref of input.refs) if (ref) trace.refs.add(ref);

    if (trace.timer) clearTimeout(trace.timer);
    trace.timer = setTimeout(() => {
      this.traces.delete(conversationId);
      void this.extract(conversationId, trace!).catch(error => {
        this.warn('STS2 机制沉淀提炼失败', { conversationId, error: error instanceof Error ? error.message : String(error) });
      });
    }, this.delayMs);
    trace.timer.unref?.();
  }

  /** 立即处理所有待沉淀会话；进程退出与测试使用。 */
  async flush(): Promise<void> {
    for (const [conversationId, trace] of [...this.traces.entries()]) {
      if (trace.timer) clearTimeout(trace.timer);
      this.traces.delete(conversationId);
      await this.extract(conversationId, trace).catch(error => {
        this.warn('STS2 机制沉淀提炼失败', { conversationId, error: error instanceof Error ? error.message : String(error) });
      });
    }
  }

  private async resolveExchange(trace: SedimentTrace, conversationId: string): Promise<{ question: string; answer: string } | null> {
    const fallbackQuestion = trace.questions.join(' / ');
    if (this.readRecentMessages) {
      const rows = await this.readRecentMessages(conversationId);
      if (Array.isArray(rows) && rows.length > 0) {
        const index = rows.findIndex(row => row.role === 'assistant'
          && typeof row.content === 'string' && row.content.trim().length >= ANSWER_MIN_LENGTH
          && !UNRESOLVED_ANSWER.test(row.content));
        if (index < 0) return null;
        const answer = rows[index].content.trim();
        const question = rows.slice(index + 1).find(row => row.role === 'user' && row.content?.trim())?.content.trim()
          || fallbackQuestion;
        return { question, answer };
      }
    }
    const answer = trace.answers.join('\n\n').trim();
    if (answer.length < ANSWER_MIN_LENGTH || UNRESOLVED_ANSWER.test(answer)) return null;
    return { question: fallbackQuestion, answer };
  }

  private async extract(conversationId: string, trace: SedimentTrace): Promise<void> {
    if (!this.summarize) return;
    const exchange = await this.resolveExchange(trace, conversationId);
    if (!exchange?.question.trim()) return;
    const draft = await this.summarize({
      question: exchange.question.slice(0, 400),
      answer: exchange.answer.slice(0, 2400),
      evidenceRefs: [...trace.refs].slice(0, MAX_REFS),
    });
    if (!draft?.question?.trim() || !draft.summary?.trim()) return;
    this.store.save({
      question: draft.question,
      keywords: draft.keywords ?? [],
      summary: draft.summary,
      evidence_refs: [...trace.refs].slice(0, MAX_REFS),
      source_version: trace.sourceVersion,
      source_commit: trace.sourceCommit,
    });
  }
}

/** 提炼 Prompt：只保留客观机制，剥离昵称、隐私与闲聊。 */
export const FINDING_SUMMARY_PROMPT = [
  '把下面这次《杀戮尖塔2》源码机制问答提炼成一条可复用的客观机制笔记。',
  '要求：',
  '1. 只保留经源码核实的游戏底层机制、结算规则、数值、随机流归属与触发顺序；没有源码依据的推测一律删除。',
  '2. 剥离群友昵称、QQ 号、私聊内容、情绪与闲聊上下文，摘要里不得出现任何人物指代。',
  '3. summary 400 字以内，直接陈述机制结论，不写"我认为""可能"。',
  '4. keywords 给 5~10 个中英文检索词，包含中文术语与涉及的英文类名/枚举名。',
  '5. 只返回合法 JSON：{"question":"简明问题标题","keywords":["词1","词2"],"summary":"机制结论"}',
].join('\n');

/** 把模型返回解析成草稿；结构不合法返回 null。 */
export function parseFindingDraft(raw: string): Sts2FindingDraft | null {
  const parsed = parseJsonObject(raw);
  if (!parsed) return null;
  const question = clip(parsed.question, MAX_QUESTION);
  const summary = clip(parsed.summary, MAX_SUMMARY);
  if (!question || !summary) return null;
  const keywords = Array.isArray(parsed.keywords)
    ? parsed.keywords.map(word => clip(word, 40)).filter(Boolean).slice(0, MAX_KEYWORDS)
    : [];
  return { question, keywords, summary };
}
