/**
 * 决策来源标签。
 *
 * 写入只有四种：模型判断、确定性代码路径、复用已定整幕路线、群友投票。
 * `neighbor_persona` 与 `heuristic_fallback` 只用于读取历史记录，不再写入。
 */
export type Sts2DecisionSource = 'local_model' | 'deterministic' | 'route_plan' | 'audience';

/** 存储层接受的取值，含已停止写入的历史标签。 */
export type Sts2StoredDecisionSource = Sts2DecisionSource | 'neighbor_persona' | 'heuristic_fallback';

export const STS2_STORED_DECISION_SOURCES: readonly Sts2StoredDecisionSource[] = [
  'local_model', 'deterministic', 'route_plan', 'audience', 'neighbor_persona', 'heuristic_fallback',
];

export function isSts2StoredDecisionSource(value: unknown): value is Sts2StoredDecisionSource {
  return typeof value === 'string' && (STS2_STORED_DECISION_SOURCES as readonly string[]).includes(value);
}

/** 该来源是否来自一次真实推理；确定性路径与路线复用没有推理依据。 */
export function isSts2ModelDecisionSource(value: Sts2StoredDecisionSource): boolean {
  return value === 'local_model' || value === 'audience' || value === 'neighbor_persona';
}
