/**
 * 独立模式占位：外部 Neighbor 运行时已剥离，仅保留兼容类型定义与明确报错。
 */
export interface NeighborExecutionRequest {
  [key: string]: any;
}

export interface NeighborExecutionAnswer {
  [key: string]: any;
}

export async function executeNeighborRequest(
  _req: NeighborExecutionRequest,
  _opts?: unknown,
): Promise<NeighborExecutionAnswer> {
  throw new Error('独立开源模式下已禁用外置 Neighbor 运行时，请使用 local 决策后端。');
}
