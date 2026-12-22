/**
 * STS2 局外提示词离线黄金回归评测器：
 * 用于定量验证提示词改版后的系统前缀一致性（Prefix Cache）、Prompt 体积，
 * 以及在传入模型补全器时各黄金决策用例的通过率与避坑率。
 */
import type { Sts2ChoiceCandidate } from './cognitive-choice.ts';
import {
  buildCompactDecisionContext,
  buildLocalDecisionInstructions,
  chooseSts2OptionLocally,
} from './local-decision.ts';
import type { Sts2LocalKnowledge } from './local-knowledge.ts';
import type { Sts2PromptCompleter } from './local-model.ts';
import type { Sts2LocalStore } from './local-store.ts';
import type { Sts2GameState } from './types.ts';

export interface Sts2PromptEvalCase {
  id: string;
  title: string;
  decision: string;
  state: Sts2GameState;
  candidates: Sts2ChoiceCandidate[];
  /** 允许命中的期望选项序号（满足其一即通过）；不设时只检查合法选择且未命中禁选。 */
  expectedIndices?: number[];
  /** 明确应避开的错误/死抽/陷阱选项序号。 */
  forbiddenIndices?: number[];
  note?: string;
}

export interface Sts2PromptEvalCaseResult {
  id: string;
  title: string;
  decision: string;
  systemPromptChars: number;
  userPromptChars: number;
  totalPromptChars: number;
  selectedIndex: number | null;
  passed: boolean;
  reason?: string;
  elapsedMs: number;
  error?: string;
}

export interface Sts2PromptEvalSummary {
  total: number;
  passed: number;
  failed: number;
  prefixCacheConsistent: boolean;
  avgPromptChars: number;
  avgElapsedMs: number;
  results: Sts2PromptEvalCaseResult[];
}

export async function evaluateSts2PromptCases(
  cases: Sts2PromptEvalCase[],
  options: {
    dryRun?: boolean;
    completer?: Sts2PromptCompleter;
    store?: Sts2LocalStore;
    knowledge?: Sts2LocalKnowledge;
  } = {},
): Promise<Sts2PromptEvalSummary> {
  const results: Sts2PromptEvalCaseResult[] = [];
  const systemPrefixes = new Set<string>();

  for (const item of cases) {
    const systemPrompt = buildLocalDecisionInstructions({
      decision: item.decision,
      state: item.state,
      omitDynamicRules: true,
    });
    systemPrefixes.add(systemPrompt);
    const ctx = buildCompactDecisionContext(
      { decision: item.decision, state: item.state, candidates: item.candidates },
      { store: options.store, knowledge: options.knowledge, completer: options.completer ?? (async () => '') },
    );
    const userPrompt = JSON.stringify(ctx);
    const totalPromptChars = systemPrompt.length + userPrompt.length;

    if (options.dryRun || !options.completer) {
      results.push({
        id: item.id,
        title: item.title,
        decision: item.decision,
        systemPromptChars: systemPrompt.length,
        userPromptChars: userPrompt.length,
        totalPromptChars,
        selectedIndex: null,
        passed: true,
        elapsedMs: 0,
      });
      continue;
    }

    const startedAt = Date.now();
    try {
      const outcome = await chooseSts2OptionLocally(
        { decision: item.decision, state: item.state, candidates: item.candidates },
        { store: options.store, knowledge: options.knowledge, completer: options.completer },
      );
      const elapsedMs = Date.now() - startedAt;
      const selectedIndex = outcome.choice?.index ?? null;
      const inExpected = !item.expectedIndices?.length
        || (selectedIndex !== null && item.expectedIndices.includes(selectedIndex));
      const hitForbidden = selectedIndex !== null && Boolean(item.forbiddenIndices?.includes(selectedIndex));
      const passed = outcome.status === 'ok' && selectedIndex !== null && inExpected && !hitForbidden;
      results.push({
        id: item.id,
        title: item.title,
        decision: item.decision,
        systemPromptChars: systemPrompt.length,
        userPromptChars: userPrompt.length,
        totalPromptChars,
        selectedIndex,
        passed,
        reason: outcome.choice?.reason,
        elapsedMs,
        ...(outcome.validation_error ? { error: outcome.validation_error } : {}),
      });
    } catch (error) {
      results.push({
        id: item.id,
        title: item.title,
        decision: item.decision,
        systemPromptChars: systemPrompt.length,
        userPromptChars: userPrompt.length,
        totalPromptChars,
        selectedIndex: null,
        passed: false,
        elapsedMs: Date.now() - startedAt,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const total = results.length;
  const passed = results.filter(r => r.passed).length;
  const avgPromptChars = total ? Math.round(results.reduce((s, r) => s + r.totalPromptChars, 0) / total) : 0;
  const avgElapsedMs = total ? Math.round(results.reduce((s, r) => s + r.elapsedMs, 0) / total) : 0;
  return {
    total,
    passed,
    failed: total - passed,
    prefixCacheConsistent: systemPrefixes.size <= 1,
    avgPromptChars,
    avgElapsedMs,
    results,
  };
}
