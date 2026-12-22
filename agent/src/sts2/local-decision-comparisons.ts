/**
 * STS2 本地决策的等价预测归并与结果绑定投影（水晶球占卜与变化序列）。
 * 将原生游戏/Mod 已给出的确定性预测结果去重压缩后传给决策模型，避免海量重复候选或盲选。
 */
import type { Sts2ChoiceCandidate } from './cognitive-choice.ts';
import type { Sts2CardState, Sts2GameState } from './types.ts';

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(obj).sort().map(key => [key, stableValue(obj[key])]));
  }
  return value;
}

export interface CrystalSphereComparisonGroup {
  representative_index: number;
  candidate_indexes: number[];
  reward_refs: string[];
  has_curse?: true;
  other_outcome?: Record<string, unknown>;
  resolved: boolean;
}

export type CrystalSphereComparisonCard = Sts2CardState & {
  prediction_ref: string;
  owned_in_deck?: number;
  same_upgraded?: number;
  community?: Record<string, unknown>;
  upgrade_diff?: Record<string, unknown>;
  build_synergy?: string[];
};

export interface CrystalSphereComparison {
  coverage?: string;
  original_plan_count: number;
  distinct_result_count: number;
  groups: CrystalSphereComparisonGroup[];
  reward_sets: Record<string, { kind: string; label: string; card_refs?: string[]; [key: string]: unknown }>;
  cards: CrystalSphereComparisonCard[];
  unresolved_candidate_indexes: number[];
  equivalence_scope: string;
  valuation_scope: string;
}

/** 仅合并已完整解析且奖励序列与牌面逐项相同的占卜方案；操作顺序仍绑定原索引。 */
export function buildLocalCrystalSphereComparison(
  decision: string,
  state: Sts2GameState,
  candidates: readonly Sts2ChoiceCandidate[],
): CrystalSphereComparison | null {
  const prediction = state.crystal_sphere?.sequence_prediction;
  if (decision !== 'crystal_sphere' || prediction?.status !== 'ready') return null;

  const groups: CrystalSphereComparisonGroup[] = [];
  const signatures = new Map<string, number>();
  const usedRewards = new Set<string>();
  const usedCards = new Set<string>();
  const unresolved: number[] = [];
  const cards = prediction.cards ?? [];
  const rewardSets = prediction.reward_sets ?? {};
  const curseRe = /诅咒|\bcurse\b/iu;

  // 先为长度 <= 8 的短键占位，长哈希键按出现顺序压缩为 r0、r1…，避免 24 位哈希占用大量上下文。
  const existingShortRefs = new Set(Object.keys(rewardSets).filter(ref => ref.length <= 8));
  const refAliasMap = new Map<string, string>();
  let nextAliasIdx = 0;
  const compactRewardRef = (rawRef: string): string => {
    if (rawRef.length <= 8) return rawRef;
    const cached = refAliasMap.get(rawRef);
    if (cached) return cached;
    while (existingShortRefs.has(`r${nextAliasIdx}`)) nextAliasIdx += 1;
    const alias = `r${nextAliasIdx++}`;
    refAliasMap.set(rawRef, alias);
    return alias;
  };

  for (const candidate of candidates) {
    const plans = (prediction.plans ?? []).filter(plan => plan.index === candidate.index);
    if (plans.length !== 1) {
      unresolved.push(candidate.index);
      continue;
    }
    const plan = plans[0]!;
    let complete = Array.isArray(plan.rewards);
    let hasCurse = false;
    const rewards = (plan.rewards ?? []).map(ref => {
      usedRewards.add(ref);
      const reward = rewardSets[ref];
      if (!reward) {
        complete = false;
        return { unresolved_reward_ref: ref };
      }
      if (curseRe.test(String(reward.kind ?? '')) || curseRe.test(String(reward.label ?? ''))) {
        hasCurse = true;
      }
      const { card_refs, ...data } = reward;
      return {
        reward: data,
        ...(card_refs ? {
          card_faces: card_refs.map(cardRef => {
            usedCards.add(cardRef);
            const matches = cards.filter(card => card.prediction_ref === cardRef);
            if (matches.length !== 1) {
              complete = false;
              return { unresolved_card_ref: cardRef };
            }
            const { prediction_ref: _ref, ...face } = matches[0]!;
            if (curseRe.test(String(face.type ?? '')) || curseRe.test(String(face.rarity ?? ''))) {
              hasCurse = true;
            }
            return face;
          }),
        } : {}),
      };
    });

    const { index: _idx, steps: _steps, rewards: _refs, ...otherOutcome } = plan as Record<string, unknown>;
    const signature = complete ? JSON.stringify(stableValue({ rewards, ...otherOutcome })) : null;
    if (signature !== null && signatures.has(signature)) {
      groups[signatures.get(signature)!]!.candidate_indexes.push(candidate.index);
    } else {
      if (signature !== null) signatures.set(signature, groups.length);
      groups.push({
        representative_index: candidate.index,
        candidate_indexes: [candidate.index],
        reward_refs: (plan.rewards ?? []).map(compactRewardRef),
        ...(hasCurse ? { has_curse: true as const } : {}),
        ...(Object.keys(otherOutcome).length ? { other_outcome: otherOutcome } : {}),
        resolved: complete,
      });
    }
  }

  return {
    coverage: prediction.coverage,
    original_plan_count: candidates.length,
    distinct_result_count: groups.length,
    groups,
    reward_sets: Object.fromEntries(
      [...usedRewards]
        .filter(ref => Boolean(rewardSets[ref]))
        .map(ref => [compactRewardRef(ref), rewardSets[ref]!]),
    ),
    cards: cards.filter(card => usedCards.has(card.prediction_ref)),
    unresolved_candidate_indexes: unresolved,
    equivalence_scope: '奖励顺序、数量、完整牌面与其他结果字段相同才共享估值；未知引用不合并。',
    valuation_scope: '每组 card_refs 是互斥选牌而非全部取得；跨组可同时取得，新增副本与费用须联合比较。',
  };
}

/** 将归并后的代表方案投影为精简候选列表（无诅咒方案前置），同时保留未解析候选与原始序号。 */
export function projectLocalCrystalSphereCandidates(
  candidates: readonly Sts2ChoiceCandidate[],
  comparison: CrystalSphereComparison | null,
): Array<Sts2ChoiceCandidate & { result_ref?: string }> {
  if (!comparison) return [...candidates];
  const projected: Array<{ candidate: Sts2ChoiceCandidate & { result_ref?: string }; bucket: number }> = [];
  for (const candidate of candidates) {
    const groupIdx = comparison.groups.findIndex(g => g.representative_index === candidate.index);
    const group = groupIdx >= 0 ? comparison.groups[groupIdx] : undefined;
    if (group && !group.resolved) {
      projected.push({ candidate, bucket: 2 });
      continue;
    }
    if (group) {
      const label = group.reward_refs.map(ref => {
        const reward = comparison.reward_sets[ref];
        if (!reward) return `未解析奖励${ref}`;
        const names = (reward.card_refs ?? []).map(cardRef => {
          const card = comparison.cards.find(c => c.prediction_ref === cardRef);
          const name = card?.name ?? cardRef;
          return (card?.is_upgraded === true || (card?.upgrades ?? 0) > 0) && !/\+$/u.test(name)
            ? `${name}+`
            : name;
        });
        return names.length ? `${reward.label || reward.kind}（${names.join('、')}）` : (reward.label || reward.kind);
      }).join('；');
      projected.push({
        candidate: { index: candidate.index, label, result_ref: `crystal_sphere_comparison.groups:${groupIdx}` },
        bucket: group.has_curse ? 1 : 0,
      });
      continue;
    }
    if (comparison.unresolved_candidate_indexes.includes(candidate.index)) {
      projected.push({ candidate, bucket: 2 });
    }
  }
  projected.sort((a, b) => a.bucket - b.bucket);
  return projected.map(item => item.candidate);
}

function compactTransformCardView(card: {
  id?: string;
  name?: string;
  description?: string;
  cost?: number | string;
  type?: string;
  is_upgraded?: boolean;
  upgrades?: number;
}): Record<string, unknown> {
  return {
    id: card.id,
    name: card.name,
    type: card.type,
    cost: card.cost,
    ...(card.is_upgraded ? { is_upgraded: true } : {}),
    ...(card.upgrades ? { upgrades: card.upgrades } : {}),
    ...(card.description ? { description: card.description } : {}),
  };
}

/** 绑定变牌页的原生预测与多选序列结果，未解析的步骤保持未知。 */
export function buildLocalTransformComparison(
  decision: string,
  state: Sts2GameState,
  candidates: readonly Sts2ChoiceCandidate[],
): Record<string, unknown> | null {
  if (decision !== 'card_transform') return null;
  const page = state.card_select;
  if (!page) return null;
  const cards = page.cards ?? [];
  const prefix = page.transform_selection?.SelectedCards ?? page.selected_cards ?? [];
  const required = page.transform_selection?.RequiredCount ?? page.max_cards ?? 1;
  const actions = page.selection_actions ?? [];

  const targets = cards.map((card, index) => {
    const action = actions.find(a =>
      a.Legal === true
      && (card.card_instance_id ? a.CardInstanceId === card.card_instance_id : a.TargetIndex === (card.index ?? index)),
    );
    const order = action?.TransformSelectionOrder;
    const step = action?.TransformSequenceIndex;
    const result = action?.PredictedReplacementSequence?.find(r => r.SequenceIndex === step);
    const bound = action?.PredictionResolved === true
      && (!action.RunSessionId || action.RunSessionId === state.run_session_id)
      && (action.StateRevision === undefined || action.StateRevision === state.state_revision)
      && Number.isInteger(step)
      && step === prefix.length
      && order?.length === prefix.length + 1
      && order[step!]?.SourceCardInstanceId === card.card_instance_id
      && (!order[step!]?.SourceCardId || order[step!]?.SourceCardId === card.id)
      && Boolean(card.card_instance_id)
      && prefix.every((c, i) => Boolean(c.card_instance_id) && c.card_instance_id === order![i]?.SourceCardInstanceId)
      && result?.SourceBindingStatus === 'BoundToSelectedSource'
      && Boolean(result.ResultCardId)
      && result.ResultCardId === action.PredictedReplacementCardId;

    const toReplacementView = (r: NonNullable<typeof result>) => compactTransformCardView({
      id: r.ResultCardId,
      name: r.ResultCardName,
      description: r.ResultDescription,
      cost: r.ResultCost,
      type: r.ResultType,
      is_upgraded: r.ResultIsUpgraded,
      upgrades: r.ResultUpgrades,
    });

    const boundSteps = bound && order
      ? order.flatMap((source, position) => {
          const r = action?.PredictedReplacementSequence?.find(entry => entry.SequenceIndex === position);
          return r?.SourceBindingStatus === 'BoundToSelectedSource'
            && r.ResultCardId
            && cards.some(c => c.card_instance_id === source.SourceCardInstanceId && c.id === source.SourceCardId)
            ? [{ source_instance_id: source.SourceCardInstanceId, replacement: toReplacementView(r) }]
            : [];
        })
      : [];

    return {
      index: card.index ?? index,
      source_name: card.name,
      source_id: card.id,
      status: bound ? 'bound_next_step' : 'unresolved',
      step: prefix.length,
      replacement: bound && result ? toReplacementView(result) : null,
      ...(boundSteps.length ? { bound_steps: boundSteps } : {}),
    };
  });

  const sequence = page.transform_sequence_prediction;
  const nativeIndex = (idx: number) => cards.findIndex((card, position) => (card.index ?? position) === idx);
  const selected = prefix.map(c => cards.findIndex(card => card.card_instance_id === c.card_instance_id));
  const resultCards = sequence?.result_cards ?? [];
  const validResults = Array.isArray(resultCards)
    && resultCards.every(c => c && typeof c.id === 'string' && typeof c.name === 'string' && Number.isSafeInteger(c.prediction_ref))
    && new Set(resultCards.map(c => c.prediction_ref)).size === resultCards.length;
  const resultRefs = new Set(validResults ? resultCards.map(c => c.prediction_ref) : []);
  const candidateIds = new Set(candidates.filter(c => c.index >= 0).map(c => c.index));

  const groups = sequence?.status === 'ready'
    && sequence.required_count === required
    && validResults
    && Array.isArray(sequence.selected_prefix)
    && JSON.stringify(sequence.selected_prefix.map(nativeIndex)) === JSON.stringify(selected)
    ? (sequence.outcome_groups ?? []).flatMap(group => {
        if (!Array.isArray(group.result_refs) || group.result_refs.length !== required || !group.result_refs.every(r => resultRefs.has(r))) {
          return [];
        }
        const orders = (group.orders ?? [])
          .map(order => (Array.isArray(order) ? order.map(nativeIndex) : []))
          .filter(order =>
            order.length === required
            && new Set(order).size === order.length
            && order.every(i => i >= 0)
            && selected.every((index, position) => order[position] === index)
            && order.slice(selected.length).every(i => candidateIds.has(i)),
          );
        return orders.length ? [{ result_refs: group.result_refs, orders }] : [];
      })
    : [];

  return {
    required_count: required,
    selected_prefix: selected,
    targets,
    sequence: groups.length
      ? {
          status: 'ready',
          coverage: sequence?.coverage,
          result_cards: resultCards.map(c => ({ prediction_ref: c.prediction_ref, ...compactTransformCardView(c) })),
          outcome_groups: groups,
        }
      : { status: 'unresolved', coverage: 'known_next_step_only' },
    comparison_note: '对比失去原牌用途与替换后新牌面（result_cards / replacement）的净收益；未解析步骤保持未知，不默认只变基础牌。',
  };
}
