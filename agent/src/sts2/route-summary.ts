/**
 * 整幕路线摘要：在地图分层 DAG 上做一遍拓扑 DP，给出每个出口候选的确定性余量。
 *
 * 只读游戏端给出的边：普通子节点 + 通行 Hook 的额外边。自由移动按剩余次数计入，
 * 不会给出与实际走法矛盾的约束；无法确定的收益与战损一律不写。
 */
import type { Sts2MapState } from './types.ts';
import { freeTravelBudget, mapNodes, mapPosition, mapPositionKey, ordinaryMapChildren } from './map-traversal.ts';

/** 路线条数封顶：防止大分支地图把计数撑成溢出值。 */
const PATHS_CAP = 9999;

/** 摘要里统计的房间类型。首领只用来确定终点，不进区间。 */
const RANGE_TYPES = ['elite', 'rest', 'shop', 'monster', 'unknown'] as const;
type RangeType = typeof RANGE_TYPES[number];

const TYPE_OF: Readonly<Record<string, RangeType>> = {
  elite: 'elite',
  restsite: 'rest',
  shop: 'shop',
  monster: 'monster',
  unknown: 'unknown',
  event: 'unknown',
};

export interface Sts2RouteRange {
  min: number;
  max: number;
}

export interface Sts2RouteSummary {
  /** 到路线终点的剩余行数（边数）。 */
  rows: number;
  /** 剩余可达路线条数，封顶 PATHS_CAP。 */
  paths: number;
  elite: Sts2RouteRange;
  rest: Sts2RouteRange;
  shop: Sts2RouteRange;
  monster: Sts2RouteRange;
  unknown: Sts2RouteRange;
  /** 前面已经过营地的精英最多数量。 */
  elite_after_rest: number;
  /** 到最近营地 / 商店的最少步数；不可达时 null。 */
  to_rest: number | null;
  to_shop: number | null;
  /** 到下一个营地（无营地则到终点）前还要打的战斗数与精英数。 */
  fights_to_rest: number;
  elites_to_rest: number;
  /** 摘要是否用到了通行 Hook 的跨列边。 */
  free_travel: boolean;
}

interface Edge {
  key: string;
  cost: number;
}

interface Aggregate {
  paths: number;
  rows: number;
  counts: Record<RangeType, Sts2RouteRange>;
  toRest: number | null;
  toShop: number | null;
  fights: number;
  elites: number;
}

const range = (value: number): Sts2RouteRange => ({ min: value, max: value });

const emptyCounts = (): Record<RangeType, Sts2RouteRange> => ({
  elite: range(0), rest: range(0), shop: range(0), monster: range(0), unknown: range(0),
});

function roomType(type: string | undefined): RangeType | undefined {
  return TYPE_OF[String(type ?? '').trim().toLowerCase()];
}

function isBoss(type: string | undefined): boolean {
  return String(type ?? '').trim().toLowerCase() === 'boss';
}

/**
 * 计算某个出口的整幕摘要。`start` 是该候选进入的第一个节点；
 * 起点不在图上或没有可走的后继时返回 undefined。
 */
export function summarizeSts2Route(
  map: Sts2MapState | undefined,
  start: { x: number; y: number } | undefined,
): Sts2RouteSummary | undefined {
  if (!map || !start) return undefined;
  const nodes = mapNodes(map);
  if (!nodes.length) return undefined;
  const byKey = new Map(nodes.map(node => [mapPositionKey(mapPosition(node)), node]));
  const startKey = `${start.x},${start.y}`;
  if (!byKey.has(startKey)) return undefined;

  // 与 route-options 一致：剩余次数未知时只允许当前已声明的跨线。
  const budget = freeTravelBudget(map) ?? (map.traversal ? 1 : 0);
  const edges = buildForwardEdges(map, byKey, budget);

  const memo = new Map<string, Aggregate>();
  const walk = (key: string, usesLeft: number): Aggregate => {
    const cacheKey = `${key}:${usesLeft}`;
    const cached = memo.get(cacheKey);
    if (cached) return cached;
    const node = byKey.get(key)!;
    const type = node.type ?? node.symbol;
    const own = emptyCounts();
    const ownType = roomType(type);
    if (ownType) own[ownType] = range(1);
    const next = (edges.get(key) ?? []).filter(edge => edge.cost <= usesLeft);

    let result: Aggregate;
    if (!next.length) {
      const rest = ownType === 'rest';
      const boss = isBoss(type);
      result = {
        paths: 1, rows: 0, counts: own,
        toRest: rest ? 0 : null,
        toShop: ownType === 'shop' ? 0 : null,
        fights: rest || boss ? 0 : (ownType === 'monster' || ownType === 'elite' ? 1 : 0),
        elites: rest || boss ? 0 : (ownType === 'elite' ? 1 : 0),
      };
    } else {
      const children = next.map(edge => walk(edge.key, usesLeft - edge.cost));
      const counts = own;
      for (const t of RANGE_TYPES) {
        counts[t] = {
          min: own[t].min + Math.min(...children.map(child => child.counts[t].min)),
          max: own[t].max + Math.max(...children.map(child => child.counts[t].max)),
        };
      }
      const nearest = (pick: (child: Aggregate) => number | null): number | null => {
        const values = children.map(pick).filter((value): value is number => value !== null);
        return values.length ? 1 + Math.min(...values) : null;
      };
      const stop = ownType === 'rest' || isBoss(type);
      result = {
        paths: Math.min(PATHS_CAP, children.reduce((sum, child) => sum + child.paths, 0)),
        rows: 1 + Math.max(...children.map(child => child.rows)),
        counts,
        toRest: ownType === 'rest' ? 0 : nearest(child => child.toRest),
        toShop: ownType === 'shop' ? 0 : nearest(child => child.toShop),
        fights: stop ? 0 : (ownType === 'monster' || ownType === 'elite' ? 1 : 0)
          + Math.min(...children.map(child => child.fights)),
        elites: stop ? 0 : (ownType === 'elite' ? 1 : 0)
          + Math.min(...children.map(child => child.elites)),
      };
    }
    memo.set(cacheKey, result);
    return result;
  };

  // 「前面有火堆的精英」按上一精英后是否已过营地分两态递推，取最大值。
  const restMemo = new Map<string, number>();
  const walkEliteAfterRest = (key: string, usesLeft: number, passedRest: boolean): number => {
    const cacheKey = `${key}:${usesLeft}:${passedRest ? 1 : 0}`;
    const cached = restMemo.get(cacheKey);
    if (cached !== undefined) return cached;
    const node = byKey.get(key)!;
    const type = node.type ?? node.symbol;
    const normalized = roomType(type);
    const isElite = normalized === 'elite';
    const counted = isElite && passedRest ? 1 : 0;
    const nextPassedRest = normalized === 'rest' ? true : (isElite ? false : passedRest);
    const next = (edges.get(key) ?? []).filter(edge => edge.cost <= usesLeft);
    const best = next.length
      ? Math.max(...next.map(edge => walkEliteAfterRest(edge.key, usesLeft - edge.cost, nextPassedRest)))
      : 0;
    const value = counted + best;
    restMemo.set(cacheKey, value);
    return value;
  };

  const total = walk(startKey, budget);
  return {
    rows: total.rows,
    paths: total.paths,
    elite: total.counts.elite,
    rest: total.counts.rest,
    shop: total.counts.shop,
    monster: total.counts.monster,
    unknown: total.counts.unknown,
    elite_after_rest: walkEliteAfterRest(startKey, budget, false),
    to_rest: total.toRest,
    to_shop: total.toShop,
    fights_to_rest: total.fights,
    elites_to_rest: total.elites,
    free_travel: budget > 0 && (map.traversal?.extra_edges?.length ?? 0) > 0,
  };
}

const span = (value: Sts2RouteRange): string => value.min === value.max
  ? String(value.min)
  : `${value.min}-${value.max}`;

export interface Sts2MapShopSummary {
  earliestShopSteps: number | null;
  reachableShopRows: number[];
  earlyShopBest?: {
    steps: number;
    row: number;
    max_rest: number;
    max_elite: number;
  };
  twoShopBest?: {
    max_rest: number;
    min_monsters: number;
    overall_max_rest: number;
    overall_min_monsters: number;
  };
}

function buildForwardEdges(
  map: Sts2MapState,
  byKey: ReadonlyMap<string, ReturnType<typeof mapNodes>[number]>,
  budget: number,
): Map<string, Edge[]> {
  const edges = new Map<string, Edge[]>();
  for (const node of byKey.values()) {
    const from = mapPosition(node), key = mapPositionKey(from);
    const targets = new Map<string, number>();
    for (const child of ordinaryMapChildren(node)) targets.set(mapPositionKey(child), 0);
    if (budget > 0) {
      for (const edge of map.traversal?.extra_edges ?? []) {
        if (edge.from[0] !== from.x || edge.from[1] !== from.y) continue;
        const to = `${edge.to[0]},${edge.to[1]}`;
        if (!targets.has(to)) targets.set(to, 1);
      }
    }
    edges.set(key, [...targets]
      .filter(([to]) => byKey.has(to) && mapPosition(byKey.get(to)!).y > from.y)
      .map(([to, cost]) => ({ key: to, cost })));
  }
  return edges;
}

/**
 * 统计从一组出口起点可达的全图商店分布与前半幕（5 步内）早店的最优发育潜力。
 * `start` 本身是商店时计为第 1 步。
 */
export function summarizeSts2MapShops(
  map: Sts2MapState | undefined,
  starts: ReadonlyArray<{ x: number; y: number }>,
): Sts2MapShopSummary | undefined {
  if (!map || !starts.length) return undefined;
  const nodes = mapNodes(map);
  if (!nodes.length) return undefined;
  const byKey = new Map(nodes.map(node => [mapPositionKey(mapPosition(node)), node]));
  const budget = freeTravelBudget(map) ?? (map.traversal ? 1 : 0);
  const edges = buildForwardEdges(map, byKey, budget);

  const validStartKeys = starts
    .map(s => `${s.x},${s.y}`)
    .filter(k => byKey.has(k));
  if (!validStartKeys.length) return undefined;

  const shopRows = new Set<number>();
  let earliestShopSteps: number | null = null;
  let earlyShopBest: Sts2MapShopSummary['earlyShopBest'];

  // 缓存每个节点在剩余跨线次数下的「最大火堆 / 最大精英」用于早店后半段潜力估算
  const tailMemo = new Map<string, { rest: number; elite: number }>();
  const walkTail = (key: string, usesLeft: number): { rest: number; elite: number } => {
    const cacheKey = `${key}:${usesLeft}`;
    const cached = tailMemo.get(cacheKey);
    if (cached) return cached;
    const node = byKey.get(key)!;
    const t = roomType(node.type ?? node.symbol);
    const ownRest = t === 'rest' ? 1 : 0;
    const ownElite = t === 'elite' ? 1 : 0;
    const next = (edges.get(key) ?? []).filter(edge => edge.cost <= usesLeft);
    let maxRest = ownRest;
    let maxElite = ownElite;
    for (const edge of next) {
      const child = walkTail(edge.key, usesLeft - edge.cost);
      if (ownRest + child.rest > maxRest) maxRest = ownRest + child.rest;
      if (ownElite + child.elite > maxElite) maxElite = ownElite + child.elite;
    }
    const val = { rest: maxRest, elite: maxElite };
    tailMemo.set(cacheKey, val);
    return val;
  };

  interface SearchState {
    key: string;
    usesLeft: number;
    steps: number;
    restSoFar: number;
    eliteSoFar: number;
  }

  const visitedBest = new Map<string, string>();
  const queue: SearchState[] = validStartKeys.map(key => {
    const t = roomType(byKey.get(key)!.type ?? byKey.get(key)!.symbol);
    return {
      key,
      usesLeft: budget,
      steps: 1,
      restSoFar: t === 'rest' ? 1 : 0,
      eliteSoFar: t === 'elite' ? 1 : 0,
    };
  });

  while (queue.length > 0) {
    const cur = queue.shift()!;
    const visitKey = `${cur.key}:${cur.usesLeft}:${cur.steps}`;
    const scoreSig = `${cur.restSoFar},${cur.eliteSoFar}`;
    const prevSig = visitedBest.get(visitKey);
    if (prevSig) {
      const [pr, pe] = prevSig.split(',').map(Number);
      if (pr >= cur.restSoFar && pe >= cur.eliteSoFar) continue;
    }
    visitedBest.set(visitKey, scoreSig);

    const node = byKey.get(cur.key)!;
    const pos = mapPosition(node);
    const t = roomType(node.type ?? node.symbol);
    if (t === 'shop') {
      shopRows.add(pos.y);
      if (earliestShopSteps === null || cur.steps < earliestShopSteps) {
        earliestShopSteps = cur.steps;
      }
      if (cur.steps <= 5) {
        const tail = walkTail(cur.key, cur.usesLeft);
        const totalRest = cur.restSoFar + tail.rest;
        const totalElite = cur.eliteSoFar + tail.elite;
        if (
          !earlyShopBest
          || (totalRest + totalElite) > (earlyShopBest.max_rest + earlyShopBest.max_elite)
          || ((totalRest + totalElite) === (earlyShopBest.max_rest + earlyShopBest.max_elite) && cur.steps < earlyShopBest.steps)
          || ((totalRest + totalElite) === (earlyShopBest.max_rest + earlyShopBest.max_elite) && cur.steps === earlyShopBest.steps && pos.y < earlyShopBest.row)
        ) {
          earlyShopBest = {
            steps: cur.steps,
            row: pos.y,
            max_rest: totalRest,
            max_elite: totalElite,
          };
        }
      }
    }

    for (const edge of edges.get(cur.key) ?? []) {
      if (edge.cost > cur.usesLeft) continue;
      const nextNode = byKey.get(edge.key)!;
      const nt = roomType(nextNode.type ?? nextNode.symbol);
      queue.push({
        key: edge.key,
        usesLeft: cur.usesLeft - edge.cost,
        steps: cur.steps + 1,
        restSoFar: cur.restSoFar + (nt === 'rest' ? 1 : 0),
        eliteSoFar: cur.eliteSoFar + (nt === 'elite' ? 1 : 0),
      });
    }
  }

  // 统计至少经过 needShops(0/2) 家商店时的最大火堆与最少普通战，衡量多店路线的发育代价
  const quotaMemo = new Map<string, { reachable: boolean; maxRest: number; minMonsters: number }>();
  const walkShopQuota = (
    key: string,
    usesLeft: number,
    needShops: 0 | 1 | 2,
  ): { reachable: boolean; maxRest: number; minMonsters: number } => {
    const cacheKey = `${key}:${usesLeft}:${needShops}`;
    const cached = quotaMemo.get(cacheKey);
    if (cached) return cached;
    const node = byKey.get(key)!;
    const t = roomType(node.type ?? node.symbol);
    const nextNeed = (t === 'shop' ? Math.max(0, needShops - 1) : needShops) as 0 | 1 | 2;
    const ownRest = t === 'rest' ? 1 : 0;
    const ownMon = t === 'monster' ? 1 : 0;
    const next = (edges.get(key) ?? []).filter(edge => edge.cost <= usesLeft);
    if (!next.length) {
      const val = nextNeed === 0
        ? { reachable: true, maxRest: ownRest, minMonsters: ownMon }
        : { reachable: false, maxRest: -1, minMonsters: Number.POSITIVE_INFINITY };
      quotaMemo.set(cacheKey, val);
      return val;
    }
    let reachable = false;
    let maxRest = -1;
    let minMonsters = Number.POSITIVE_INFINITY;
    for (const edge of next) {
      const child = walkShopQuota(edge.key, usesLeft - edge.cost, nextNeed);
      if (!child.reachable) continue;
      reachable = true;
      if (ownRest + child.maxRest > maxRest) maxRest = ownRest + child.maxRest;
      if (ownMon + child.minMonsters < minMonsters) minMonsters = ownMon + child.minMonsters;
    }
    const val = { reachable, maxRest, minMonsters };
    quotaMemo.set(cacheKey, val);
    return val;
  };

  let overallMaxRest = -1;
  let overallMinMonsters = Number.POSITIVE_INFINITY;
  let twoShopMaxRest = -1;
  let twoShopMinMonsters = Number.POSITIVE_INFINITY;
  let twoShopReachable = false;
  for (const key of validStartKeys) {
    const all = walkShopQuota(key, budget, 0);
    if (all.reachable) {
      if (all.maxRest > overallMaxRest) overallMaxRest = all.maxRest;
      if (all.minMonsters < overallMinMonsters) overallMinMonsters = all.minMonsters;
    }
    const two = walkShopQuota(key, budget, 2);
    if (two.reachable) {
      twoShopReachable = true;
      if (two.maxRest > twoShopMaxRest) twoShopMaxRest = two.maxRest;
      if (two.minMonsters < twoShopMinMonsters) twoShopMinMonsters = two.minMonsters;
    }
  }
  const twoShopBest: Sts2MapShopSummary['twoShopBest'] = twoShopReachable && overallMaxRest >= 0
    ? {
        max_rest: twoShopMaxRest,
        min_monsters: twoShopMinMonsters,
        overall_max_rest: overallMaxRest,
        overall_min_monsters: overallMinMonsters,
      }
    : undefined;

  return {
    earliestShopSteps,
    reachableShopRows: [...shopRows].sort((a, b) => a - b),
    ...(earlyShopBest ? { earlyShopBest } : {}),
    ...(twoShopBest ? { twoShopBest } : {}),
  };
}

/**
 * 摘要的单行紧凑写法，供候选提示词使用（约 50–70 字符）。
 * 只有确实存在跨列边时才标注自由移动。
 */
export function formatSts2RouteSummary(summary: Sts2RouteSummary): string {
  const parts = [
    `余${summary.rows}行${summary.paths >= PATHS_CAP ? `${PATHS_CAP}+` : summary.paths}路`,
    `精${span(summary.elite)}`,
    `营${span(summary.rest)}`,
    `商${span(summary.shop)}`,
    `战${span(summary.monster)}`,
    `未${span(summary.unknown)}`,
    `带营精${summary.elite_after_rest}`,
    `近营${summary.to_rest ?? '-'}`,
    `近商${summary.to_shop ?? '-'}`,
    `至营战${summary.fights_to_rest}精${summary.elites_to_rest}`,
  ];
  if (summary.free_travel) parts.push('含自由移动');
  return parts.join(' ');
}
