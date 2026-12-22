/**
 * 自主直播「半幕」切分：每幕以中段宝箱房为界，宝箱房本身及其结算归上半幕；
 * 离开宝箱房进入下一层/下一个房间起归下半幕。整幕都没有可用地图时按幕内相对楼层过半兜底。
 */
import { getSts2Act, getSts2Floor } from './state-utils.ts';
import type { Sts2GameState, Sts2MapNode } from './types.ts';

export type Sts2LiveHalf = 1 | 2;

export interface Sts2LiveActLayout {
  act: number;
  /** 中段宝箱房所在的地图行；地图里没有宝箱节点时缺省。 */
  treasureRow?: number;
  /** 地图最后一行（Boss 行）。 */
  maxRow?: number;
  /** 同一幕内 floor - row 的固定偏移；用于没有地图数据的房间按楼层反推行号。 */
  floorOffset?: number;
}

/** 各幕第 0 行对应的楼层（只在整幕都没有见过地图时兜底使用）。 */
const ACT_ROW_ZERO_FLOOR_FALLBACK: Record<number, number> = { 1: 1, 2: 18, 3: 34 };
/** 下半幕开始的相对楼层（1 起算）；本游戏各幕 16 层、中段宝箱约在 10/9/8 层，取宝箱后一层。 */
const ACT_HALF_START_RELATIVE_FLOOR_FALLBACK: Record<number, number> = { 1: 11, 2: 10, 3: 9 };

function nodeRow(node: Sts2MapNode): number | undefined {
  const row = node.y ?? node.row;
  return typeof row === 'number' && Number.isFinite(row) ? row : undefined;
}

function isTreasureNode(node: Sts2MapNode): boolean {
  return node.type === 'Treasure' || node.symbol === 'T';
}

/** 当前地图所在行；优先 current_position，其次 current_y 与 is_current 节点。 */
export function currentSts2MapRow(state: Sts2GameState): number | undefined {
  const map = state.map;
  if (!map) return undefined;
  const posRow = map.current_position?.row;
  if (typeof posRow === 'number' && Number.isFinite(posRow)) return posRow;
  if (typeof map.current_y === 'number' && Number.isFinite(map.current_y)) return map.current_y;
  for (const node of (map.nodes ?? []).flat() as Sts2MapNode[]) {
    if (node?.is_current) {
      const row = nodeRow(node);
      if (row !== undefined) return row;
    }
  }
  return undefined;
}

/** 从带地图的状态提取本幕布局（宝箱行、最大行、楼层偏移）；没有地图节点返回 null。 */
export function analyzeLiveActLayout(state: Sts2GameState): Sts2LiveActLayout | null {
  const map = state.map;
  if (!map || !Array.isArray(map.nodes) || !map.nodes.length) return null;
  const flat = map.nodes.flat() as Sts2MapNode[];
  let maxRow: number | undefined;
  const treasureRows: number[] = [];
  for (const node of flat) {
    const row = nodeRow(node);
    if (row === undefined) continue;
    maxRow = maxRow === undefined ? row : Math.max(maxRow, row);
    if (isTreasureNode(node)) treasureRows.push(row);
  }
  if (maxRow === undefined) return null;
  // 多个宝箱行时取最靠近幕中段的那一行，避免特殊事件/额外宝箱把切分点带偏。
  const middle = maxRow / 2;
  const treasureRow = treasureRows.length
    ? treasureRows.reduce((best, row) => Math.abs(row - middle) < Math.abs(best - middle) ? row : best, treasureRows[0]!)
    : undefined;
  const floor = getSts2Floor(state);
  const row = currentSts2MapRow(state);
  const floorOffset = row !== undefined && floor > 0 ? floor - row : undefined;
  return {
    act: getSts2Act(state),
    ...(treasureRow !== undefined ? { treasureRow } : {}),
    maxRow,
    ...(floorOffset !== undefined ? { floorOffset } : {}),
  };
}

export interface ResolveLiveHalfInput {
  state?: Sts2GameState;
  act: number;
  layout?: Sts2LiveActLayout;
}

/**
 * 判定一条播报属于上半幕（1）还是下半幕（2）：
 * 1) 有宝箱行时：宝箱房所在行及之前为 1，进入更后面的行起为 2；
 * 2) 有地图但无宝箱行时：按相对行号过半；
 * 3) 整幕都没见过地图时：按幕内相对楼层过半兜底。
 */
export function resolveLiveHalf(input: ResolveLiveHalfInput): Sts2LiveHalf {
  const { state, act, layout } = input;
  const floor = state ? getSts2Floor(state) : 0;
  const currentRow = state ? currentSts2MapRow(state) : undefined;
  const effectiveRow = currentRow ?? (floor > 0 && layout?.floorOffset !== undefined ? floor - layout.floorOffset : undefined);
  if (layout?.treasureRow !== undefined && effectiveRow !== undefined) {
    return effectiveRow > layout.treasureRow ? 2 : 1;
  }
  if (layout?.maxRow !== undefined && effectiveRow !== undefined) {
    return effectiveRow > layout.maxRow / 2 ? 2 : 1;
  }
  const rowZeroFloor = layout?.floorOffset ?? ACT_ROW_ZERO_FLOOR_FALLBACK[act];
  if (floor > 0 && rowZeroFloor !== undefined) {
    const relativeFloor = floor - rowZeroFloor + 1;
    const halfStart = ACT_HALF_START_RELATIVE_FLOOR_FALLBACK[act] ?? 9;
    return relativeFloor >= halfStart ? 2 : 1;
  }
  return 1;
}
