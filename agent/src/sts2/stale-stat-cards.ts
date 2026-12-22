/**
 * 社区卡牌统计屏蔽名单：命中名单的卡不注入社区统计，只留一句中性占位。
 *
 * 名单外置在部署知识目录的 `sts2_stale_stat_cards.json`，按 `size:mtime` 热加载：
 * 改文件后下一次决策即生效，不需要重启进程。总控台「社区数据」页直接编辑这个文件。
 *
 * 三种状态必须分清，不能合并：
 * - 文件缺失或 JSON 不可解析 → 回退内置兜底表（`V0_115_STALE_STAT_CARDS`），
 *   保证部署里没有这个文件时行为与旧版完全一致；
 * - 文件合法但 `cards: []` → **0 张卡被屏蔽**，绝不回退内置表。这是清空名单的唯一正确写法；
 * - 文件合法且有条目 → 只用名单内的卡，内置表完全不参与。
 *
 * 初始名单是 v0.115.0 改动的 30 张牌（死灵缚者 5 + 愚者 25）：本地 Untapped 快照仍是 v0.114 口径，
 * 这些牌的选取率、敲率与胜率差测的都是旧牌面，注入后会把模型锚在已经失效的强度上
 * （例如「恐惧」已从攻击牌改成 1 费虚无技能，旧快照仍按高伤攻击牌统计）。
 *
 * 后续补齐为覆盖 v0.114.0–v0.115.0 的跨版本重做牌，共 47 张（死灵缚者 5 + 愚者 42）：
 * - v0.115.0 原名单 30 张（死灵缚者 5 + 愚者 25）；
 * - v0.114.0 机制/升级重做 10 张（箭袋、召回、怒放、神话形态、哇 叽、喜悦之拳、哇 交响乐、
 *   寂灭、我的小钱钱、旋律射击）；
 * - v0.115.0 漏收的旋律/机制改动 7 张（啾 四肢、叽 休止符、哇 爆破、节奏打击、散雨射击、
 *   曲中意、歌之道）。
 * 仅数值或稀有度微调的牌（如磨砺、哇 战锤、重复射击）不在此列。
 *
 * 快照是近 90 天的跨补丁聚合（不按补丁拆分），v0.114.0 与 v0.115.0 都是 beta 分支补丁，
 * 窗口内大部分样本仍来自更早版本，因此这里按整卡屏蔽，不做分切片。
 */
import { existsSync, statSync } from 'node:fs';
import { readTextFile } from '../compat/util.ts';
import { normalizeSts2EntityKey } from './state-utils.ts';

/** 名单文件名，落在部署知识目录（`<deployment>/data/knowledge/sts2/`）。 */
export const STALE_STAT_CARDS_FILE = 'sts2_stale_stat_cards.json';
export const STALE_STAT_CARDS_SCHEMA_VERSION = 1;

export interface Sts2StaleStatCardEntry {
  /** 内部 ID，带不带 `CARD.` 前缀都行；归一后与快照键同口径。 */
  id?: string;
  /** 中文名兜底：候选只给牌名时按名精确命中，不做子串匹配以免「呀」误伤。 */
  name?: string;
  /** 为什么屏蔽，只给人工看，不进提示词。 */
  reason?: string;
}

export interface Sts2StaleStatCardsPack {
  schema_version: number;
  /** 命中时给候选的占位说明；缺省用 `V0_115_STALE_STAT_NOTE`。 */
  note?: string;
  /** 名单登记时对应的游戏版本；总控台据此提示「名单已过时」。 */
  game_version?: string;
  cards: Sts2StaleStatCardEntry[];
}

/** 内置兜底表：内部 ID 归一后（`CARD.DEATH_MARCH` → `deathmarch`）与快照键同口径。共 47 张。 */
export const V0_115_STALE_STAT_CARDS: ReadonlySet<string> = new Set([
  // 死灵缚者（5，v0.115.0）
  'fear',
  'deathmarch',
  'sculptingstrike',
  'blightstrike',
  'sow',
  // 愚者（25，v0.115.0）
  'showoff',
  'lockedin',
  'steadycadence',
  'harmonicshield',
  'tune',
  'violentchord',
  'chochorus',
  'yah',
  'optimism',
  'dislikeyou',
  'kiverse',
  'compost',
  'simpleton',
  'anguish',
  'growth',
  'lullaby',
  'arrowstab',
  'epicretrieval',
  'timber',
  'coda',
  'twinshot',
  'blossomshot',
  'trickshot',
  'nail',
  'hobblingshot',
  // 愚者（10，v0.114.0 机制/升级重做）
  'quiver',
  'recall',
  'florescence',
  'mythicform',
  'wahki',
  'punchofjoy',
  'wahsymphony',
  'quietus',
  'myshinies',
  'melodicshot',
  // 愚者（7，v0.115.0 漏收的旋律/机制改动）
  'cholimbs',
  'kirest',
  'wahblast',
  'rhythmstrike',
  'rainshot',
  'motif',
  'songpath',
]);

/** 内置兜底表的中文名（归一化后形态：去空白、去标点、去 `+` 后缀）。共 47 张。 */
export const V0_115_STALE_STAT_CARD_NAMES: ReadonlySet<string> = new Set([
  '恐惧', '死亡行军', '雕琢打击', '荒疫打击', '播种',
  '炫技', '凝神', '平稳韵律', '和声之盾', '调音', '暴力和弦', '啾副歌',
  '呀', '乐观', '不喜欢你', '叽诗句', '堆肥', '傻瓜', '苦闷', '生长',
  '摇篮曲', '箭矢戳击', '取箭神技', '大树将倾', '终曲', '双重射击',
  '绽放射击', '花样射击', '钉住', '蹒跚射击',
  // v0.114.0 机制/升级重做（10）
  '箭袋', '召回', '怒放', '神话形态', '哇叽', '喜悦之拳', '哇交响乐',
  '寂灭', '我的小钱钱', '旋律射击',
  // v0.115.0 漏收的旋律/机制改动（7）
  '啾四肢', '叽休止符', '哇爆破', '节奏打击', '散雨射击', '曲中意', '歌之道',
]);

/** 牌名归一：全半角、空白、标点与升级后缀都不该决定命中。 */
function normalizeCardName(value: string): string {
  return value
    .normalize('NFKC')
    .replace(/\++$/u, '')
    .replace(/[\s!！·・、,，.。:：;；'"“”‘’]/gu, '')
    .toLowerCase();
}

/**
 * 命中屏蔽名单时给候选的纯中性占位说明。
 *
 * 直接省略 `community` 会让模型把「没有数据」读成「冷门没人抓」，所以留一句话占位：
 * 只陈述「刚调整、暂无统计」这个事实，不写加强/削弱/重做等任何倾向性措辞。
 */
export const V0_115_STALE_STAT_NOTE = '本版本刚调整，暂无社区统计';

/**
 * 内置兜底表命中判断。
 *
 * 只在名单文件缺失或不可解析时作为兜底；正常运行时应通过 `Sts2StaleStatCardsStore.isStale()`
 * 读取部署里的名单。保留导出是为了让兜底路径可单独测试。
 */
export function isV0115StaleStatCard(cardId?: string, cardName?: string): boolean {
  if (cardId) {
    const key = normalizeSts2EntityKey(cardId);
    if (key && V0_115_STALE_STAT_CARDS.has(key)) return true;
  }
  if (cardName) {
    const name = normalizeCardName(cardName);
    if (name && V0_115_STALE_STAT_CARD_NAMES.has(name)) return true;
  }
  return false;
}

function stringField(raw: unknown): string | undefined {
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

/**
 * 解析名单文件。
 *
 * 返回 `undefined` 表示「不可用」（JSON 坏、不是对象、`cards` 不是数组），调用方据此回退内置表；
 * 返回 `{ cards: [] }` 表示「显式清空」。两者语义相反，任何合并都会让「清空名单」变成
 * 「恢复成 30 张」，所以这里刻意用 `undefined` 而不是空数组表达失败。
 */
export function parseSts2StaleStatCards(raw: string): Sts2StaleStatCardsPack | undefined {
  let pack: unknown;
  try {
    pack = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!pack || typeof pack !== 'object' || Array.isArray(pack)) return undefined;
  const body = pack as Record<string, unknown>;
  if (!Array.isArray(body.cards)) return undefined;

  const cards: Sts2StaleStatCardEntry[] = [];
  for (const item of body.cards) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const row = item as Record<string, unknown>;
    const id = stringField(row.id);
    const name = stringField(row.name);
    // 既没 id 也没 name 的条目匹配不到任何卡，直接丢弃。
    if (!id && !name) continue;
    const entry: Sts2StaleStatCardEntry = {};
    if (id) entry.id = id;
    if (name) entry.name = name;
    const reason = stringField(row.reason);
    if (reason) entry.reason = reason;
    cards.push(entry);
  }

  const note = stringField(body.note);
  const gameVersion = stringField(body.game_version);
  return {
    schema_version: typeof body.schema_version === 'number'
      ? body.schema_version
      : STALE_STAT_CARDS_SCHEMA_VERSION,
    ...(note ? { note } : {}),
    ...(gameVersion ? { game_version: gameVersion } : {}),
    cards,
  };
}

/**
 * 调用方可能只实现了部分知识库方法（测试替身、只做只读查询的调用方），所以屏蔽判断走这层结构化入口：
 * 有真实名单时用它，没有时退回内置兜底表，绝不让缺失的方法把决策链路打断。
 */
export interface StaleStatCardsProbe {
  isStaleStatCard?: (cardId?: string, cardName?: string) => boolean;
  getStaleStatCardNote?: () => string;
}

/** 屏蔽判断；探测不到名单能力时退回内置兜底表。 */
export function isStaleStatCardFor(
  probe: StaleStatCardsProbe | undefined,
  cardId?: string,
  cardName?: string,
): boolean {
  return typeof probe?.isStaleStatCard === 'function'
    ? probe.isStaleStatCard(cardId, cardName)
    : isV0115StaleStatCard(cardId, cardName);
}

/** 命中屏蔽时的占位说明；探测不到时用内置中性文案。 */
export function staleStatCardNoteFor(probe: StaleStatCardsProbe | undefined): string {
  return typeof probe?.getStaleStatCardNote === 'function'
    ? probe.getStaleStatCardNote()
    : V0_115_STALE_STAT_NOTE;
}

interface StoreCache {
  stamp: string;
  /** `null` 表示文件存在但不可用，与「文件缺失」一样回退内置表。 */
  pack: Sts2StaleStatCardsPack | null;
  ids: Set<string>;
  names: Set<string>;
}

/**
 * 名单文件的读取与热加载。
 *
 * 每次调用都比对 `size:mtime`，文件被改写后自动重读；解析失败不抛异常，退化为内置表，
 * 避免一个手滑的编辑把决策链路打断。
 */
export class Sts2StaleStatCardsStore {
  private cache: StoreCache | null = null;

  constructor(private readonly filePath: string) {}

  /** 当前生效的名单；`undefined` 表示文件缺失或不可解析，调用方应回退内置表。 */
  pack(): Sts2StaleStatCardsPack | undefined {
    return this.load()?.pack ?? undefined;
  }

  /**
   * 是否屏蔽该卡的社区统计。
   * 名单不可用时回退内置表；名单合法但为空时一律返回 false（清空语义）。
   */
  isStale(cardId?: string, cardName?: string): boolean {
    const cache = this.load();
    if (!cache?.pack) return isV0115StaleStatCard(cardId, cardName);
    if (cardId) {
      const key = normalizeSts2EntityKey(cardId);
      if (key && cache.ids.has(key)) return true;
    }
    if (cardName) {
      const name = normalizeCardName(cardName);
      if (name && cache.names.has(name)) return true;
    }
    return false;
  }

  /** 命中屏蔽时给候选的占位说明。 */
  note(): string {
    return this.load()?.pack?.note ?? V0_115_STALE_STAT_NOTE;
  }

  /** 名单登记的游戏版本；文件缺失时没有版本可言。 */
  gameVersion(): string | undefined {
    return this.load()?.pack?.game_version;
  }

  /** 生效的屏蔽条数：文件缺失时按内置表计。 */
  count(): number {
    const pack = this.load()?.pack;
    return pack ? pack.cards.length : V0_115_STALE_STAT_CARDS.size;
  }

  private load(): StoreCache | null {
    let size: number;
    let mtimeMs: number;
    try {
      if (!existsSync(this.filePath)) {
        this.cache = null;
        return null;
      }
      const stat = statSync(this.filePath);
      size = stat.size;
      mtimeMs = stat.mtimeMs;
    } catch {
      this.cache = null;
      return null;
    }

    const stamp = `${size}:${mtimeMs}`;
    if (this.cache?.stamp === stamp) return this.cache;

    let pack: Sts2StaleStatCardsPack | null = null;
    try {
      pack = parseSts2StaleStatCards(readTextFile(this.filePath)) ?? null;
    } catch {
      pack = null;
    }

    const ids = new Set<string>();
    const names = new Set<string>();
    for (const card of pack?.cards ?? []) {
      const key = card.id ? normalizeSts2EntityKey(card.id) : '';
      if (key) ids.add(key);
      const name = card.name ? normalizeCardName(card.name) : '';
      if (name) names.add(name);
    }

    this.cache = { stamp, pack, ids, names };
    return this.cache;
  }
}
