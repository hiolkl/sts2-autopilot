/**
 * 独立模式占位：外置 Neighbor 决策桥接已剥离，仅保留本地存储引用类型。
 */
export type Sts2StoredDecisionSource =
  | 'neighbor_persona'
  | 'heuristic_fallback'
  | 'audience'
  | 'mechanical'
  | 'model'
  | (string & {});

export interface Sts2DecisionMemoryRecord {
  decisionId: string;
  runId: number;
  decision: string;
  act: number;
  floor: number;
  state: Record<string, unknown>;
  candidates: Array<{ index: number; label: string }>;
  selectedIndex: number;
  reason: string;
  decisionSource: Sts2StoredDecisionSource;
  executed: boolean;
  receipt: { status: string; success: boolean };
  playbook?: string;
}
