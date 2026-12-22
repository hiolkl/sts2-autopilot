import type { Sts2MapNode, Sts2MapState } from './types.ts';
import { currentMapPosition, freeTravelBudget, mapNodes, mapPosition, mapPositionKey,
  mapTransitionCost, ordinaryMapChildren } from './map-traversal.ts';

export interface Sts2RoutePlanStep {
  x: number;
  y: number;
  type: string;
  /** 进入此节点消耗的跨线次数，普通连线省略。 */
  free_travel_cost?: number;
}

function normalizeRouteNodeType(node: Sts2MapNode): string {
  if (node.type) {
    if (node.type === 'RestSite' || node.type === 'Rest') return 'RestSite';
    if (node.type === 'Elite') return 'Elite';
    if (node.type === 'Shop') return 'Shop';
    if (node.type === 'Treasure') return 'Treasure';
    if (node.type === 'Boss') return 'Boss';
    if (node.type === 'Event' || node.type === 'Unknown') return 'Event';
    if (node.type === 'Monster') return 'Monster';
    return node.type;
  }
  const sym = node.symbol;
  if (sym === 'R') return 'RestSite';
  if (sym === 'E') return 'Elite';
  if (sym === '$') return 'Shop';
  if (sym === 'T') return 'Treasure';
  if (sym === 'B') return 'Boss';
  if (sym === '?') return 'Event';
  return 'Monster';
}

/** 未知房与事件房在地图数据里是两个类型名，判定时一视同仁。 */
function isEventNode(node: { type?: string; symbol?: string }): boolean {
  return node.type === 'Event' || node.type === 'Unknown' || (!node.type && node.symbol === '?');
}

function parseRouteChildrenCoords(node: Sts2MapNode): Array<{ x: number; y: number }> {
  if (node.leads_to && node.leads_to.length > 0) {
    return node.leads_to.map(n => ({ x: n.x ?? n.col ?? 0, y: n.y ?? n.row ?? 0 }));
  }
  if (!node.children || node.children.length === 0) return [];
  return node.children.map(c => (Array.isArray(c)
    ? { x: c[0], y: c[1] }
    : { x: c.x ?? (c as any).col ?? 0, y: c.y ?? (c as any).row ?? 0 }));
}

/** 计算地图拓扑指纹：仅取决于节点坐标、规范化类型与连接拓扑，不受玩家当前位置与状态影响。 */
export function getSts2RouteMapFingerprint(map: Sts2MapState): string {
  const rawNodes = map.nodes ?? [];
  const nodes = Array.isArray(rawNodes[0])
    ? (rawNodes as Sts2MapNode[][]).flat()
    : (rawNodes as Sts2MapNode[]);
  const normalized = nodes.map(node => {
    const x = node.x ?? node.col ?? 0;
    const y = node.y ?? node.row ?? 0;
    const type = normalizeRouteNodeType(node);
    const children = parseRouteChildrenCoords(node).map(c => `${c.x},${c.y}`).sort();
    return { x, y, type, children: children.join('|') };
  });
  normalized.sort((a, b) => a.y - b.y || a.x - b.x);
  return normalized.map(n => `${n.x},${n.y}:${n.type}->[${n.children}]`).join(';');
}

const roomLabels: Record<string, string> = {
  Monster: '普通战斗', Elite: '精英', RestSite: '营地', Treasure: '宝箱',
  Shop: '商店', Unknown: '未知房间', Event: '事件', Boss: '首领', Ancient: '先古之民',
};

export interface Sts2TopologyRoute {
  index: number;
  nodes: Sts2RoutePlanStep[];
  score: number;
  summary: string;
  overview: string;
  shopCount: number;
  projectedHp?: number;
  projectedMinHp?: number;
  goldAtShop?: number;
}

/** 当前出口能保留不同的精英/营地安排时，允许用新局面复核路线。 */
export function hasSts2EliteRouteChoice(routes: Sts2TopologyRoute[]): boolean {
  if (!routes.some(route => route.nodes.some(node => node.type === 'Elite'))) return false;
  const branches = new Map<string, Set<string>>();
  for (const route of routes) {
    const first = route.nodes[0];
    if (!first) continue;
    const key = `${first.x},${first.y}`;
    const profiles = branches.get(key) ?? new Set<string>();
    profiles.add(JSON.stringify(route.nodes.filter(node => node.type === 'Elite' || node.type === 'RestSite')
      .map(node => [node.x, node.y, node.type])));
    branches.set(key, profiles);
  }
  return new Set([...branches.values()].map(profiles => JSON.stringify([...profiles].sort()))).size > 1;
}

/** 路线节奏的原始判定结果，供文本标签与安全分层共用，避免两套口径漂移。 */
interface Sts2RouteRhythm {
  eliteIndices: number[];
  hasConsecutive: boolean;
  consecutivePairs: string[];
  hasUnbuffered: boolean;
  hasShopBetween: boolean;
  monstersBeforeFirstElite: number;
  hasRestBeforeFirstElite: boolean;
}

/** 抽取路线节奏判定：连续精英、精英间是否有火堆缓冲、首精英前无火堆连战数。 */
function inspectSts2RouteRhythm(path: Sts2RoutePlanStep[]): Sts2RouteRhythm {
  const eliteIndices: number[] = [];
  for (let i = 0; i < path.length; i++) {
    if (path[i]?.type === 'Elite') eliteIndices.push(i);
  }
  let monstersBeforeFirstElite = 0;
  let hasRestBeforeFirstElite = false;
  if (eliteIndices.length > 0) {
    for (let i = 0; i < eliteIndices[0]!; i++) {
      if (path[i]?.type === 'RestSite') hasRestBeforeFirstElite = true;
      else if (path[i]?.type === 'Monster') monstersBeforeFirstElite += 1;
    }
  }
  const rhythm: Sts2RouteRhythm = {
    eliteIndices,
    hasConsecutive: false,
    consecutivePairs: [],
    hasUnbuffered: false,
    hasShopBetween: false,
    monstersBeforeFirstElite,
    hasRestBeforeFirstElite,
  };
  for (let k = 0; k < eliteIndices.length - 1; k++) {
    const prev = eliteIndices[k], next = eliteIndices[k + 1];
    if (next === prev + 1) {
      rhythm.hasConsecutive = true;
      const p1 = path[prev], p2 = path[next];
      if (typeof p1.y === 'number' && typeof p2.y === 'number') {
        rhythm.consecutivePairs.push(`F${p1.y + 1}-F${p2.y + 1}`);
      }
    } else {
      const between = path.slice(prev + 1, next);
      if (!between.some(node => node.type === 'RestSite')) {
        rhythm.hasUnbuffered = true;
        if (between.some(node => node.type === 'Shop')) rhythm.hasShopBetween = true;
      }
    }
  }
  return rhythm;
}

/**
 * 路线节奏安全等级，越小越安全。
 * 0：无连续精英且精英间有火堆缓冲；1：无连续精英但存在精英间无火堆缓冲；2：存在连续精英。
 */
export function getSts2RouteRiskTier(path: Sts2RoutePlanStep[]): 0 | 1 | 2 {
  if (!path || path.length === 0) return 0;
  const rhythm = inspectSts2RouteRhythm(path);
  if (rhythm.hasConsecutive) return 2;
  return rhythm.hasUnbuffered ? 1 : 0;
}

/** 计算路线节奏风险标签（首精英前无缓冲多连战、连续精英、精英间无火堆缓冲、分叉退路）。无风险则返回空数组。 */
export function calculateSts2RouteRiskTags(path: Sts2RoutePlanStep[], map?: Sts2MapState): string[] {
  if (!path || path.length === 0) return [];

  const rhythm = inspectSts2RouteRhythm(path);
  const { eliteIndices } = rhythm;
  if (eliteIndices.length === 0) return [];

  const tags: string[] = [];
  if (!rhythm.hasRestBeforeFirstElite && rhythm.monstersBeforeFirstElite >= 3) {
    tags.push('⚠️首精英前' + rhythm.monstersBeforeFirstElite + '战无火堆缓冲');
  }
  if (eliteIndices.length < 2) return tags;
  if (rhythm.hasConsecutive) {
    tags.push(rhythm.consecutivePairs.length > 0
      ? `⚠️连续精英(${rhythm.consecutivePairs.join(',')})` : '⚠️连续精英');
  }
  if (rhythm.hasUnbuffered) {
    tags.push(rhythm.hasShopBetween ? '⚠️两精英间无火堆缓冲(仅有商店)' : '⚠️两精英间无火堆缓冲');
  }

  // 分叉退路判定：仅在提供地图全局有效拓扑邻接时判定，不伪造缺失数据
  const allNodes = map ? mapNodes(map) : [];
  const hasTopology = allNodes.length > 0 && allNodes.some(n => ordinaryMapChildren(n).length > 0);
  if (hasTopology) {
    const firstElite = path[eliteIndices[0]];
    const subsequentEliteKeys = new Set(eliteIndices.slice(1).map(idx => `${path[idx].x},${path[idx].y}`));
    const byKey = new Map(allNodes.map(n => [mapPositionKey(mapPosition(n)), n]));
    const firstKey = `${firstElite.x},${firstElite.y}`;
    const startNode = byKey.get(firstKey);
    if (startNode) {
      const children = ordinaryMapChildren(startNode).map(mapPositionKey);
      if (children.length > 0) {
        let canEvade = false;
        const visited = new Set<string>();
        const dfs = (currKey: string) => {
          if (subsequentEliteKeys.has(currKey)) return;
          const curr = byKey.get(currKey);
          if (!curr) return;
          if (curr.type === 'Boss') { canEvade = true; return; }
          const nextKeys = ordinaryMapChildren(curr).map(mapPositionKey);
          if (nextKeys.length === 0 && mapPosition(curr).y >= 14) { canEvade = true; return; }
          for (const nk of nextKeys) {
            if (!visited.has(nk)) {
              visited.add(nk);
              dfs(nk);
              if (canEvade) return;
            }
          }
        };
        for (const ck of children) {
          visited.add(ck);
          dfs(ck);
          if (canEvade) break;
        }
        const hasHardSequence = rhythm.hasConsecutive || rhythm.hasUnbuffered;
        tags.push(canEvade ? '可分叉避战' : (hasHardSequence ? '⚠️单行道强制连打' : '后续精英无分叉'));
      }
    }
  }

  return tags;
}

/** 按起点与跨线总消耗分组取样；动态计数后按分位展开，避免DFS预算只覆盖较晚跨线。 */
export interface Sts2RouteShopEstimate {
  step: number;
  row?: number;
  fightsBefore: number;
  estGold: number;
  isPoor: boolean;
}

/**
 * 粗估一条候选路线在每家商店的到店金币（按普通战/精英/宝箱的保守期望增金，恐惧模式约 -25%）。
 * 到店预估 >= 130 金时保守假定消费后仅余 <= 30 金供下一家店继续累计；< 130 金标记为穷店且不扣款。
 */
export function estimateSts2RouteShopGold(
  nodes: ReadonlyArray<{ type?: string; symbol?: string; y?: number }>,
  currentGold: number,
  opts?: { dread?: boolean },
): Sts2RouteShopEstimate[] {
  const dread = Boolean(opts?.dread);
  const monsterGold = dread ? 12 : 15;
  const eliteGold = dread ? 22 : 28;
  const treasureGold = dread ? 19 : 25;
  let estGold = Math.max(0, currentGold);
  let fightsBefore = 0;
  const result: Sts2RouteShopEstimate[] = [];

  for (let idx = 0; idx < nodes.length; idx += 1) {
    const node = nodes[idx]!;
    const t = normalizeRouteNodeType(node as Sts2MapNode);
    if (t === 'Monster') {
      estGold += monsterGold;
      fightsBefore += 1;
    } else if (t === 'Elite') {
      estGold += eliteGold;
      fightsBefore += 1;
    } else if (t === 'Treasure') {
      estGold += treasureGold;
    } else if (t === 'Shop') {
      const rounded = Math.round(estGold);
      const isPoor = rounded < 130;
      result.push({
        step: idx + 1,
        ...(typeof node.y === 'number' ? { row: node.y } : {}),
        fightsBefore,
        estGold: rounded,
        isPoor,
      });
      // 单家商店常态消费上限约 450 金（1 遗物 + 1~2 牌/删牌/药水）；持币超额时余额结转给次店，不强行归 30。
      if (!isPoor) estGold = Math.max(estGold - 450, Math.min(estGold, 30));
      fightsBefore = 0;
    }
  }
  return result;
}

/** 按起点与跨线总消耗分组取样；动态计数后按分位展开，避免DFS预算只覆盖较晚跨线。 */
export function buildSts2TopologyRoutes(
  map: Sts2MapState,
  opts?: { act?: number; gold?: number; dread?: boolean },
): Sts2TopologyRoute[] {
  const preferLowElite = (opts?.act ?? 0) >= 3;
  const routeShopPreference = (path: ReadonlyArray<{ type?: string; symbol?: string; y?: number }>): { fundedScore: number; poorShops: number } => {
    if (typeof opts?.gold === 'number') {
      const estimates = estimateSts2RouteShopGold(path, opts.gold, { dread: opts.dread });
      let fundedScore = 0;
      let poorShops = 0;
      for (const item of estimates) {
        if (item.estGold >= 180) fundedScore += 2;
        else if (item.estGold >= 130) fundedScore += 1;
        else poorShops += 1;
      }
      return { fundedScore, poorShops };
    }
    return { fundedScore: Math.min(path.filter(n => normalizeRouteNodeType(n as Sts2MapNode) === 'Shop').length, 1), poorShops: 0 };
  };
  const nodes = mapNodes(map), byKey = new Map(nodes.map(node => [mapPositionKey(mapPosition(node)), node]));
  const available = map.next_options?.length ? map.next_options : nodes.filter(node => node.is_available);
  const starts = available.map(node => byKey.get(mapPositionKey(mapPosition(node))) || node);
  const remaining = freeTravelBudget(map), origin = currentMapPosition(map);
  const budget = remaining ?? 1; // 未知次数仅允许当前UI已声明的跨线，不能连续预支。
  const edges = new Map<string, Array<{ key: string; cost: number }>>();
  for (const node of nodes) {
    const from = mapPosition(node), key = mapPositionKey(from);
    const targets = new Map(ordinaryMapChildren(node).map(to => [mapPositionKey(to), 0]));
    if (remaining !== null && remaining > 0) for (const edge of map.traversal?.extra_edges ?? []) {
      if (edge.from[0] === from.x && edge.from[1] === from.y && !targets.has(`${edge.to[0]},${edge.to[1]}`))
        targets.set(`${edge.to[0]},${edge.to[1]}`, 1);
    }
    edges.set(key, [...targets].filter(([target]) => byKey.has(target) && mapPosition(byKey.get(target)!).y > from.y)
      .map(([key, cost]) => ({ key, cost })).sort((a, b) => a.key.localeCompare(b.key)));
  }
  const memo = new Map<string, number>();
  const count = (key: string, uses: number): number => {
    if (uses < 0) return 0;
    const cacheKey = `${key}:${uses}`;
    if (memo.has(cacheKey)) return memo.get(cacheKey)!;
    const next = edges.get(key) ?? [];
    const result = next.length ? Math.min(Number.MAX_SAFE_INTEGER, next.reduce((sum, edge) => sum + count(edge.key, uses - edge.cost), 0))
      : uses === 0 ? 1 : 0;
    memo.set(cacheKey, result);
    return result;
  };
  const groups: Array<{ key: string; initialCost: number; uses: number; count: number; paths: Sts2RoutePlanStep[][] }> = [];
  for (const start of starts) {
    const position = mapPosition(start), key = mapPositionKey(position);
    const initialCost = map.traversal && origin && byKey.has(mapPositionKey(origin)) ? mapTransitionCost(map, origin, position) : 0;
    if (initialCost === null || initialCost > budget) continue;
    for (let uses = initialCost; uses <= Math.min(budget, nodes.length); uses++) {
      const paths = count(key, uses - initialCost);
      if (paths) groups.push({ key, initialCost, uses, count: paths, paths: [] });
    }
  }
  // 最多展开4096条路径；每个分组都获得份额，不先按房间收益筛选。
  const perGroup = Math.max(1, Math.floor(4096 / Math.max(1, groups.length)));
  for (const group of groups) {
    const quota = Math.min(perGroup, group.count);
    for (let i = 0; i < quota; i++) {
      let key = group.key, uses = group.uses - group.initialCost, rank = Math.floor(i * group.count / quota), cost = group.initialCost;
      const path: Sts2RoutePlanStep[] = [];
      while (true) {
        const node = byKey.get(key) || starts.find(start => mapPositionKey(mapPosition(start)) === key)!;
        path.push({ ...mapPosition(node), type: node.type || node.symbol || 'Unknown', ...(cost ? { free_travel_cost: cost } : {}) });
        const next = edges.get(key) ?? [];
        if (!next.length) break;
        const selected = next.find(edge => {
          const paths = count(edge.key, uses - edge.cost);
          if (rank < paths) return true;
          rank -= paths;
          return false;
        });
        if (!selected) break;
        key = selected.key; uses -= selected.cost; cost = selected.cost;
      }
      group.paths.push(path);
    }
    group.paths = [...new Map(group.paths.map(path => [JSON.stringify(path.map(node => [node.type, node.free_travel_cost ?? 0])), path])).values()];
  }
  // 按(营地, 精英, 商店档)分桶：商店档只区分 0店 / 1店 / 2+店，对齐双商店可分摊采购的取舍。
  const countRoom = (path: Sts2RoutePlanStep[], type: string) =>
    path.filter(node => node.type === type).length;
  const eventCount = (path: Sts2RoutePlanStep[]) => path.filter(isEventNode).length;
  const shopBucketOf = (path: Sts2RoutePlanStep[]) => Math.min(countRoom(path, 'Shop'), 2);
  const pathSignature = (path: Sts2RoutePlanStep[]) => JSON.stringify(path.map(node => node.type));
  const bucketKeyOf = (path: Sts2RoutePlanStep[]) =>
    `${countRoom(path, 'RestSite')},${countRoom(path, 'Elite')},${shopBucketOf(path)}`;
  // 功能节点指纹：同走廊的两条路线功能节点完全重合，只差普通战斗与 ? 未知房的分配。
  const keyNodeSignature = (path: Sts2RoutePlanStep[]) => path
    .filter(node => node.type === 'Elite' || node.type === 'RestSite' || node.type === 'Shop'
      || node.type === 'Treasure' || node.type === 'Boss')
    .map(node => `${node.x},${node.y},${node.type}`).join('|');

  interface Sts2RouteBucket {
    key: string;
    rest: number;
    elite: number;
    shop: number;
    paths: Sts2RoutePlanStep[][];
    tier: 0 | 1 | 2;
    reps: Sts2RoutePlanStep[][];
  }

  /**
   * 桶内代表：先取该桶存在的最安全节奏档位，再在其中有「战斗/未知房跨度」的走廊里挑一对。
   *
   * 配对的前提是走廊自身有跨度：同走廊两条路线功能节点完全重合，只差普通战斗与 ? 未知房的分配。
   * 单路线走廊没有对手，锁死在它上面只会退化成一条代表，而它往往只是恰好赢得「战斗最多」平局的
   * 另一条起点路线——真正的成对变体反而被挤掉。
   * 因此先按走廊分组，取跨度最大的走廊（其次未知房上限、战斗上限），再在该走廊内取两极；
   * 桶内没有任何走廊自带跨度时，退回整桶最安全档位池跨走廊取两极。
   */
  const pickBucketReps = (paths: Sts2RoutePlanStep[][]): Sts2RoutePlanStep[][] => {
    const tiers = paths.map(path => getSts2RouteRiskTier(path));
    const safest = tiers.reduce((min, tier) => (tier < min ? tier : min), 2 as 0 | 1 | 2);
    const pool = paths.filter((_, index) => tiers[index] === safest);
    const monsterRichOf = (candidates: Sts2RoutePlanStep[][]) => [...candidates].sort((a, b) =>
      (countRoom(b, 'Monster') - countRoom(a, 'Monster')) || (eventCount(a) - eventCount(b)))[0]!;
    const eventRichOf = (candidates: Sts2RoutePlanStep[][]) => [...candidates].sort((a, b) =>
      (eventCount(b) - eventCount(a)) || (countRoom(a, 'Monster') - countRoom(b, 'Monster')))[0]!;

    const corridors = new Map<string, Sts2RoutePlanStep[][]>();
    for (const path of pool) {
      const key = keyNodeSignature(path);
      corridors.set(key, [...(corridors.get(key) ?? []), path]);
    }
    const spanning = [...corridors].map(([key, group]) => {
      const events = group.map(eventCount), monsters = group.map(path => countRoom(path, 'Monster'));
      const maxEvent = Math.max(...events), maxMonster = Math.max(...monsters);
      return { key, group, maxEvent, maxMonster,
        span: Math.max(maxEvent - Math.min(...events), maxMonster - Math.min(...monsters)) };
    }).filter(candidate => candidate.span > 0)
      .sort((a, b) => b.span - a.span || b.maxEvent - a.maxEvent
        || b.maxMonster - a.maxMonster || a.key.localeCompare(b.key))[0];

    const pairPool = spanning ? spanning.group : pool;
    const monsterRich = monsterRichOf(pairPool);
    const eventRich = eventRichOf(pairPool);
    return pathSignature(monsterRich) === pathSignature(eventRich) ? [eventRich] : [eventRich, monsterRich];
  };

  /**
   * 分桶 + 非劣过滤 + 成对代表挑选。
   * 精英数是风险档位而非支配维度：只在同一精英档、同一商店档内比较营地数，
   * 避免「高精英零商店」路线把「低精英带商店」的稳健档位整桶淘汰。
   */
  const frontierBuckets = (paths: Sts2RoutePlanStep[][]): Sts2RouteBucket[] => {
    const grouped = new Map<string, Sts2RoutePlanStep[][]>();
    for (const path of paths) {
      const key = bucketKeyOf(path);
      const list = grouped.get(key) ?? [];
      list.push(path);
      grouped.set(key, list);
    }
    const buckets: Sts2RouteBucket[] = [...grouped].map(([key, list]): Sts2RouteBucket => {
      const [rest, elite, shop] = key.split(',').map(Number);
      const reps = pickBucketReps(list);
      const tier = getSts2RouteRiskTier(reps[0]!);
      return { key, rest, elite, shop, paths: list, tier, reps };
    });
    // 只有风险档位不高于对方时，才能用更多火堆整桶支配淘汰；避免高危连战路把低火堆安全路整桶剪掉。
    const kept = buckets.filter(bucket => !buckets.some(other =>
      other.key !== bucket.key && other.elite === bucket.elite && other.shop === bucket.shop
      && other.rest > bucket.rest && other.tier <= bucket.tier));
    // 第 3 幕优先保状态：安全等级 → 火堆数 → 资金充足商店分 → 穷店更少 → 精英更少。
    // 第 1–2 幕：安全等级 → 火堆数 → 总发育量 → 资金充足商店分 → 穷店更少，末位用桶键保证确定性。
    return kept.sort((a, b) => {
      const sa = routeShopPreference(a.reps[0]!);
      const sb = routeShopPreference(b.reps[0]!);
      return a.tier - b.tier || b.rest - a.rest
        || (preferLowElite
          ? (sb.fundedScore - sa.fundedScore || sa.poorShops - sb.poorShops || a.elite - b.elite)
          : ((b.rest + b.elite) - (a.rest + a.elite) || sb.fundedScore - sa.fundedScore || sa.poorShops - sb.poorShops))
        || a.key.localeCompare(b.key);
    });
  };

  const frontier = (paths: Sts2RoutePlanStep[][]) => frontierBuckets(paths).flatMap(bucket => bucket.reps);
  const frontierMemo = new Map<string, Sts2RoutePlanStep[][]>();
  const exactFrontier = (key: string, uses: number): Sts2RoutePlanStep[][] => {
    if (!count(key, uses)) return [];
    const memoKey = `${key}:${uses}`;
    if (frontierMemo.has(memoKey)) return frontierMemo.get(memoKey)!;
    const node = byKey.get(key) || starts.find(start => mapPositionKey(mapPosition(start)) === key)!;
    const step = { ...mapPosition(node), type: node.type || node.symbol || 'Unknown' };
    const next = edges.get(key) ?? [];
    const paths = next.length ? frontier(next.flatMap(edge => exactFrontier(edge.key, uses - edge.cost)
      .map(path => [step, ...path.map((node, index) => index === 0 && edge.cost ? { ...node, free_travel_cost: edge.cost } : node)]))) : [[step]];
    frontierMemo.set(memoKey, paths);
    return paths;
  };
  const groupFrontiers = groups.map(group => exactFrontier(group.key, group.uses - group.initialCost)
    .map(path => path.map((node, index) => index === 0 && group.initialCost ? { ...node, free_travel_cost: group.initialCost } : node)));
  const rankPath = (path: Sts2RoutePlanStep[]): number[] => {
    const sp = routeShopPreference(path);
    return [
      getSts2RouteRiskTier(path),
      -countRoom(path, 'RestSite'),
      ...(preferLowElite
        ? [-sp.fundedScore, sp.poorShops, countRoom(path, 'Elite')]
        : [-(countRoom(path, 'RestSite') + countRoom(path, 'Elite')), -sp.fundedScore, sp.poorShops]),
      countRoom(path, 'Monster'),
    ];
  };
  const comparePath = (a: Sts2RoutePlanStep[], b: Sts2RoutePlanStep[]): number => {
    const left = rankPath(a), right = rankPath(b);
    for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) return left[i] - right[i];
    return pathSignature(a).localeCompare(pathSignature(b));
  };

  const selected: Sts2RoutePlanStep[][] = [];
  const selectedKeys = new Set<string>();
  const pathKeyOf = (path: Sts2RoutePlanStep[]) => JSON.stringify(path);
  /**
   * 收录一条候选。给了 anchor 就插到它后面而不是追加到末尾，
   * 让同一桶的「战斗侧 / 未知房侧」成对代表在列表里始终相邻。
   */
  const add = (path: Sts2RoutePlanStep[], anchor?: Sts2RoutePlanStep[]): boolean => {
    const key = pathKeyOf(path);
    if (selectedKeys.has(key) || selected.length >= 40) return false;
    const anchorIndex = anchor ? selected.findIndex(candidate => pathKeyOf(candidate) === pathKeyOf(anchor)) : -1;
    if (anchorIndex >= 0) selected.splice(anchorIndex + 1, 0, path);
    else selected.push(path);
    selectedKeys.add(key);
    return true;
  };
  /** 桶代表：先落未知房侧，再把同走廊的战斗侧紧挨着插在它后面。 */
  const addBucketReps = (bucket: Sts2RouteBucket) => {
    if (bucket.reps.length < 2) { bucket.reps.forEach(path => add(path)); return; }
    const [eventRich, monsterRich] = bucket.reps;
    add(eventRich);
    add(monsterRich, eventRich);
  };

  // ① 每个起点分组先保底纳入其最优代表，并按全局 rank 排序插入，避免坐标靠前的低质量路线霸占 #0。
  groups
    .map((group, index) => {
      const pool = groupFrontiers[index]?.length ? groupFrontiers[index] : group.paths;
      return [...pool].sort(comparePath)[0];
    })
    .filter((best): best is Sts2RoutePlanStep[] => Boolean(best))
    .sort(comparePath)
    .forEach(best => add(best));

  // ② 合并递归中间池与采样池后重算分桶：捞回只有在跨拼接边界才显现的连续精英，以及成对的安全路线。
  const merged: Sts2RoutePlanStep[][] = [];
  const mergedKeys = new Set<string>();
  for (const path of [...groupFrontiers.flat(), ...groups.flatMap(group => group.paths)]) {
    const key = JSON.stringify(path);
    if (!mergedKeys.has(key)) { mergedKeys.add(key); merged.push(path); }
  }
  const fightsBeforeFirstRest = (path: Sts2RoutePlanStep[]): number => {
    let fights = 0;
    for (const node of path) {
      if (node.type === 'RestSite') break;
      if (node.type === 'Monster' || node.type === 'Elite') fights += 1;
    }
    return fights;
  };
  // 为大图（>40路）显式保底纳入「至首火堆战斗最少」与「全路线普通战斗最少」的低战损避强怪代表。
  if (merged.length > 0) {
    const earliestRestSafe = [...merged].sort((a, b) =>
      (fightsBeforeFirstRest(a) - fightsBeforeFirstRest(b))
      || (getSts2RouteRiskTier(a) - getSts2RouteRiskTier(b))
      || (countRoom(a, 'Monster') - countRoom(b, 'Monster'))
      || (countRoom(b, 'RestSite') - countRoom(a, 'RestSite'))
      || (eventCount(b) - eventCount(a))
      || pathSignature(a).localeCompare(pathSignature(b)))[0];
    if (earliestRestSafe) add(earliestRestSafe);

    const fewestMonstersSafe = [...merged].sort((a, b) =>
      (countRoom(a, 'Monster') - countRoom(b, 'Monster'))
      || (getSts2RouteRiskTier(a) - getSts2RouteRiskTier(b))
      || (countRoom(b, 'RestSite') - countRoom(a, 'RestSite'))
      || (eventCount(b) - eventCount(a))
      || pathSignature(a).localeCompare(pathSignature(b)))[0];
    if (fewestMonstersSafe) add(fewestMonstersSafe);
  }
  const finalBuckets = frontierBuckets(merged);

  // ③ 先按(精英档, 商店档)各给一组代表，再按安全等级→火堆→总发育量补齐；同桶两极变体成对纳入。
  const coveredProfiles = new Set<string>();
  for (const bucket of finalBuckets) {
    const profile = `${bucket.elite},${bucket.shop}`;
    if (coveredProfiles.has(profile)) continue;
    coveredProfiles.add(profile);
    addBucketReps(bucket);
  }
  for (const bucket of finalBuckets) addBucketReps(bucket);

  // ④ 名额未满时沿用原分组轮转配额与全量兜底。
  const quotas = groups.map(() => 0);
  let allocated = 0;
  for (let i = 0; allocated < 40 && groups.some((group, g) => quotas[g] < group.paths.length); i++) {
    const g = i % groups.length, group = groups[g];
    if (quotas[g] < group.paths.length) { quotas[g]++; allocated++; }
  }
  groups.forEach((group, g) => {
    for (let i = 0; i < quotas[g]; i++) add(group.paths[Math.floor(i * group.paths.length / quotas[g])]);
  });
  groups.forEach(group => group.paths.forEach(path => add(path)));
  return selected.map((path, index) => {
    const counts = new Map<string, number>();
    path.forEach(node => counts.set(node.type, (counts.get(node.type) || 0) + 1));
    const rooms = [...counts].map(([type, count]) => `${count}处${roomLabels[type] || '未知房间'}`).join('、');
    const uses = path.reduce((sum, node) => sum + (node.free_travel_cost ?? 0), 0);
    const riskTags = calculateSts2RouteRiskTags(path, map);
    const riskSuffix = riskTags.length ? ` [${riskTags.join(' | ')}]` : '';
    const overview = `${rooms}${map.traversal ? `；跨线${uses}次，剩余${remaining === null ? '未知' : remaining - uses}次` : ''}`;
    return { index, nodes: path, score: 0, summary: `合法路线：${overview}（仅列地图房间，收益和战损未知）${riskSuffix}`,
      overview: `${overview}${riskSuffix}`, shopCount: path.filter(node => node.type === 'Shop').length };
  });
}

export type Sts2RouteChangeKind = 'identical' | 'equivalent_key_nodes' | 'substantive_change';

const KEY_ROUTE_NODE_TYPES = new Set(['Elite', 'RestSite', 'Shop', 'Treasure', 'Boss']);

/** 判断重规划候选路线相对当前剩余计划是完全一致、关键节点等价微调，还是实质变道。 */
export function classifySts2RouteChange(
  previousRemaining: ReadonlyArray<{ x: number; y: number; type: string }> | undefined,
  candidateNodes: ReadonlyArray<{ x: number; y: number; type: string }>,
): Sts2RouteChangeKind {
  if (!previousRemaining?.length) return 'substantive_change';
  const exactSame = previousRemaining.length === candidateNodes.length
    && previousRemaining.every((n, i) => {
      const c = candidateNodes[i];
      return c && n.x === c.x && n.y === c.y && n.type === c.type;
    });
  if (exactSame) return 'identical';

  // 若下一步分岔节点已改变，或总步数发生变化，属于实质路线切换
  const firstPrev = previousRemaining[0];
  const firstCand = candidateNodes[0];
  if (!firstCand || firstPrev.x !== firstCand.x || firstPrev.y !== firstCand.y
    || previousRemaining.length !== candidateNodes.length) {
    return 'substantive_change';
  }

  // 下一步与总步数相同，仅比较所有关键功能节点（精英、营地、商店、宝箱、首领）是否完全重合
  const keySig = (nodes: ReadonlyArray<{ x: number; y: number; type: string }>) =>
    nodes
      .filter(n => KEY_ROUTE_NODE_TYPES.has(n.type))
      .map(n => `${n.x},${n.y},${n.type}`)
      .join('|');
  return keySig(previousRemaining) === keySig(candidateNodes)
    ? 'equivalent_key_nodes'
    : 'substantive_change';
}

/**
 * 单步汇合岔口：计划这一步是普通战斗，而当前出口里有未知房能在**下一步立刻**汇回原计划。
 * 只有「换掉一场战斗、其后整幕规划一字不动」这种窄口径才值得再问一次模型；
 * 第 1 幕前三场简单小怪仍是最划算的选牌窗口，不在这里换手。
 */
export function findSts2ConvergentForkSwap(input: {
  plan: ReadonlyArray<Sts2RoutePlanStep>;
  stepIndex: number;
  options: ReadonlyArray<Sts2MapNode>;
  map: Sts2MapState;
  act: number;
  /** 复用提示词口径：第 1 幕 actNormalDone < 3 时为 weak_pool。 */
  normalPool?: string;
}): Sts2RoutePlanStep | null {
  const step = input.plan[input.stepIndex];
  const following = input.plan[input.stepIndex + 1];
  if (!step || !following) return null;
  if (normalizeRouteNodeType(step as Sts2MapNode) !== 'Monster') return null;
  if (input.normalPool === 'weak_pool') return null;
  if (!(input.act > 1 || input.normalPool === 'hard_pool')) return null;
  const byKey = new Map(mapNodes(input.map).map(node => [mapPositionKey(mapPosition(node)), node]));
  for (const option of input.options) {
    if (!isEventNode(option)) continue;
    const full = byKey.get(mapPositionKey(mapPosition(option))) ?? option;
    if (!ordinaryMapChildren(full).some(child => child.x === following.x && child.y === following.y)) continue;
    return { ...mapPosition(option), type: option.type || option.symbol || 'Unknown' };
  }
  return null;
}

/** 原地替换计划中的一步，保留其后所有节点，避免一次窄口径换手触发整幕重规划。 */
export function replaceSts2RoutePlanStep(
  nodes: ReadonlyArray<Sts2RoutePlanStep>,
  stepIndex: number,
  step: Sts2RoutePlanStep,
): Sts2RoutePlanStep[] {
  if (stepIndex < 0 || stepIndex >= nodes.length) return [...nodes];
  const next = nodes.slice();
  next[stepIndex] = step;
  return next;
}

/**
 * 命中单步汇合岔口时，只给那个 `?` 候选补一句纯事实标注（走完直接汇回原计划下一步），
 * 不写任何倾向性措辞；其余候选与常规 map_route 保持原样。
 */
/** 计算单条候选路线自身的前段节奏与强怪数量，避免只看入口聚合 route_dp 产生乐观误判。 */
export function formatSts2RoutePace(
  nodes: ReadonlyArray<{ type?: string; symbol?: string; y?: number }>,
  weakPoolLeft: number,
  opts?: { currentGold?: number; dread?: boolean },
): string {
  const steps = nodes.map(n => normalizeRouteNodeType(n as Sts2MapNode));
  const totalMonsters = steps.filter(t => t === 'Monster').length;
  const totalHardMonsters = Math.max(0, totalMonsters - Math.max(0, weakPoolLeft));
  const parts: string[] = [];

  const firstRestIdx = steps.indexOf('RestSite');
  if (firstRestIdx >= 0) {
    let fightsToRest = 0;
    let elitesToRest = 0;
    for (let i = 0; i < firstRestIdx; i++) {
      if (steps[i] === 'Monster') fightsToRest += 1;
      else if (steps[i] === 'Elite') elitesToRest += 1;
    }
    const hardToRest = Math.max(0, fightsToRest - Math.max(0, weakPoolLeft));
    parts.push('首营前' + fightsToRest + '战' + elitesToRest + '精(' + hardToRest + '强怪)');
  }

  const firstEliteIdx = steps.indexOf('Elite');
  if (firstEliteIdx >= 0) {
    let monstersBeforeElite = 0;
    let hasRestBeforeElite = false;
    for (let i = 0; i < firstEliteIdx; i++) {
      if (steps[i] === 'RestSite') hasRestBeforeElite = true;
      else if (steps[i] === 'Monster') monstersBeforeElite += 1;
    }
    const hardBeforeElite = Math.max(0, monstersBeforeElite - Math.max(0, weakPoolLeft));
    parts.push('首精前' + monstersBeforeElite + '战(' + hardBeforeElite + '强怪,' + (hasRestBeforeElite ? '有营' : '无营') + ')');
  }

  parts.push('全程' + totalMonsters + '战(' + totalHardMonsters + '强怪)');
  if (typeof opts?.currentGold === 'number') {
    const shops = estimateSts2RouteShopGold(nodes, opts.currentGold, { dread: opts.dread });
    if (shops.length > 0) {
      const shopDesc = shops.map(s => '第' + s.step + '步(约' + s.estGold + '金)').join('/');
      parts.push('商店@' + shopDesc);
    }
  }
  return parts.join('｜');
}

export function labelSts2ConvergentForkCandidates<
  T extends { label: string; route_start?: { x: number; y: number } },
>(candidates: ReadonlyArray<T>, swap: Sts2RoutePlanStep | null,
  following: Sts2RoutePlanStep | undefined): T[] {
  if (!swap || !following) return [...candidates];
  const marker = ` [单步汇合：走完直接汇回原计划下一步 (${following.x}, ${following.y})，不改变后续路线]`;
  return candidates.map(candidate => candidate.route_start
    && candidate.route_start.x === swap.x && candidate.route_start.y === swap.y
    ? { ...candidate, label: `${candidate.label}${marker}` }
    : candidate);
}
