/**
 * 结算卡片桥接：把一局战报交给独立 Mod `CorticoRecap` 离屏渲染成 PNG。
 *
 * 协议是纯文件握手（Mod 侧 `RequestWatcher` 每秒 tick 一次）：
 *   request.json 入 → 渲染 → PNG 先写 .tmp 再落位 → result.json 出 → 删 request.json。
 * 所以这里只做四件事：拼请求、原子写、轮询结果、把 PNG 读成 Buffer。
 *
 * 游戏没开、Mod 没装、渲染超时或读图失败一律返回 null，由调用方降级成纯文本——绝不抛错。
 * 字段名与 Mod 的 `RecapRequest`（camelCase、大小写不敏感）逐一对齐，不做猜测。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readTextFile } from '../compat/util.ts';
import { resolveBattleCardImpacts, type Sts2UsageBattle } from './card-usage-types.ts';
import type { Sts2ChatDecisionImage } from './chat-control.ts';
import type { Sts2CombatCardAggregate, Sts2LocalStore, Sts2StoredDecisionRecord } from './local-store.ts';
import type { RunRecapDeckCard, RunRecapReport } from './run-recap.ts';

/** Mod 的轮询间隔是 1 秒，还要等一次 mtime 稳定，正常出图 4～6 秒；8 秒是安全下限。 */
const DEFAULT_TIMEOUT_MS = 9_000;
const POLL_INTERVAL_MS = 200;
const REQUEST_FILE = 'request.json';
const RESULT_FILE = 'result.json';

// ── 线上报文（与 Mod 的 RecapRequest 一一对应） ────────────────────────────────────────────────

export interface RecapModRun {
  runId: string;
  seed: string | null;
  character: string;
  characterId: string | null;
  ascension: number;
  runMode: string;
  outcome: string;
  act: number;
  floor: number;
  elapsedTimeSec: number;
  totalTurns: number;
  gold: number;
  finalHp: number;
  finalMaxHp: number;
  killer: string | null;
  streakKind: string | null;
  streakCount: number;
  buildTags: string[];
  summary: {
    elites: number;
    bosses: number;
    events: number;
    rests: number;
    smiths: number;
    removals: number;
    closestCall: string | null;
    deathCause: string | null;
  };
  totals: { damage: number; block: number; hpLost: number; healed: number };
}

export interface RecapModDeckCard {
  id: string | null;
  name: string;
  type: string | null;
  rarity: string | null;
  upgraded: boolean;
  count: number;
  damage: number;
  amplify: number;
  block: number;
  draws: number;
  plays: number;
  enchantment: string | null;
  enchantmentAmount: number;
  description?: string | null;
}

export interface RecapModMvpRow {
  id: string;
  name: string;
  type: string | null;
  kind: 'damage' | 'amplify' | 'block';
  value: number;
  plays: number;
  upgrades: number;
}

/** `kind` 是实际房间类型，`mapPoint` 是地图节点类型：图标由两者共同决定。 */
export interface RecapModClimbNode {
  act: number;
  floor: number;
  kind: string;
  id: string | null;
  boss: string | null;
  label: string;
  turns: number;
  hpLost: number;
  damage: number;
  mapPoint: string | null;
}

export interface RecapModRequest {
  outputPath: string;
  steamScreenshot: boolean;
  run: RecapModRun;
  attribution: { battles: number; attributed: number };
  deck: RecapModDeckCard[];
  relics: Array<{ id: string | null; name: string; count: number; melted?: boolean }>;
  potions: Array<{ id: string | null; name: string }>;
  offenseMvp: RecapModMvpRow[];
  defenseMvp: RecapModMvpRow[];
  climb: RecapModClimbNode[];
  hpTimeline: Array<{ floor: number; hp: number; maxHp: number }>;
  deadDraw: Array<{ id: string; name: string; draws: number; plays: number }>;
}

interface RecapModResultFile {
  ok?: boolean;
  outputPath?: string | null;
  width?: number;
  height?: number;
  milliseconds?: number;
  error?: string | null;
  finishedAt?: string | null;
}

// ── 目录与文件 ───────────────────────────────────────────────────────────────────────────────

/** Mod 的 `user://CorticoRecap/`，即 `%APPDATA%\SlayTheSpire2\CorticoRecap`。 */
export function recapModDirectory(): string {
  const override = process.env.CORTICO_RECAP_DIR?.trim();
  if (override) return override;
  const roaming = process.env.APPDATA?.trim();
  return join(roaming || homedir(), 'SlayTheSpire2', 'CorticoRecap');
}

export interface RecapModRenderOptions {
  timeoutMs?: number;
  pollIntervalMs?: number;
  /** 目录覆盖（单测注入临时目录）。 */
  directory?: string;
  /** 单测注入的等待函数，避免真的睡满 9 秒。 */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/**
 * 渲染一局结算卡片。成功返回 PNG，任何异常路径都返回 `image: null` 加一条原因，调用方据此降级。
 *
 * 超时会把还留在磁盘上的 `request.json` 删掉：否则下一次开游戏时 Mod 会把这个过期请求补渲染一遍，
 * 玩家会在新一局里莫名其妙收到一张旧卡片。
 */
export async function renderRunReportCard(
  report: RunRecapReport,
  store: Sts2LocalStore,
  opts: RecapModRenderOptions = {},
): Promise<{ image: Sts2ChatDecisionImage | null; reason?: string }> {
  const dir = opts.directory ?? recapModDirectory();
  const requestPath = join(dir, REQUEST_FILE);
  const resultPath = join(dir, RESULT_FILE);
  const fileName = `sts2_run_report_${report.runId}.png`;
  const outputPath = join(dir, 'preview', fileName);
  const timeoutMs = Math.max(1_000, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const interval = Math.max(20, opts.pollIntervalMs ?? POLL_INTERVAL_MS);
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const now = opts.now ?? Date.now;

  let request: RecapModRequest | null = null;
  try {
    request = buildRecapRequest(report, store, outputPath);
  } catch (error) {
    return { image: null, reason: `组装结算请求失败：${String(error)}` };
  }
  if (!request) return { image: null, reason: '这一局没有可渲染的结算数据' };

  try {
    mkdirSync(join(dir, 'preview'), { recursive: true });
    // 上一局的 result.json 必须清掉，否则轮询第一次就会读到过期结果。
    try { rmSync(resultPath, { force: true }); } catch { /* 读不到就当没有 */ }
    writeAtomic(requestPath, JSON.stringify(request));
  } catch (error) {
    return { image: null, reason: `写入 request.json 失败：${String(error)}` };
  }

  const deadline = now() + timeoutMs;
  let lastError: string | undefined;
  while (now() < deadline) {
    const result = readResult(resultPath);
    if (result) {
      if (result.ok === false) {
        clearRequest(requestPath);
        return { image: null, reason: `Mod 渲染失败：${result.error ?? '未知错误'}` };
      }
      const produced = result.outputPath?.trim() || outputPath;
      try {
        const bytes = readFileSync(produced);
        if (bytes.length > 0) return { image: { bytes: new Uint8Array(bytes), mimeType: 'image/png', name: fileName } };
        lastError = 'Mod 报告成功但 PNG 是空文件';
      } catch (error) {
        lastError = `读取 PNG 失败：${String(error)}`;
      }
      clearRequest(requestPath);
      return { image: null, reason: lastError };
    }
    // 游戏没开时 request.json 会一直没人消费；再等下去只是白等。
    if (!existsSync(requestPath)) {
      return { image: null, reason: 'Mod 已取走请求但未产出结果（游戏可能正在退出）' };
    }
    await sleep(interval);
  }

  clearRequest(requestPath);
  return { image: null, reason: `等待 Mod 出图超时（${Math.round(timeoutMs / 1000)} 秒）` };
}

/** 先写同目录 .tmp 再 rename：Mod 侧永远读不到写了一半的 JSON。 */
function writeAtomic(path: string, text: string): void {
  const temp = `${path}.tmp`;
  writeFileSync(temp, text, 'utf8');
  try {
    renameSync(temp, path);
  } catch (error) {
    try { rmSync(temp, { force: true }); } catch { /* 清理失败不影响结论 */ }
    throw error;
  }
}

function clearRequest(path: string): void {
  try { rmSync(path, { force: true }); } catch { /* 删不掉也只是留个过期请求 */ }
}

function readResult(path: string): RecapModResultFile | null {
  try {
    if (!existsSync(path)) return null;
    // 空文件说明 Mod 正写到一半，下一轮再看。
    if (statSync(path).size === 0) return null;
    return JSON.parse(readTextFile(path)) as RecapModResultFile;
  } catch {
    return null;
  }
}

// ── 请求组装 ─────────────────────────────────────────────────────────────────────────────────

const MODE_NAMES: Record<string, string> = {
  dread: '恐惧模式',
  normal: '标准模式',
  standard: '标准模式',
  blitz: '极速模式',
  daily: '每日挑战',
  custom: '自定义模式',
};

const NON_COMBAT_STATES = new Set(['event', 'rest_site', 'shop', 'treasure']);

/**
 * 把 `RunRecapReport` 与本地库里的对局记录拼成 Mod 的请求。
 *
 * 数据来源刻意与 Mod 自带的 `build_request.py` 保持一致：最终状态给牌组、遗物、金币与血量，
 * `sts2_decision_records` 给逐层房型与地图节点，`sts2_card_usage_battles` 给单卡归因。
 * 任何一块缺失都只让那一块留空，不整体失败——画不出牌组也还能画胜负。
 */
export function buildRecapRequest(
  report: RunRecapReport,
  store: Sts2LocalStore,
  outputPath: string,
): RecapModRequest | null {
  const decisions = store.readRunDecisions(report.runId, 400);
  const battles = store.getRunCardUsage(report.runId);
  const usage = store.getRunCardUsageSummary(report.runId);
  if (!decisions.length && !battles.length && !report.deckCards?.length) return null;

  const state = lastState(decisions);
  const player = (state?.player ?? {}) as Record<string, unknown>;
  const run = (state?.run ?? {}) as Record<string, unknown>;
  const curve = hpCurve(decisions);
  const climb = buildClimb(battles, decisions, curve);
  const streak = readRunStreak(report, store);

  const deck = buildDeck(report, player, usage.cards);
  const relics = buildRelics(report, player);
  const potions = (report.potions ?? []).filter(Boolean).map(name => ({ id: null, name }));
  // 卡片图上只画终局牌组里的牌，卡手牌也必须同一口径，否则图里说战鼓、正文说地狱狂徒。
  const deadDraws = selectReportDeadDraws(usage.cards, deck.map(card => card.name));

  const fights = climb.filter(node => node.kind === 'monster' || node.kind === 'elite' || node.kind === 'boss');
  const lowest = lowestHp(curve);
  const outcome = report.outcome === 'victory' ? 'victory' : 'defeat';
  const mode = String(run.game_mode ?? report.runMode ?? 'standard');

  return {
    outputPath,
    steamScreenshot: false,
    run: {
      runId: String(report.runId),
      seed: report.seed ?? (typeof run.seed === 'string' ? run.seed : null),
      character: report.character,
      characterId: typeof player.character_id === 'string' ? player.character_id : null,
      ascension: report.ascension,
      runMode: MODE_NAMES[mode] ?? mode,
      outcome,
      act: report.act,
      floor: report.floor,
      elapsedTimeSec: Math.max(0, Math.round(report.elapsedTimeSec ?? 0)),
      totalTurns: climb.reduce((sum, node) => sum + node.turns, 0),
      gold: numberOr(player.gold, report.gold ?? 0),
      finalHp: numberOr(player.hp, report.finalHp ?? 0),
      finalMaxHp: numberOr(player.max_hp, report.finalMaxHp ?? 0),
      killer: report.killer ?? null,
      streakKind: streak.kind,
      streakCount: streak.count,
      buildTags: buildTags(player, usage.cards),
      summary: {
        elites: fights.filter(node => node.kind === 'elite').length,
        bosses: fights.filter(node => node.kind === 'boss').length,
        events: climb.filter(node => node.kind === 'event' || node.kind === 'ancient').length,
        rests: climb.filter(node => node.kind === 'rest_site').length,
        smiths: countSmiths(decisions),
        removals: countRemovals(decisions),
        closestCall: lowest ? `第 ${lowest.floor} 层，生命 ${lowest.hp}/${lowest.maxHp}` : null,
        deathCause: outcome === 'victory' ? null : `倒在第 ${report.floor} 层`,
      },
      totals: {
        damage: Math.round(usage.cards.reduce((sum, card) => sum + offenseValue(card).value, 0)),
        block: Math.round(usage.cards.reduce((sum, card) => sum + blockValue(card), 0)),
        hpLost: climb.reduce((sum, node) => sum + node.hpLost, 0),
        healed: Math.round(usage.cards.reduce((sum, card) => sum + card.healingContribution, 0)),
      },
    },
    attribution: {
      battles: battles.length,
      attributed: battles.filter(battle => (battle.impacts?.cards ?? []).length > 0).length,
    },
    deck,
    relics,
    potions,
    offenseMvp: mvpRows(usage.cards, 'damage'),
    defenseMvp: mvpRows(usage.cards, 'block'),
    climb,
    hpTimeline: [...curve.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([floor, point]) => ({ floor, hp: point.hp, maxHp: point.maxHp })),
    deadDraw: deadDraws.deck.map(card => ({
      id: card.cardId.toLowerCase(),
      name: card.name,
      draws: card.draws,
      plays: card.plays,
    })),
  };
}

// ── 卡手牌 ─────────────────────────────────────────────────────────────────────────────────────

/** 能力牌打一次就该一直在场、诅咒本来就打不出来，两者都不是「卡组纪律」问题。 */
const REPORT_DEAD_DRAW_TYPES = /^(?:attack|skill)$/iu;

function normalizeCardName(name: string): string {
  return String(name ?? '').replace(/\s*×\d+$/u, '').replace(/\++$/u, '').trim().toLowerCase();
}

export interface ReportDeadDraws {
  /** 终局牌组里还留着的高卡手牌：与结算卡片上的死抽完全同一份。 */
  deck: Sts2CombatCardAggregate[];
  /** 中途被删／转化掉的高卡手牌：卡片图上没有，配文素材里要标「中途已删」。 */
  removed: Sts2CombatCardAggregate[];
}

/**
 * 死抽口径与 Mod 自带的 `build_request.py` 保持一致：只看攻击/技能牌，抽到 6 次以上、出牌率低于 30%，
 * 且整局没有留下伤害/格挡归因。本地库的 `isSts2DeadDrawCard` 是给决策提示用的另一套阈值（抽 2 次没打出就报），
 * 会把中途删掉的牌也算进来，直接搬进战报就会出现「图里说战鼓卡手、正文吐槽地狱狂徒」的穿帮。
 */
export function selectReportDeadDraws(
  cards: readonly Sts2CombatCardAggregate[],
  finalDeckNames: Iterable<string>,
): ReportDeadDraws {
  const inDeck = new Set<string>();
  for (const name of finalDeckNames) {
    const key = normalizeCardName(name);
    if (key) inDeck.add(key);
  }
  const dead = cards
    .filter(card => {
      if (!REPORT_DEAD_DRAW_TYPES.test(String(card.type ?? ''))) return false;
      if (card.draws < 6) return false;
      if (card.plays / card.draws >= 0.3) return false;
      if (offenseValue(card).value >= 30) return false;
      if (blockValue(card) >= 25) return false;
      return true;
    })
    .sort((a, b) => (b.draws - b.plays) - (a.draws - a.plays));
  return {
    deck: dead.filter(card => inDeck.has(normalizeCardName(card.name))),
    removed: dead.filter(card => !inDeck.has(normalizeCardName(card.name))),
  };
}

// ── 牌组与遗物 ───────────────────────────────────────────────────────────────────────────────

function buildDeck(
  report: RunRecapReport,
  player: Record<string, unknown>,
  usage: readonly Sts2CombatCardAggregate[],
): RecapModDeckCard[] {
  const rawDeck = (player.deck as Array<Record<string, unknown>> | undefined) ?? [];
  const rawDescById = new Map<string, string>();
  for (const raw of rawDeck) {
    if (typeof raw.id === 'string' && typeof raw.description === 'string' && raw.description.trim()) {
      rawDescById.set(`${raw.id.toUpperCase()}|${raw.is_upgraded === true ? 1 : 0}`, raw.description.trim());
    }
  }
  const cards: RunRecapDeckCard[] = report.deckCards?.length
    ? report.deckCards
    : rawDeck.map(raw => {
        // 附魔要模型 id（VIGOROUS），不是中文名：卡片按 id 去游戏里找附魔模型，中文名一律查不到。
        const enchanted = Array.isArray(raw.enchantments) ? raw.enchantments as Array<Record<string, unknown>> : [];
        const enchantments = enchanted
          .map(item => (item && typeof item === 'object' ? String(item.id ?? item.localized_name ?? '').trim() : ''))
          .filter(Boolean);
        const amount = Number(enchanted[0]?.amount);
        return {
          id: typeof raw.id === 'string' ? raw.id : undefined,
          name: String(raw.name ?? raw.id ?? '').trim(),
          type: typeof raw.type === 'string' ? raw.type : undefined,
          rarity: typeof raw.rarity === 'string' ? raw.rarity : undefined,
          upgraded: raw.is_upgraded === true,
          description: typeof raw.description === 'string' ? raw.description : undefined,
          enchantments: enchantments.length ? enchantments : undefined,
          enchantmentAmount: Number.isFinite(amount) && amount > 0 ? amount : undefined,
        };
      });

  const byId = new Map<string, Sts2CombatCardAggregate>();
  for (const card of usage) byId.set(card.cardId.toUpperCase(), card);

  const merged = new Map<string, RecapModDeckCard>();
  for (const card of cards) {
    const name = String(card.name ?? '').trim();
    if (!name) continue;
    const id = card.id ? String(card.id) : null;
    const stat = id ? byId.get(id.toUpperCase()) : undefined;
    const enchantment = card.enchantments?.[0] ? String(card.enchantments[0]) : null;
    const enchantmentAmount = card.enchantmentAmount ?? 0;
    const key = `${id ?? name}|${card.upgraded === true ? 1 : 0}|${enchantment ?? ''}|${enchantmentAmount}`;
    const existing = merged.get(key);
    if (existing) {
      // 同名多张只累加「这张牌一共打了多少」，抽到次数是卡牌维度的，不重复累加。
      existing.count += 1;
      continue;
    }
    const description = card.description?.trim()
      || (id ? rawDescById.get(`${id.toUpperCase()}|${card.upgraded === true ? 1 : 0}`) : undefined)
      || null;
    merged.set(key, {
      id,
      name,
      type: card.type ? String(card.type) : null,
      rarity: card.rarity ? String(card.rarity) : null,
      upgraded: card.upgraded === true,
      count: 1,
      damage: Math.round(stat?.damageContribution ?? 0),
      amplify: Math.round(stat?.damageAmplified ?? 0),
      block: Math.round(stat ? (stat.defenseContribution || stat.blockGained) : 0),
      draws: stat?.draws ?? 0,
      plays: stat?.plays ?? 0,
      enchantment,
      enchantmentAmount,
      ...(description ? { description } : {}),
    });
  }
  return [...merged.values()];
}

/**
 * 结算卡片标题上的连胜/连败：本局算一场，同向就往回接着数。
 *
 * 用的是配文那份 `readRunStreakFacts`，所以图上的「N 连胜」和正文说的是同一个 N；
 * 自定义/每日模式没有可比的历史，返回空，卡片不画这一段。
 */
function readRunStreak(
  report: RunRecapReport,
  store: Sts2LocalStore,
): { kind: 'win' | 'loss' | null; count: number } {
  let facts: ReturnType<Sts2LocalStore['readRunStreakFacts']> = null;
  try {
    facts = store.readRunStreakFacts(report.character, report.runMode, report.runId);
  } catch {
    facts = null;
  }
  if (!facts) return { kind: null, count: 0 };
  const won = report.outcome === 'victory';
  const sameDirection = facts.previousStreakType === (won ? 'victory' : 'loss');
  return { kind: won ? 'win' : 'loss', count: sameDirection ? facts.previousStreak + 1 : 1 };
}

function buildRelics(
  report: RunRecapReport,
  player: Record<string, unknown>,
): Array<{ id: string | null; name: string; count: number; melted?: boolean }> {
  const raw = (player.relics as Array<Record<string, unknown>> | undefined) ?? [];
  const meltedIds = new Set(
    raw
      .filter(relic => relic.is_melted === true && typeof relic.id === 'string')
      .map(relic => String(relic.id).toUpperCase()),
  );
  if (report.relicItems?.length) {
    return report.relicItems
      .map((relic, index) => {
        const id = relic.id ? String(relic.id) : null;
        // 兼容旧版未保存 melted 字段的战报快照：回退检查终局状态里的 is_melted。
        const melted = relic.melted === true
          || raw[index]?.is_melted === true
          || (id !== null && meltedIds.has(id.toUpperCase()));
        return {
          id,
          name: String(relic.name ?? '').trim(),
          count: 1,
          ...(melted ? { melted: true } : {}),
        };
      })
      .filter(relic => relic.name.length > 0);
  }
  return raw
    .map(relic => ({
      id: typeof relic.id === 'string' ? relic.id : null,
      name: String(relic.name ?? relic.id ?? '').trim(),
      count: 1,
      ...(relic.is_melted === true ? { melted: true } : {}),
    }))
    .filter(relic => relic.name.length > 0);
}

// ── 攀塔历程 ─────────────────────────────────────────────────────────────────────────────────

/**
 * 每一幕地图上排着的 Boss，按要打的顺序排（第三幕高难度有两个）。
 *
 * 这里的 `id` 是 encounter id，Mod 拿它查 run-history 图标（THE_KIN_BOSS → the_kin_boss.png）。
 * 战斗记录里的 `enemyIds` 是怪物 id（torch_head_amalgam），游戏没有按那个名字出图，
 * 只会退回通用的地图图标——所以 Boss 楼层必须用这张表，不能拿 enemyIds 顶。
 */
function bossMap(decisions: readonly Sts2StoredDecisionRecord[]): Map<number, string[]> {
  const best = new Map<number, string[]>();
  for (const record of decisions) {
    const state = parseState(record.state_json);
    if (state?.state_type !== 'map') continue;
    const entries = (state.map as Record<string, unknown> | undefined)?.bosses;
    if (!Array.isArray(entries)) continue;
    const ids = entries
      .map(entry => (entry && typeof entry === 'object' ? String((entry as { id?: unknown }).id ?? '').trim().toLowerCase() : ''))
      .filter(id => id.length > 0);
    const act = record.act || 1;
    if (ids.length > (best.get(act)?.length ?? 0)) best.set(act, ids);
  }
  return best;
}

function buildClimb(
  battles: readonly Sts2UsageBattle[],
  decisions: readonly Sts2StoredDecisionRecord[],
  curve: Map<number, { hp: number; maxHp: number }>,
): RecapModClimbNode[] {
  const nodes = new Map<number, RecapModClimbNode>();
  const bosses = bossMap(decisions);
  const seenBoss = new Map<number, number>();

  // 非战斗房间先铺：每层取第一条 event/rest_site/shop/treasure 记录。
  for (const record of decisions) {
    const state = parseState(record.state_json);
    const kind = String(state?.state_type ?? '');
    if (!NON_COMBAT_STATES.has(kind) || nodes.has(record.floor)) continue;
    const event = (state?.event ?? {}) as Record<string, unknown>;
    nodes.set(record.floor, {
      act: record.act || 1,
      floor: record.floor,
      kind: event.is_ancient === true ? 'ancient' : kind,
      id: typeof event.event_id === 'string' ? event.event_id.toLowerCase() : null,
      boss: null,
      label: typeof event.event_name === 'string' ? event.event_name : '',
      turns: 0,
      hpLost: 0,
      damage: 0,
      mapPoint: null,
    });
  }

  // 战斗覆盖同层的非战斗记录：战斗载荷才是那一层的准确战果。
  // 按层升序走，Boss 才能按「幕内第几个」对上地图上排的 boss。
  for (const battle of [...battles].sort((a, b) => (a.context?.floor ?? 0) - (b.context?.floor ?? 0))) {
    const floor = battle.context?.floor ?? 0;
    if (floor <= 0) continue;
    const kind = battle.context?.combatType || 'monster';
    const act = battle.context?.act || 1;
    const before = [...curve.keys()].filter(f => f <= floor).sort((a, b) => a - b).at(-1);
    const after = [...curve.keys()].filter(f => f > floor).sort((a, b) => a - b)[0];
    const hpBefore = before === undefined ? undefined : curve.get(before)?.hp;
    const hpAfter = after === undefined ? hpBefore : curve.get(after)?.hp;
    let boss: string | null = null;
    if (kind === 'boss') {
      const index = seenBoss.get(act) ?? 0;
      seenBoss.set(act, index + 1);
      boss = bosses.get(act)?.[index] ?? null;
    }
    nodes.set(floor, {
      act,
      floor,
      kind,
      id: null,
      boss,
      label: (battle.context?.enemyIds ?? []).join(', ').slice(0, 60),
      turns: battle.outcome?.turnsTaken ?? 0,
      hpLost: hpBefore !== undefined && hpAfter !== undefined ? Math.max(0, hpBefore - hpAfter) : 0,
      damage: Math.round(battleDamage(battle)),
      mapPoint: null,
    });
  }

  const points = mapPoints(decisions);
  return [...nodes.values()]
    .sort((a, b) => a.floor - b.floor)
    .map(node => ({ ...node, mapPoint: points.get(node.floor) ?? (node.kind === 'boss' ? 'Boss' : null) }));
}

/**
 * 每层是从哪种地图节点进去的。`map.visited` 按幕重置、每节点一条，只出现在画地图的 state 上，
 * 而且不覆盖幕末 Boss；幕的 floor 区间又在 Boss 层重叠，所以用该幕的先古层做锚点对齐。
 * 与 `build_request.py` 的 `map_points()` 同一套规则。
 */
function mapPoints(decisions: readonly Sts2StoredDecisionRecord[]): Map<number, string> {
  const visited = new Map<number, Array<{ type?: string }>>();
  const anchors = new Map<number, number>();
  const floorsByAct = new Map<number, Set<number>>();

  for (const record of decisions) {
    const state = parseState(record.state_json);
    if (!state) continue;
    const act = record.act || 1;
    if (!floorsByAct.has(act)) floorsByAct.set(act, new Set());
    floorsByAct.get(act)!.add(record.floor);

    const event = (state.event ?? {}) as Record<string, unknown>;
    if (event.is_ancient === true && !anchors.has(act)) anchors.set(act, record.floor);

    const list = ((state.map as Record<string, unknown> | undefined)?.visited ?? []) as Array<{ type?: string }>;
    if (Array.isArray(list) && list.length > (visited.get(act)?.length ?? 0)) visited.set(act, list);
  }

  const points = new Map<number, string>();
  for (const [act, list] of visited) {
    const start = anchors.get(act);
    const floors = [...(floorsByAct.get(act) ?? [])].sort((a, b) => a - b)
      .filter(floor => start === undefined || floor >= start);
    floors.forEach((floor, index) => {
      points.set(floor, list[index]?.type ?? 'Boss');
    });
  }
  return points;
}

// ── 统计小工具 ───────────────────────────────────────────────────────────────────────────────

function lastState(decisions: readonly Sts2StoredDecisionRecord[]): Record<string, unknown> | null {
  for (let index = decisions.length - 1; index >= 0; index -= 1) {
    const state = parseState(decisions[index].state_json);
    if (state?.player) return state;
  }
  return null;
}

function parseState(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function hpCurve(decisions: readonly Sts2StoredDecisionRecord[]): Map<number, { hp: number; maxHp: number }> {
  const curve = new Map<number, { hp: number; maxHp: number }>();
  for (const record of decisions) {
    const state = parseState(record.state_json);
    const player = (state?.player ?? {}) as Record<string, unknown>;
    const hp = numberOr(player.hp, numberOr(player.current_hp, NaN));
    if (!Number.isFinite(hp)) continue;
    curve.set(record.floor, { hp, maxHp: numberOr(player.max_hp, 0) });
  }
  return curve;
}

function lowestHp(curve: Map<number, { hp: number; maxHp: number }>): { floor: number; hp: number; maxHp: number } | null {
  let best: { floor: number; hp: number; maxHp: number } | null = null;
  let bestRatio = Number.POSITIVE_INFINITY;
  for (const [floor, point] of curve) {
    if (!point.maxHp) continue;
    const ratio = point.hp / point.maxHp;
    if (ratio < bestRatio) {
      bestRatio = ratio;
      best = { floor, ...point };
    }
  }
  return best;
}

/** 休息点选了「锻造/升级」的次数；只认候选文案里出现的那几个词，不猜别的选项。 */
function countSmiths(decisions: readonly Sts2StoredDecisionRecord[]): number {
  let hits = 0;
  for (const record of decisions) {
    if (record.decision_type !== 'rest_site') continue;
    if (/(?:锻造|升级|smith|upgrade)/iu.test(`${record.reason} ${record.candidates_json}`)) hits += 1;
  }
  return hits;
}

/** 真正从牌组里移走的牌：一次 card_removal 决策就是一张，没选（取消）的那次不算。 */
function countRemovals(decisions: readonly Sts2StoredDecisionRecord[]): number {
  return decisions.filter(record => record.decision_type === 'card_removal' && record.selected_index >= 0).length;
}

function buildTags(player: Record<string, unknown>, usage: readonly Sts2CombatCardAggregate[]): string[] {
  const composition = (player.deck_composition ?? {}) as Record<string, unknown>;
  const tags: string[] = [];
  if (numberOr(composition.power_count, 0) >= 4) tags.push('能力流');
  if (numberOr(composition.energy_producers, 0) >= 2) tags.push('产费');
  if (numberOr(composition.attack_count, 0) >= 9) tags.push('攻击密度');
  if (numberOr(composition.draw_count, 0) >= 4) tags.push('抽牌');
  if (!tags.length) {
    // 没有 deck_composition 的旧局：按实际出牌分布补两个能站得住的标签。
    const powers = usage.filter(card => /power/iu.test(card.type)).reduce((sum, card) => sum + card.plays, 0);
    if (powers >= 12) tags.push('能力流');
  }
  return tags.slice(0, 4);
}

/** 纯增伤牌（力量/易伤）的直伤与增伤是同一个数，只算一次。 */
function offenseValue(card: Sts2CombatCardAggregate): { value: number; amplify: boolean } {
  const pure = card.damageAmplified > 0 && Math.abs(card.damageContribution - card.damageAmplified) <= Math.max(1, card.damageAmplified * 0.01);
  return pure
    ? { value: card.damageAmplified, amplify: true }
    : { value: card.damageContribution + card.damageAmplified, amplify: false };
}

function blockValue(card: Sts2CombatCardAggregate): number {
  return card.defenseContribution || card.blockGained;
}

function battleDamage(battle: Sts2UsageBattle): number {
  let total = 0;
  for (const card of resolveBattleCardImpacts(battle)) {
    const pure = card.damageAmplified > 0 && Math.abs(card.damageContribution - card.damageAmplified) <= Math.max(1, card.damageAmplified * 0.01);
    total += pure ? card.damageAmplified : card.damageContribution + card.damageAmplified;
  }
  return total;
}

function mvpRows(cards: readonly Sts2CombatCardAggregate[], kind: 'damage' | 'block'): RecapModMvpRow[] {
  const scored = cards
    .map(card => {
      const offense = offenseValue(card);
      return {
        card,
        kind: (kind === 'block' ? 'block' : offense.amplify ? 'amplify' : 'damage') as 'damage' | 'amplify' | 'block',
        value: Math.round(kind === 'block' ? blockValue(card) : offense.value),
      };
    })
    .filter(row => row.value > 0)
    .sort((a, b) => b.value - a.value)
    .slice(0, 5);
  return scored.map(row => ({
    id: row.card.cardId.toLowerCase(),
    name: row.card.name,
    type: row.card.type || null,
    kind: row.kind,
    value: row.value,
    plays: row.card.plays,
    upgrades: 0,
  }));
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}
