import type { Sts2CardState, Sts2GameState } from './types.ts';

/** 只绑定原生整组预测中实际存在的顺序；未覆盖的顺序仍按未知结果选择。 */
export function getSts2TransformPlan(state: Sts2GameState, indexes: number[]): Sts2CardState[] | undefined {
  const page = state.card_select;
  const prediction = page?.transform_sequence_prediction;
  if (prediction?.status !== 'ready') return undefined;
  const prefix = prediction.selected_prefix ?? [];
  const order = [...prefix, ...indexes.map(index => page?.cards?.[index]?.index ?? index)];
  const group = prediction.outcome_groups?.find(item => item.orders.some(candidate => JSON.stringify(candidate) === JSON.stringify(order)));
  if (!group || group.result_refs.length !== order.length) return undefined;
  const results = group.result_refs.map(ref => prediction.result_cards?.find(card => card.prediction_ref === ref));
  return results.every(card => card !== undefined) ? results.slice(prefix.length) as Sts2CardState[] : undefined;
}

export function isSts2TransformResultCurrent(state: Sts2GameState, instanceId: string | undefined, expected: Sts2CardState): boolean {
  if (!instanceId) return false;
  const action = state.card_select?.selection_actions?.find(item => item.CardInstanceId === instanceId);
  const step = action?.PredictedReplacementSequence?.find(item => item.SequenceIndex === action.TransformSequenceIndex);
  return action?.Legal === true && action.PredictionResolved === true && action.PredictedReplacementCardId === expected.id
    && step?.SourceBindingStatus === 'BoundToSelectedSource' && step.ResultCardId === expected.id
    && (expected.description === undefined || step.ResultDescription === expected.description)
    && (step.ResultCost === undefined || String(step.ResultCost) === String(expected.cost))
    && (step.ResultIsUpgraded === undefined || step.ResultIsUpgraded === expected.is_upgraded);
}
