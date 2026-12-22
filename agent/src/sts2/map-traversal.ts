import type { Sts2MapNode, Sts2MapState } from './types.ts';

type Position = { x: number; y: number };
export const mapPosition = (node: Sts2MapNode): Position => ({ x: node.x ?? node.col ?? 0, y: node.y ?? node.row ?? 0 });
export const mapPositionKey = (node: Position): string => `${node.x},${node.y}`;
export const mapNodes = (map: Sts2MapState): Sts2MapNode[] => (map.nodes ?? []).flat() as Sts2MapNode[];
export const currentMapPosition = (map: Sts2MapState): Position | undefined => {
  const x = map.current_x ?? map.current_position?.col, y = map.current_y ?? map.current_position?.row;
  return x === undefined || y === undefined ? undefined : { x, y };
};
export function ordinaryMapChildren(node: Sts2MapNode): Position[] {
  return (node.leads_to ?? node.children ?? []).map(child => Array.isArray(child)
    ? { x: child[0], y: child[1] } : mapPosition(child));
}
export const freeTravelBudget = (map: Sts2MapState): number | null => map.traversal?.free_travel.remaining_uses ?? null;
export const traversalIdentity = (map: Sts2MapState): string => JSON.stringify(map.traversal
  ? { scope: map.traversal.free_travel.scope, consumption: map.traversal.free_travel.consumption,
    providers: map.traversal.free_travel.providers.map(provider => provider.id).sort() } : null);

/** 不凭遗物名推断可达性；额外边由游戏端提供，普通边优先且不收费。 */
export function mapTransitionCost(map: Sts2MapState, from: Position, to: Position): number | null {
  if (to.y <= from.y) return null;
  const source = mapNodes(map).find(node => mapPositionKey(mapPosition(node)) === mapPositionKey(from));
  if (source && ordinaryMapChildren(source).some(child => mapPositionKey(child) === mapPositionKey(to))) return 0;
  return map.traversal?.extra_edges.some(edge => edge.from[0] === from.x && edge.from[1] === from.y
    && edge.to[0] === to.x && edge.to[1] === to.y) ? 1 : null;
}

export function remainingRouteCost(map: Sts2MapState, route: Position[]): number | null {
  let from = currentMapPosition(map), cost = 0;
  for (const to of route) {
    if (from) {
      const step = mapTransitionCost(map, from, to);
      if (step === null) return null;
      cost += step;
    }
    from = to;
  }
  return cost;
}

/** 分享图只画当前点及未来路径，已消耗的跨线不再次参与剩余预算核验。 */
export function mapRouteFromCurrent(map: Sts2MapState | undefined, route: Position[]): Position[] {
  const current = map && currentMapPosition(map);
  if (!current) return route;
  const index = route.findIndex(node => node.x === current.x && node.y === current.y);
  return index >= 0 ? route.slice(index) : [current, ...route];
}
