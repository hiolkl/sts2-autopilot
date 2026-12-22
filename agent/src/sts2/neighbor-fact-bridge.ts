/**
 * 独立模式占位：外置 Neighbor 事实桥接已剥离，仅保留本地存储引用类型。
 */
export interface Sts2RuntimeFact {
  kind: 'state' | 'action' | 'run_request';
  runId: number;
  observedAtMs: number;
  payload: Record<string, any>;
}
