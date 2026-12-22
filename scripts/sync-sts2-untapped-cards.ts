/**
 * 从 Untapped.gg (`https://sts2.untapped.gg`) 离线同步 STS2 全职业卡牌（含事件专属卡）与遗物统计快照，
 * 生成 `sts2_untapped_cards.json`、`sts2_untapped_relics.json` 及对应 `.manifest.json` 到部署知识目录。
 *
 * 抓取策略（站点改为「渲染后 DOM 树直接流式下发」之后）：
 * - **枚举**：改用站点 sitemap（`/sitemap/cards.xml`、`/sitemap/relics.xml`），不再解析列表页 DOM。
 * - **详情**：统计分区不再是带 props 的组件节点（旧版的 `label:"In Act N"` / `dataState` / `delta` 已消失），
 *   而是 React 流式渲染的两份分区：`aria-busy:true` 的骨架占位分区（含标题里的分区文本与 `+` 标记），
 *   以及解析后的 `aria-busy:$undefined` 分区（含 `P_qaqa_*` 统计 DOM 树）。
 *   解析时按 Flight 的 `$L<hex>` / `$<hex>:path:…` 引用把两份分区拼起来：
 *   标题来自骨架分区（`P_qaqa_highlight` 文本 + `+` span），数值来自解析后的分区
 *   （`P_qaqa_column` → `P_qaqa_heading` / `P_qaqa_offered[LowData]` / `P_qaqa_body` 里的行）。
 *   站点只下发四舍五入后的整数百分比与 offered/seen 次数，`state` 由 `offeredLowData` 类名与
 *   `P_qaqa_insufficient` 占位判断；`insufficient` 分区页面不给数值，按无切片处理。
 * - **护栏**：sitemap 枚举为空、任一卡池为 0 张、遗物总数为 0 时，打印原因并以**非 0 退出码**中止，
 *   且不写入任何快照文件（避免静默产出空快照，让上游闸门才发现问题）。
 *
 * 用法：
 *   node --experimental-transform-types scripts/sync-sts2-untapped-cards.ts [--out-dir <dir>] [--concurrency 8]
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path, { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readTextFile } from '../agent/src/compat/util.ts';

const BASE_URL = 'https://sts2.untapped.gg';
const SITEMAP_CARDS_URL = `${BASE_URL}/sitemap/cards.xml`;
const SITEMAP_RELICS_URL = `${BASE_URL}/sitemap/relics.xml`;

/** 卡牌 sitemap 中需要抓取的池（与历史快照的 `characters` 键保持一致）。 */
const CHARACTERS = ['ironclad', 'silent', 'defect', 'necrobinder', 'regent', 'fool'] as const;
const CARD_POOLS = [...CHARACTERS, 'colorless', 'event'] as const;
type CharacterPool = (typeof CARD_POOLS)[number];

/** 卡片详情页的分区标题文本 → 统计切片键。 */
const CARD_SECTION_KINDS = ['Card Reward', 'Shop', 'Smith'] as const;
type CardSectionKind = (typeof CARD_SECTION_KINDS)[number];

/**
 * 遗物详情页的候选池段顺序。
 * 站点 sitemap 里有少量条目挂在错误的池段下（例如 `shop/brimstone` 是软 404，
 * 真实页面在 `ironclad/brimstone`），所以主池段取不到遗物页时按此顺序重试。
 */
const RELIC_SEG_FALLBACK = [
  'colorless', 'ironclad', 'silent', 'defect', 'necrobinder', 'regent', 'fool', 'shop', 'event', 'ancient',
] as const;

export type UntappedDataState = 'ok' | 'low' | 'insufficient';

export interface UntappedSliceStats {
  rate: number;
  act_wr_delta?: number;
  run_wr_delta?: number;
  samples: number;
  state: UntappedDataState;
}

export interface UntappedActStats {
  pick?: UntappedSliceStats;
  buy?: UntappedSliceStats;
  smith?: UntappedSliceStats;
  pick_plus?: UntappedSliceStats;
  buy_plus?: UntappedSliceStats;
}

export interface UntappedCardEntry {
  slug: string;
  act1?: UntappedActStats;
  act2?: UntappedActStats;
  act3?: UntappedActStats;
}

export interface UntappedCardsPack {
  provider: 'sts2_untapped_cards';
  schema_version: 1;
  source: string;
  game_version: string;
  mode: 'singleplayer';
  reward_ascension: '7+';
  synced_at: string;
  characters: Record<string, Record<string, UntappedCardEntry>>;
}

export interface UntappedRelicEntry {
  slug: string;
  name?: string;
  pool: 'regular' | 'ancient';
  act1?: UntappedSliceStats;
  act2?: UntappedSliceStats;
  act3?: UntappedSliceStats;
}

export interface UntappedRelicsPack {
  provider: 'sts2_untapped_relics';
  schema_version: 1;
  source: string;
  game_version: string;
  mode: 'singleplayer';
  synced_at: string;
  relics: Record<string, UntappedRelicEntry>;
}

/** sitemap 中的一条实体（卡牌或遗物）。 */
export interface SitemapEntry {
  /** URL 里的池段，例如 `ironclad` / `colorless` / `ancient`。 */
  seg: string;
  slug: string;
  /** 由 slug 推导的游戏内 ID，例如 `wah-cho-ki` → `WAH_CHO_KI`。 */
  id: string;
}

/** 卡片详情页里的一个统计分区（由标题文本与升级标记识别）。 */
export interface CardSectionRef {
  kind: CardSectionKind;
  plus: boolean;
  /** 解析后统计分区所在的 Flight 行号（`aria-busy:$undefined` 的 section 行）。 */
  ref: string;
}

/** 单个幕列解析结果；`slice` 缺失表示该幕数据不足（页面只显示 Insufficient Data）。 */
export interface ParsedActColumn {
  act: 'act1' | 'act2' | 'act3';
  slice?: UntappedSliceStats;
}

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/** 护栏触发时抛出的错误；顶层据此以非 0 退出码收尾，且不写任何快照。 */
export class SyncGuardrailError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SyncGuardrailError';
  }
}

function resolveDefaultOutDir(): string {
  const envDir = process.env.CORTICO_STS2_KNOWLEDGE_DIR?.trim();
  if (envDir) return path.resolve(envDir);

  let corticoHome = process.env.CORTICO_HOME?.trim();
  if (!corticoHome && existsSync('.env')) {
    const envText = readTextFile('.env');
    const m = envText.match(/^CORTICO_HOME=(.+)$/m);
    if (m) corticoHome = m[1].trim().replace(/^["']|["']$/g, '');
  }
  return path.resolve(process.env.STS2_KNOWLEDGE_DIR || './data/knowledge/sts2');
}

async function fetchWithRetry(url: string, retries = 3, allow404 = false): Promise<string | null> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': USER_AGENT, Accept: 'text/html,application/xhtml+xml,application/xml,text/xml' },
      });
      if (allow404 && res.status === 404) return null;
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} for ${url}`);
      }
      return await res.text();
    } catch (err) {
      lastErr = err;
      if (attempt < retries) {
        const delayMs = 400 * Math.pow(2, attempt) + Math.floor(Math.random() * 200);
        await new Promise(r => setTimeout(r, delayMs));
      }
    }
  }
  throw lastErr;
}

/** 拼接 Next.js App Router 的 Flight 载荷（`self.__next_f.push([1,"…"])` 全部 chunk）。 */
export function extractNextF(html: string): string {
  const chunks: string[] = [];
  const re = /self\.__next_f\.push\(\[1,"([\s\S]*?)"\]\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    chunks.push(JSON.parse('"' + m[1] + '"') as string);
  }
  return chunks.join('');
}

/**
 * 把 Flight 载荷切成 `行号 → 原始 JSON`。
 * 载荷行以 `<hex>:` 开头；若某行的 JSON 字符串里含真实换行，后续片段会被并回上一行，避免整行丢失。
 */
export function parseNextFLines(full: string): Map<string, string> {
  const map = new Map<string, string>();
  let currentId: string | null = null;
  let buffer: string[] = [];
  const flush = (): void => {
    if (currentId !== null) map.set(currentId, buffer.join('\n'));
    currentId = null;
    buffer = [];
  };
  for (const line of full.split('\n')) {
    const m = /^([0-9a-f]+):(.*)$/i.exec(line);
    if (m) {
      flush();
      currentId = m[1];
      buffer = [m[2]];
    } else if (currentId !== null) {
      buffer.push(line);
    }
  }
  flush();
  return map;
}

/** 深度遍历 Flight 元素树（`["$", type, key, props]` 形式的节点交给 visit）。 */
function walkFlight(node: unknown, visit: (node: unknown[]) => void): void {
  if (Array.isArray(node)) {
    if (node[0] === '$' && node[3] && typeof node[3] === 'object' && !Array.isArray(node[3])) {
      visit(node);
    }
    for (const item of node) walkFlight(item, visit);
  } else if (node && typeof node === 'object') {
    for (const value of Object.values(node)) walkFlight(value, visit);
  }
}

/** slug → 游戏内 ID（`wah-cho-ki` → `WAH_CHO_KI`）。历史快照 641 张卡 / 248 个遗物全部符合此规则。 */
export function slugToId(slug: string): string {
  return slug.trim().toUpperCase().replace(/-/g, '_');
}

/** 解析 sitemap，只保留 `/en/<kind>/<seg>/<slug>` 形式的 URL，并按 `seg/slug` 去重。 */
export function parseSitemapEntries(xml: string, kind: 'cards' | 'relics'): SitemapEntry[] {
  const re = new RegExp(`<loc>https://sts2\\.untapped\\.gg/en/${kind}/([a-z0-9-]+)/([a-z0-9-]+)</loc>`, 'g');
  const seen = new Set<string>();
  const out: SitemapEntry[] = [];
  for (const m of xml.matchAll(re)) {
    const key = `${m[1]}/${m[2]}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ seg: m[1], slug: m[2], id: slugToId(m[2]) });
  }
  return out;
}

/** 从详情页读取当前游戏版本（`"patch":{"version":"v0.115.0"}`）。 */
export function parseGameVersion(full: string): string | undefined {
  return full.match(/"patch":\{"version":"([^"]+)"/)?.[1];
}

/** 解析后的 Flight 元素节点（`["$", type, key, props]`）。 */
interface FlightNode {
  type: string;
  props: Record<string, unknown>;
}

/**
 * Flight 载荷解析器：按行号缓存 JSON，并解析 `$L<hex>`（整行引用）与 `$<hex>:path:…`（行内路径引用）。
 * 新版站点把统计分区拆成「骨架分区行 + 解析后分区行」，解析后分区的标题与部分数值是引用字符串，
 * 必须靠它拼回完整树。
 */
class FlightPayload {
  private parsed = new Map<string, unknown>();
  private broken = new Set<string>();

  constructor(private readonly lines: Map<string, string>) {}

  lineIds(): IterableIterator<string> {
    return this.lines.keys();
  }

  line(id: string): unknown {
    if (this.parsed.has(id)) return this.parsed.get(id);
    if (this.broken.has(id)) return undefined;
    const raw = this.lines.get(id);
    if (raw === undefined) {
      this.broken.add(id);
      return undefined;
    }
    try {
      const value = JSON.parse(raw) as unknown;
      this.parsed.set(id, value);
      return value;
    } catch {
      this.broken.add(id);
      return undefined;
    }
  }

  resolve(value: unknown, depth = 0): unknown {
    if (depth > 8 || typeof value !== 'string') return value;
    const lineRef = /^\$L([0-9a-f]+)$/i.exec(value);
    if (lineRef) return this.resolve(this.line(lineRef[1]), depth + 1);
    const pathRef = /^\$([0-9a-f]+):(.+)$/i.exec(value);
    if (pathRef) {
      let cur: unknown = this.line(pathRef[1]);
      for (const token of pathRef[2].split(':')) {
        cur = stepFlightPath(cur, token);
        if (cur === undefined) return undefined;
      }
      return this.resolve(cur, depth + 1);
    }
    return value;
  }
}

function stepFlightPath(cur: unknown, token: string): unknown {
  if (cur && typeof cur === 'object' && !Array.isArray(cur)) {
    return (cur as Record<string, unknown>)[token];
  }
  if (Array.isArray(cur)) {
    if (cur[0] === '$' && cur.length >= 4 && cur[3] && typeof cur[3] === 'object' && !Array.isArray(cur[3])) {
      const props = cur[3] as Record<string, unknown>;
      if (token === 'props') return props;
      if (token === 'children') return props.children;
    }
    if (/^\d+$/.test(token)) return cur[Number(token)];
  }
  return undefined;
}

function asFlightNode(value: unknown, payload: FlightPayload): FlightNode | null {
  const v = payload.resolve(value);
  if (Array.isArray(v) && v[0] === '$' && v.length >= 4 && v[3] && typeof v[3] === 'object' && !Array.isArray(v[3])) {
    return { type: String(v[1]), props: v[3] as Record<string, unknown> };
  }
  return null;
}

function hasCssClass(node: FlightNode, cls: string): boolean {
  return typeof node.props.className === 'string' && node.props.className.split(/\s+/).includes(cls);
}

function collectFlightText(value: unknown, payload: FlightPayload, depth = 0): string {
  if (depth > 16) return '';
  const v = payload.resolve(value, depth);
  if (v === null || v === undefined || typeof v === 'boolean') return '';
  if (typeof v === 'string') return v === '$undefined' ? '' : v;
  if (typeof v === 'number') return String(v);
  if (Array.isArray(v)) {
    if (v[0] === '$' && v.length >= 4 && v[3] && typeof v[3] === 'object' && !Array.isArray(v[3])) {
      return collectFlightText((v[3] as Record<string, unknown>).children, payload, depth + 1);
    }
    return v.map(item => collectFlightText(item, payload, depth + 1)).join('');
  }
  return '';
}

function walkFlightNodes(value: unknown, payload: FlightPayload, visit: (node: FlightNode) => void, depth = 0): void {
  if (depth > 24) return;
  const v = payload.resolve(value, depth);
  if (!Array.isArray(v)) return;
  const node = asFlightNode(v, payload);
  if (node) {
    visit(node);
    walkFlightNodes(node.props.children, payload, visit, depth + 1);
    return;
  }
  for (const item of v) walkFlightNodes(item, payload, visit, depth + 1);
}

function findFlightDescendant(root: FlightNode, payload: FlightPayload, pred: (node: FlightNode) => boolean): FlightNode | null {
  let found: FlightNode | null = null;
  walkFlightNodes(root.props.children, payload, node => {
    if (!found && pred(node)) found = node;
  });
  return found;
}

function findFlightDescendants(root: FlightNode, payload: FlightPayload, pred: (node: FlightNode) => boolean): FlightNode[] {
  const out: FlightNode[] = [];
  walkFlightNodes(root.props.children, payload, node => {
    if (pred(node)) out.push(node);
  });
  return out;
}

/** 页面上的一个统计分区：`kind` 为标题高亮文本（Card Reward / Shop / Smith / Shop / Ancient Choice…）。 */
interface QaqaSection {
  kind: string;
  plus: boolean;
  ref: string;
  node: FlightNode;
}

/**
 * 找出页面上所有解析完成的统计分区（`aria-busy` 不为 `true` 且含 `P_qaqa_container` 的 section）。
 * 标题从解析后分区 h2 的 children 引用里还原（指向骨架分区的标题树）：高亮 span 给分区文本，`+` span 给升级标记。
 */
function collectQaqaSections(payload: FlightPayload): QaqaSection[] {
  const out: QaqaSection[] = [];
  for (const id of payload.lineIds()) {
    const node = asFlightNode(payload.line(id), payload);
    if (!node || node.type !== 'section' || node.props['aria-busy'] === true) continue;
    if (!findFlightDescendant(node, payload, n => hasCssClass(n, 'P_qaqa_container'))) continue;
    const title = findFlightDescendant(node, payload, n => n.type === 'h2');
    if (!title) continue;
    let kind = '';
    let plus = false;
    walkFlightNodes(title.props.children, payload, n => {
      if (!kind && hasCssClass(n, 'P_qaqa_highlight')) kind = collectFlightText(n.props.children, payload).trim();
      if (!plus && n.props.children === '+') plus = true;
    });
    out.push({ kind, plus, ref: id, node });
  }
  return out;
}

function parsePercentText(text: string): number | undefined {
  const compact = text.replace(/[,\s]/g, '');
  if (!compact || compact === '—' || compact === '-' || compact === 'N/A') return undefined;
  const m = /[+-]?\d+(?:\.\d+)?/.exec(compact);
  return m ? Number(m[0]) : undefined;
}

function parseOfferedSamples(text: string): number {
  const m = /(?:offered|seen)\s+([\d,]+)\s+times/i.exec(text);
  return m ? Number(m[1].replace(/,/g, '')) : 0;
}

/**
 * 解析一个幕列（`P_qaqa_column`）：
 * - 标题 `In Act N` → 幕次；`All Acts` 汇总列不写入三幕切片；
 * - `P_qaqa_offeredLowData` → `state: 'low'`，`P_qaqa_insufficient` → 无切片；
 * - 行标签 `Picked`/`Bought`/`Upgraded` 给 `rate`，`Act Winrate`/`Run Winrate` 给胜率差。
 */
function parseActColumn(column: FlightNode, payload: FlightPayload): ParsedActColumn | null {
  const header = findFlightDescendant(column, payload, n => hasCssClass(n, 'P_qaqa_header'));
  const heading = header ? findFlightDescendant(header, payload, n => hasCssClass(n, 'P_qaqa_heading')) : null;
  if (!heading) return null;

  let headingText: string;
  const headingLong = findFlightDescendant(heading, payload, n => hasCssClass(n, 'P_qaqa_long'));
  if (headingLong) headingText = collectFlightText(headingLong.props.children, payload).trim();
  else if (typeof heading.props.children === 'string') headingText = heading.props.children.trim();
  else headingText = collectFlightText(heading.props.children, payload).trim();
  const actMatch = /act\s*(\d)/i.exec(headingText);
  if (!actMatch) return null;
  const act = `act${actMatch[1]}` as 'act1' | 'act2' | 'act3';
  if (act !== 'act1' && act !== 'act2' && act !== 'act3') return null;

  const offered = header
    ? findFlightDescendant(header, payload, n =>
        hasCssClass(n, 'P_qaqa_offered')
        || hasCssClass(n, 'P_qaqa_offeredLowData')
        || hasCssClass(n, 'P_qaqa_offeredInsufficient'))
    : null;
  const offeredLong = offered ? findFlightDescendant(offered, payload, n => hasCssClass(n, 'P_qaqa_long')) : null;
  const samples = offered
    ? parseOfferedSamples(offeredLong
        ? collectFlightText(offeredLong.props.children, payload)
        : collectFlightText(offered.props.children, payload))
    : 0;
  const low = offered ? hasCssClass(offered, 'P_qaqa_offeredLowData') : false;

  const body = findFlightDescendant(column, payload, n => hasCssClass(n, 'P_qaqa_body'));
  if (!body) return null;
  if (findFlightDescendant(body, payload, n => hasCssClass(n, 'P_qaqa_insufficient'))) return { act };

  let rate: number | undefined;
  let actWr: number | undefined;
  let runWr: number | undefined;
  for (const row of findFlightDescendants(body, payload, n => hasCssClass(n, 'P_qaqa_row') || hasCssClass(n, 'P_qaqa_finalAct'))) {
    const valueNode = findFlightDescendant(row, payload, n => n.type === 'strong');
    if (!valueNode) continue;
    const value = parsePercentText(collectFlightText(valueNode.props.children, payload));
    let label = '';
    const children = row.props.children;
    if (Array.isArray(children)) {
      for (const child of children) {
        const childNode = asFlightNode(child, payload);
        if (childNode && childNode.type === 'strong') continue;
        label += collectFlightText(child, payload);
      }
    } else {
      label = collectFlightText(children, payload);
    }
    if (/Act\s*(?:Winrate|WR)/i.test(label)) actWr = value;
    else if (/Run\s*(?:Winrate|WR)/i.test(label)) runWr = value;
    else if (label.trim()) rate = value;
  }
  if (rate === undefined) return { act };
  return {
    act,
    slice: {
      rate,
      ...(actWr !== undefined ? { act_wr_delta: actWr } : {}),
      ...(runWr !== undefined ? { run_wr_delta: runWr } : {}),
      samples,
      state: low ? 'low' : 'ok',
    },
  };
}

/** 解析一个分区里的全部幕列（含数据不足的空列，用于判断页面是否有幕级统计）。 */
function parseSectionColumns(section: FlightNode, payload: FlightPayload): ParsedActColumn[] {
  const out: ParsedActColumn[] = [];
  for (const column of findFlightDescendants(section, payload, n => hasCssClass(n, 'P_qaqa_column'))) {
    const entry = parseActColumn(column, payload);
    if (entry) out.push(entry);
  }
  return out;
}

/**
 * 从卡片详情页找出所有带数据的统计分区：按标题高亮文本（Card Reward / Shop / Smith）与升级标记 `+` 识别，
 * 跳过没有可用幕切片的占位分区。返回顺序固定为 Card Reward → Shop → Smith，每组先基础形态后升级形态。
 */
export function collectSectionRefs(full: string): CardSectionRef[] {
  const payload = new FlightPayload(parseNextFLines(full));
  const refs: CardSectionRef[] = [];
  for (const section of collectQaqaSections(payload)) {
    const kind = CARD_SECTION_KINDS.find(k => k === section.kind);
    if (!kind) continue;
    const hasSlice = parseSectionColumns(section.node, payload).some(col => col.slice !== undefined);
    if (!hasSlice) continue;
    refs.push({ kind, plus: section.plus, ref: section.ref });
  }
  const rank = (r: CardSectionRef): number => CARD_SECTION_KINDS.indexOf(r.kind) * 2 + (r.plus ? 1 : 0);
  refs.sort((a, b) => rank(a) - rank(b));
  return refs;
}

/** 分区 → 统计切片键；升级形态的 Smith 分区在页面上不存在（也没有对应切片）。 */
export function sectionSliceKey(kind: CardSectionKind, plus: boolean): keyof UntappedActStats | null {
  if (kind === 'Card Reward') return plus ? 'pick_plus' : 'pick';
  if (kind === 'Shop') return plus ? 'buy_plus' : 'buy';
  return plus ? null : 'smith';
}

function packActs(result: Record<'act1' | 'act2' | 'act3', UntappedActStats>): Pick<UntappedCardEntry, 'act1' | 'act2' | 'act3'> {
  return {
    ...(Object.keys(result.act1).length > 0 ? { act1: result.act1 } : {}),
    ...(Object.keys(result.act2).length > 0 ? { act2: result.act2 } : {}),
    ...(Object.keys(result.act3).length > 0 ? { act3: result.act3 } : {}),
  };
}

/** 解析卡片详情页：版本号 + 三幕 ×（pick / buy / smith / pick_plus / buy_plus）。 */
export function parseCardDetailPage(html: string): {
  gameVersion?: string;
  acts: Pick<UntappedCardEntry, 'act1' | 'act2' | 'act3'>;
} {
  const full = extractNextF(html);
  const gameVersion = parseGameVersion(full);
  const payload = new FlightPayload(parseNextFLines(full));

  const result: Record<'act1' | 'act2' | 'act3', UntappedActStats> = { act1: {}, act2: {}, act3: {} };

  for (const section of collectQaqaSections(payload)) {
    const kind = CARD_SECTION_KINDS.find(k => k === section.kind);
    if (!kind) continue;
    const sliceKey = sectionSliceKey(kind, section.plus);
    if (!sliceKey) continue;
    for (const column of parseSectionColumns(section.node, payload)) {
      if (column.slice && !result[column.act][sliceKey]) result[column.act][sliceKey] = column.slice;
    }
  }

  return { ...(gameVersion ? { gameVersion } : {}), acts: packActs(result) };
}

/**
 * 从 Flight 的 `<title>` 节点取页面标题。
 *
 * 每个页面都带两个 title 节点：一个是 Next.js 的默认兜底（`404: This page could not be found.`），
 * 一个是站点真实标题（`… – Untapped.gg`）。只按「第一个 title」取会拿到兜底文案，
 * 所以优先选以 `Untapped.gg` 结尾的那个。
 */
export function parsePageTitle(full: string): string | undefined {
  const titles: string[] = [];
  for (const [, raw] of parseNextFLines(full)) {
    if (!raw.includes('"title"')) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    walkFlight(parsed, node => {
      if (node[1] !== 'title') return;
      const props = node[3] as Record<string, unknown>;
      if (typeof props.children === 'string' && props.children.trim()) titles.push(props.children);
    });
  }
  if (!titles.length) return undefined;
  return titles.find(title => /Untapped\.gg\s*$/u.test(title)) ?? titles[titles.length - 1];
}

/** 遗物页标题形如 `Anchor (Common Relic) – Slay the Spire 2 – Untapped.gg`。 */
export function isRelicTitle(title: string | undefined): boolean {
  if (!title) return false;
  return /\([A-Za-z][A-Za-z ]* Relic\)/.test(title);
}

/** 从遗物页标题取英文名（去掉 ` (Rarity Relic) – …` 后缀）。 */
export function parseRelicName(title: string | undefined): string | undefined {
  if (!title) return undefined;
  const name = title.split(' (')[0].split(' – ')[0].trim();
  return name || undefined;
}

/**
 * 解析遗物详情页。
 *
 * 三种页面必须区分开：
 * - 真遗物页（标题带 `(… Relic)`）：零统计的 Starter / Event 遗物没有幕节点，但仍要收进快照；
 * - 远古角色页（例如 `/en/relics/ancient/neow`，标题是 “Neow Relics – Every Relic Neow Offers”）：
 *   混在遗物 sitemap 里，按非遗物跳过；
 * - 软 404（Next.js 对未知 slug 也返回 200，标题是 “Not Found”）：换池段重试。
 */
export function parseRelicDetailPage(html: string): {
  gameVersion?: string;
  title?: string;
  name?: string;
  isRelicPage: boolean;
  notFound: boolean;
  hasActSections: boolean;
  acts: Pick<UntappedRelicEntry, 'act1' | 'act2' | 'act3'>;
} {
  const full = extractNextF(html);
  const gameVersion = parseGameVersion(full);
  const title = parsePageTitle(full);
  const name = parseRelicName(title);
  const notFound = !title || /^Not Found\b/i.test(title);

  const result: Record<'act1' | 'act2' | 'act3', UntappedSliceStats | undefined> = {
    act1: undefined,
    act2: undefined,
    act3: undefined,
  };
  let hasActColumns = false;
  const payload = new FlightPayload(parseNextFLines(full));

  for (const section of collectQaqaSections(payload)) {
    for (const column of parseSectionColumns(section.node, payload)) {
      hasActColumns = true;
      if (!result[column.act] && column.slice) result[column.act] = column.slice;
    }
  }

  const hasActSections = hasActColumns;
  return {
    ...(gameVersion ? { gameVersion } : {}),
    ...(title ? { title } : {}),
    ...(name ? { name } : {}),
    isRelicPage: isRelicTitle(title) || hasActSections,
    notFound,
    hasActSections,
    acts: {
      ...(result.act1 ? { act1: result.act1 } : {}),
      ...(result.act2 ? { act2: result.act2 } : {}),
      ...(result.act3 ? { act3: result.act3 } : {}),
    },
  };
}

/**
 * 护栏判定：返回所有「不该继续写快照」的原因。
 * 空数组表示通过。
 */
export function evaluateSnapshotGuardrail(input: {
  poolCounts: Record<string, number>;
  relicTotal: number;
}): string[] {
  const reasons: string[] = [];
  const emptyPools = CARD_POOLS.filter(pool => (input.poolCounts[pool] ?? 0) === 0);
  if (emptyPools.length > 0) {
    reasons.push(`以下卡池抓取结果为 0 张：${emptyPools.join(', ')}`);
  }
  if (input.relicTotal === 0) {
    reasons.push('遗物总数为 0');
  }
  return reasons;
}

/**
 * 抓一个遗物详情页：主池段优先，软 404 时按 `RELIC_SEG_FALLBACK` 换池重试。
 * 返回 `null` 表示所有池段都取不到（或取到的是远古角色页这类非遗物页）。
 */
async function fetchRelicDetail(entry: SitemapEntry): Promise<{
  parsed: ReturnType<typeof parseRelicDetailPage>;
  seg: string;
  attempts: number;
} | null> {
  const candidates = [entry.seg, ...RELIC_SEG_FALLBACK.filter(seg => seg !== entry.seg)];
  for (let i = 0; i < candidates.length; i++) {
    const seg = candidates[i];
    const html = await fetchWithRetry(`${BASE_URL}/en/relics/${seg}/${entry.slug}`, 2, true);
    if (!html) continue;
    const parsed = parseRelicDetailPage(html);
    if (parsed.isRelicPage) return { parsed, seg, attempts: i + 1 };
    // 页面本身存在但不是遗物页（远古角色页）：换池也没有意义，直接放弃。
    if (!parsed.notFound) return null;
  }
  return null;
}

async function runPool<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, idx: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  async function runner(): Promise<void> {
    while (true) {
      const idx = nextIdx++;
      if (idx >= items.length) break;
      results[idx] = await worker(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => runner()));
  return results;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let outDir = resolveDefaultOutDir();
  let concurrency = 8;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--out-dir' && args[i + 1]) {
      outDir = path.resolve(args[++i]);
    } else if (args[i] === '--concurrency' && args[i + 1]) {
      concurrency = Math.max(1, Math.min(16, Number(args[++i]) || 8));
    }
  }

  const startedAt = Date.now();

  // ---- 1. 枚举：站点 sitemap ----
  const [cardsXml, relicsXml] = await Promise.all([
    fetchWithRetry(SITEMAP_CARDS_URL),
    fetchWithRetry(SITEMAP_RELICS_URL),
  ]);
  const allCardEntries = parseSitemapEntries(cardsXml ?? '', 'cards');
  const allRelicEntries = parseSitemapEntries(relicsXml ?? '', 'relics');

  const cardEntriesByPool = new Map<CharacterPool, SitemapEntry[]>();
  for (const pool of CARD_POOLS) cardEntriesByPool.set(pool, []);
  for (const entry of allCardEntries) {
    const bucket = cardEntriesByPool.get(entry.seg as CharacterPool);
    if (bucket) bucket.push(entry);
  }

  const enumCounts: Record<string, number> = {};
  for (const pool of CARD_POOLS) enumCounts[pool] = cardEntriesByPool.get(pool)?.length ?? 0;
  console.log(
    `[sitemap] cards: ${Object.values(enumCounts).reduce((a, b) => a + b, 0)} (${CARD_POOLS.map(p => `${p}=${enumCounts[p]}`).join(', ')})`,
  );
  console.log(`[sitemap] relics: ${allRelicEntries.length}`);

  // 枚举层护栏：sitemap 结构变了会立刻暴露，而不是产出一份空快照。
  const enumReasons = evaluateSnapshotGuardrail({
    poolCounts: enumCounts,
    relicTotal: allRelicEntries.length,
  });
  if (enumReasons.length > 0) {
    throw new SyncGuardrailError(`sitemap 枚举异常（${SITEMAP_CARDS_URL} / ${SITEMAP_RELICS_URL}）：${enumReasons.join('；')}`);
  }

  // ---- 2. 抓卡片详情 ----
  const characters: Record<string, Record<string, UntappedCardEntry>> = {};
  for (const pool of CARD_POOLS) characters[pool] = {};

  let gameVersion = 'unknown';
  let cardSuccess = 0;
  let cardFail = 0;
  const cardTasks: Array<{ pool: CharacterPool; entry: SitemapEntry }> = [];
  for (const pool of CARD_POOLS) {
    for (const entry of cardEntriesByPool.get(pool) ?? []) cardTasks.push({ pool, entry });
  }

  await runPool(cardTasks, concurrency, async ({ pool, entry }) => {
    const url = `${BASE_URL}/en/cards/${pool}/${entry.slug}`;
    try {
      const html = await fetchWithRetry(url);
      if (!html) {
        cardFail++;
        return;
      }
      const parsed = parseCardDetailPage(html);
      if (gameVersion === 'unknown' && parsed.gameVersion) gameVersion = parsed.gameVersion;
      characters[pool][entry.id] = { slug: entry.slug, ...parsed.acts };
      cardSuccess++;
    } catch (err) {
      cardFail++;
      console.error(`[fail] ${pool}/${entry.id} (${url}):`, err instanceof Error ? err.message : err);
    }
  });
  console.log(`[detail] cards: success=${cardSuccess}, failed=${cardFail}, version=${gameVersion}`);

  // ---- 3. 抓遗物详情 ----
  const relics: Record<string, UntappedRelicEntry> = {};
  let relicSuccess = 0;
  let relicFail = 0;
  let relicSkipped = 0;
  let relicRetried = 0;
  const relicPools = { regular: 0, ancient: 0 };

  await runPool(allRelicEntries, concurrency, async (entry) => {
    try {
      const hit = await fetchRelicDetail(entry);
      if (!hit) {
        // 远古角色页（Neow / Orobas / …）会混进遗物 sitemap，按非遗物跳过
        relicSkipped++;
        return;
      }
      if (hit.attempts > 1) relicRetried++;
      if (gameVersion === 'unknown' && hit.parsed.gameVersion) gameVersion = hit.parsed.gameVersion;
      const pool: 'regular' | 'ancient' = entry.seg === 'ancient' ? 'ancient' : 'regular';
      relics[entry.id] = {
        slug: entry.slug,
        ...(hit.parsed.name ? { name: hit.parsed.name } : {}),
        pool,
        ...hit.parsed.acts,
      };
      relicPools[pool]++;
      relicSuccess++;
    } catch (err) {
      relicFail++;
      console.error(`[fail] relic ${entry.id} (${entry.seg}/${entry.slug}):`, err instanceof Error ? err.message : err);
    }
  });
  console.log(
    `[detail] relics: success=${relicSuccess}, failed=${relicFail}, skipped(非遗物页)=${relicSkipped}, retried(换池段)=${relicRetried}, regular=${relicPools.regular}, ancient=${relicPools.ancient}`,
  );

  // ---- 4. 结果层护栏：任一卡池 0 张 / 遗物 0 个 → 中止，不写快照 ----
  const poolCounts: Record<string, number> = {};
  for (const pool of CARD_POOLS) poolCounts[pool] = Object.keys(characters[pool]).length;
  const resultReasons = evaluateSnapshotGuardrail({
    poolCounts,
    relicTotal: Object.keys(relics).length,
  });
  if (resultReasons.length > 0) {
    const detail = CARD_POOLS.map(p => `${p}: 枚举 ${enumCounts[p]} / 成功 ${poolCounts[p]}`).join(', ');
    throw new SyncGuardrailError(`抓取结果异常：${resultReasons.join('；')}（明细：${detail}；遗物 枚举 ${allRelicEntries.length} / 成功 ${relicSuccess}）`);
  }
  if (gameVersion === 'unknown') {
    console.warn('[warn] 未能从详情页读到游戏版本号，快照将标记 game_version=unknown');
  }

  // ---- 5. 落盘（先数据后 manifest）----
  mkdirSync(outDir, { recursive: true });
  const syncedAt = new Date().toISOString();

  const cardsPack: UntappedCardsPack = {
    provider: 'sts2_untapped_cards',
    schema_version: 1,
    source: BASE_URL,
    game_version: gameVersion,
    mode: 'singleplayer',
    reward_ascension: '7+',
    synced_at: syncedAt,
    characters,
  };
  const cardsPath = path.join(outDir, 'sts2_untapped_cards.json');
  const cardsJson = JSON.stringify(cardsPack, null, 2);
  writeFileSync(cardsPath, cardsJson, 'utf8');
  writeFileSync(
    `${cardsPath}.manifest.json`,
    JSON.stringify({
      provider: 'sts2_untapped_cards',
      schema_version: 1,
      game_version: gameVersion,
      total_cards: cardSuccess,
      sha256: createHash('sha256').update(cardsJson, 'utf8').digest('hex'),
      synced_at: syncedAt,
    }, null, 2),
    'utf8',
  );

  const relicsPack: UntappedRelicsPack = {
    provider: 'sts2_untapped_relics',
    schema_version: 1,
    source: BASE_URL,
    game_version: gameVersion,
    mode: 'singleplayer',
    synced_at: syncedAt,
    relics,
  };
  const relicsPath = path.join(outDir, 'sts2_untapped_relics.json');
  const relicsJson = JSON.stringify(relicsPack, null, 2);
  writeFileSync(relicsPath, relicsJson, 'utf8');
  writeFileSync(
    `${relicsPath}.manifest.json`,
    JSON.stringify({
      provider: 'sts2_untapped_relics',
      schema_version: 1,
      game_version: gameVersion,
      total_relics: relicSuccess,
      sha256: createHash('sha256').update(relicsJson, 'utf8').digest('hex'),
      synced_at: syncedAt,
    }, null, 2),
    'utf8',
  );

  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log(`\nDone in ${elapsedSec}s:`);
  console.log(`  cards:  success=${cardSuccess}, failed=${cardFail}, event=${Object.keys(characters.event).length}`);
  console.log(`  relics: success=${relicSuccess}, failed=${relicFail}, regular=${relicPools.regular}, ancient=${relicPools.ancient}`);
  console.log(`Outputs:\n  ${cardsPath}\n  ${relicsPath}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(err => {
    if (err instanceof SyncGuardrailError) {
      console.error(`\n[guard] 中止同步：${err.message}`);
      console.error('[guard] 未写入任何快照文件。');
    } else {
      console.error(err);
    }
    process.exitCode = 1;
  });
}
