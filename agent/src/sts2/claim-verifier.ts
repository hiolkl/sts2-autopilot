/**
 * STS2 群友主张与活手册规则的即时源码核验：
 * 只拿官方反编译源码/牌面/钩子语义判断客观机制真伪，不把策略观点分歧误判为证伪。
 */
import type { Sts2LocalKnowledge } from './local-knowledge.ts';
import type { Sts2PromptCompleter } from './local-model.ts';

export type Sts2SourceClaimVerdict = 'verified' | 'contradicted' | 'uncertain';

export interface Sts2SourceClaimVerification {
  verdict: Sts2SourceClaimVerdict;
  reason: string;
  sourceFact: string;
  matchedEntities: Array<{ id: string; kind: string; title: string }>;
  /** 与 claim 结论相矛盾、应被推翻的既有实体备忘 rule_id。 */
  supersedes: string[];
}

const SKIP_ENTITY_IDS = new Set(['ENCHANTMENT_CATALOG', 'DEPRECATED_ENCHANTMENT']);

const VERIFY_INSTRUCTIONS = `你是《杀戮尖塔2》官方源码机制核验器。
只根据提供的 source_evidence（官方牌面、状态、遗物或反编译 C# 源码与钩子语义），判断 claim 中的客观机制断言是对还是错，禁止猜测。

判定标准（严格 JSON，不要 Markdown）：
{"verdict":"uncertain","reason":"","source_fact":"","supersedes":[]}

规则：
- contradicted：仅当提供的源码/牌面/钩子语义明确反驳 claim 中的客观机制事实（如目标随机还是手选、触发时机先后、多段/分回合是否逐段生效、费用/数值、永恒是否可移除、状态效果等）。
- verified：提供的源码/牌面/钩子语义明确证实 claim 中的客观机制事实。
- uncertain：纯策略偏好/强弱取舍（如“前期别抓某牌”“优先走精英”），或者 claim 提到的机制细节在所提供源码片段里未体现。绝不拿策略观点分歧误判为 contradicted。
- reason 不超过 120 字；source_fact 用不超过 120 字概括对应的官方源码/牌面事实（uncertain 时可留空）。
- existing_rules 是同一条目下已有的实体备忘。只有当某条备忘与 claim 的结论**互相矛盾**（同一件事说法不同）时，才把它的 rule_id 列进 supersedes；
  只是补充新细节、或讲的是同一条目的另一件事，一律不要列。没有就返回空数组。`;

function clipText(value: unknown, max: number): string {
  const s = typeof value === 'string' ? value.replace(/\s+/gu, ' ').trim() : '';
  return Array.from(s).slice(0, max).join('');
}

function parseVerificationJson(raw: string, knownRuleIds: ReadonlySet<string>): {
  verdict: Sts2SourceClaimVerdict;
  reason: string;
  sourceFact: string;
  supersedes: string[];
} | null {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/iu, '').replace(/\s*```$/u, '').trim();
  try {
    const obj = JSON.parse(cleaned) as Record<string, unknown> | null;
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    const rawVerdict = String(obj.verdict ?? '').trim().toLowerCase();
    const verdict: Sts2SourceClaimVerdict = rawVerdict === 'verified' || rawVerdict === 'contradicted'
      ? rawVerdict
      : 'uncertain';
    // 只认本次真正给出的 rule_id：模型编出来的编号一律丢掉，避免退役不存在的规则。
    const supersedes = Array.isArray(obj.supersedes)
      ? [...new Set(obj.supersedes.filter((id): id is string => typeof id === 'string' && knownRuleIds.has(id.trim())).map(id => id.trim()))]
      : [];
    return {
      verdict,
      reason: clipText(obj.reason, 160),
      sourceFact: clipText(obj.source_fact ?? obj.sourceFact, 160),
      supersedes,
    };
  } catch {
    return null;
  }
}

/**
 * 依据本地 STS2 源码索引核验一条群友主张或待保存规则。
 * 任何检索或模型异常均安全降级返回 `uncertain`，不阻断聊天或旁路捕获。
 */
export async function verifySts2ClaimAgainstSource(options: {
  claim: string;
  entityHint?: string;
  knowledge?: Pick<Sts2LocalKnowledge, 'matchEntities' | 'queryKnowledge'>;
  completer?: Sts2PromptCompleter | null;
  signal?: AbortSignal;
  /**
   * 按已匹配到的实体取该条目下现有的实体备忘。给出后核验模型会在同一次调用里判断
   * 新结论推翻了其中哪几条——词面相似度分不开「同一件事的新说法」和「同一条目的另一条事实」，
   * 这件事只能交给看着源码做判断的那一次模型。
   */
  resolveExistingRules?: (
    entities: ReadonlyArray<{ id: string; kind: string; title: string }>,
  ) => ReadonlyArray<{ ruleId: string; text: string }>;
}): Promise<Sts2SourceClaimVerification> {
  const empty: Sts2SourceClaimVerification = {
    verdict: 'uncertain',
    reason: '',
    sourceFact: '',
    matchedEntities: [],
    supersedes: [],
  };
  const claim = String(options.claim ?? '').trim();
  const entityHint = String(options.entityHint ?? '').trim();
  if (!options.knowledge || !options.completer || Array.from(claim).length < 4) {
    return empty;
  }

  try {
    const queryText = `${entityHint} ${claim}`.trim();
    const matchedRaw = options.knowledge.matchEntities(queryText, 4)?.items ?? [];
    const matchedEntities = matchedRaw
      .filter(item => !SKIP_ENTITY_IDS.has(item.id.toUpperCase()))
      .slice(0, 3)
      .map(item => ({ id: item.id, kind: item.kind, title: item.title }));

    const evidenceBlocks: Array<{ id: string; kind: string; title: string; source: string }> = [];
    const queriedKeys = new Set<string>();
    for (const item of matchedEntities) {
      const q = item.id || item.title;
      if (!q || queriedKeys.has(q)) continue;
      queriedKeys.add(q);
      const res = options.knowledge.queryKnowledge({ query: q, depth: 'implementation', limit: 1 });
      if (res.status === 'matched' && res.text.trim()) {
        evidenceBlocks.push({
          id: item.id,
          kind: item.kind,
          title: item.title,
          source: res.text.slice(0, 1800),
        });
      }
    }

    if (Array.from(entityHint).length >= 2 && !queriedKeys.has(entityHint) && evidenceBlocks.length < 3) {
      const hintAlreadyMatched = matchedEntities.some(
        e => e.title === entityHint || e.id.toUpperCase() === entityHint.toUpperCase(),
      );
      if (!hintAlreadyMatched) {
        const res = options.knowledge.queryKnowledge({ query: entityHint, depth: 'implementation', limit: 1 });
        if (res.status === 'matched' && res.text.trim()) {
          const hit = res.results?.[0];
          const entity = {
            id: typeof hit?.id === 'string' && hit.id ? hit.id : entityHint,
            kind: typeof hit?.kind === 'string' && hit.kind ? hit.kind : 'unknown',
            title: typeof hit?.title === 'string' && hit.title ? hit.title : entityHint,
          };
          matchedEntities.push(entity);
          evidenceBlocks.push({ ...entity, source: res.text.slice(0, 1800) });
        }
      }
    }

    if (!evidenceBlocks.length) {
      return { ...empty, matchedEntities };
    }

    let existingRules: ReadonlyArray<{ ruleId: string; text: string }> = [];
    if (options.resolveExistingRules) {
      try {
        existingRules = options.resolveExistingRules(matchedEntities).slice(0, 6);
      } catch {
        existingRules = [];
      }
    }
    const knownRuleIds = new Set(existingRules.map(rule => rule.ruleId));

    const raw = await options.completer({
      instructions: VERIFY_INSTRUCTIONS,
      input: JSON.stringify({
        claim: clipText(claim, 400),
        ...(entityHint ? { entity_hint: clipText(entityHint, 60) } : {}),
        ...(existingRules.length ? { existing_rules: existingRules.map(rule => ({ rule_id: rule.ruleId, text: clipText(rule.text, 200) })) } : {}),
        source_evidence: evidenceBlocks,
      }),
      temperature: 0.1,
      maxTokens: 320,
      thinking: false,
      responseFormatJson: true,
      label: 'STS2 instant source claim verification',
      signal: options.signal,
    });

    const parsed = parseVerificationJson(raw, knownRuleIds);
    if (!parsed) return { ...empty, matchedEntities };
    return {
      verdict: parsed.verdict,
      reason: parsed.reason,
      sourceFact: parsed.sourceFact,
      matchedEntities,
      // 只有证实或证伪时才允许推翻旧备忘；uncertain 不动既有条目。
      supersedes: parsed.verdict === 'uncertain' ? [] : parsed.supersedes,
    };
  } catch {
    return empty;
  }
}
