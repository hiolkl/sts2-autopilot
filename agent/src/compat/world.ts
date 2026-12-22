/**
 * 独立模式下的配置段类型与工具描述辅助函数（替代宿主 world.ts）。
 */
import type { ToolDef } from './types.ts';

export type WorldSection = Record<string, unknown>;

export interface WorldDefinition<TConfig extends WorldSection = WorldSection> {
  id: string;
  label: string;
  describe?: Record<string, unknown>;
  defaults: () => TConfig;
  create: (ctx: unknown) => unknown;
}

export function describeTools(
  tools: ReadonlyArray<ToolDef<any>>,
  descriptions?: Record<string, string>,
): Array<{ name: string; description: string }> {
  return tools.map((t) => {
    const name = t.name ?? '';
    return {
      name,
      description: descriptions?.[name] ?? t.description ?? '',
    };
  });
}
