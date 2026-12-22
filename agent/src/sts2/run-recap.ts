/**
 * STS2 战报生成引擎：分析终局数据并生成结构化战报。
 */
import type { Sts2CardState, Sts2GameState, Sts2RelicState } from './types.ts';
import type { ChronicleEvent } from './chronicle.ts';
import { formatSts2RelicDisplayName, getSts2Character, getSts2CardDisplayName, getSts2RunAscension } from './state-utils.ts';
import { resolveSts2CharacterTitle } from './character-names.ts';

/** 终局牌组的一张牌：保留结算卡片需要的类型/费用/稀有度，旧记录可以没有。 */
export interface RunRecapDeckCard {
  id?: string;
  name: string;
  type?: string;
  cost?: string | number;
  rarity?: string;
  upgraded?: boolean;
  upgrades?: number;
  /** 卡牌效果文本（用于疯狂科学等按局内选择变化效果的卡）。 */
  description?: string;
  /** 附魔的模型 id（`VIGOROUS`）；结算卡片靠它找游戏里的附魔模型，中文名查不到。 */
  enchantments?: string[];
  /** 第一个附魔的强度（活力 8 这种），卡片按它上数值。 */
  enchantmentAmount?: number;
  /** 律析归因：本局这张牌的直接伤害贡献。 */
  damageContribution?: number;
  /** 律析归因：本局这张牌的增伤贡献（力量/易伤类引擎牌的输出全记这里）。 */
  damageAmplified?: number;
  /** 律析归因：本局这张牌的防御贡献。 */
  defenseContribution?: number;
}

/** 终局遗物：id 用于找本地图标，name 用干净名字，失效状态单独给。 */
export interface RunRecapRelicItem {
  id?: string;
  name: string;
  counter?: number | null;
  status?: string;
  melted?: boolean;
}

export interface RunRecapReport {
  runId: number;
  controlSource?: 'agent';
  seed?: string;
  runMode?: 'standard' | 'custom' | 'daily' | 'blitz' | 'dread';
  completedAt?: string;
  outcome: 'victory' | 'loss';
  outcomeSource?: string;
  character: string;
  ascension: number;
  act: number;
  floor: number;
  finalHp?: number;
  finalMaxHp?: number;
  deckSize: number;
  relicCount: number;
  deckSummary: string[];
  relics: string[];
  killer?: string;
  summaryMarkdown: string;
  firstPersonDiary: string;
  /**
   * 终局结构化快照。结算卡片靠它画出完整牌组与遗物图标；
   * 历史记录与降级路径可能没有，此时只用 `deckSummary` / `relics` 的文本形态。
   */
  deckCards?: RunRecapDeckCard[];
  relicItems?: RunRecapRelicItem[];
  gold?: number;
  potions?: string[];
  elapsedTimeSec?: number;
}

function recapDeckCard(card: Sts2CardState): RunRecapDeckCard | null {
  const name = String(card?.name ?? '').trim();
  if (!name) return null;
  const upgrades = Number.isSafeInteger(card.upgrades) && (card.upgrades ?? -1) >= 0 ? card.upgrades : undefined;
  const enchantments = (card.enchantments ?? [])
    .map(item => String(item?.id ?? item?.localized_name ?? '').trim())
    .filter(Boolean);
  const enchantmentAmount = Number(card.enchantments?.[0]?.amount);
  return {
    ...(card.id ? { id: String(card.id) } : {}),
    name,
    ...(card.type ? { type: String(card.type) } : {}),
    ...(card.cost === undefined || card.cost === null ? {} : { cost: card.cost }),
    ...(card.rarity ? { rarity: String(card.rarity) } : {}),
    ...(card.is_upgraded === undefined ? {} : { upgraded: card.is_upgraded === true }),
    ...(upgrades === undefined ? {} : { upgrades }),
    ...(card.description ? { description: String(card.description) } : {}),
    ...(enchantments.length ? { enchantments } : {}),
    ...(enchantments.length && Number.isFinite(enchantmentAmount) && enchantmentAmount > 0 ? { enchantmentAmount } : {}),
  };
}

function recapRelicItem(relic: Sts2RelicState): RunRecapRelicItem | null {
  const name = String(relic?.name ?? relic?.id ?? '').trim();
  if (!name) return null;
  return {
    ...(relic.id ? { id: String(relic.id) } : {}),
    name,
    ...(relic.counter === undefined ? {} : { counter: relic.counter }),
    ...(relic.status ? { status: String(relic.status) } : {}),
    ...(relic.is_melted === true ? { melted: true } : {}),
  };
}

/**
 * 用终局完整状态补齐结构化快照。战报正文与 `deckSummary`/`relics` 保持原样，
 * 新增字段只在数据真的存在时写入，旧消费者读到的是同一份报告。
 */
export function attachStructuredRunSnapshot(report: RunRecapReport, state: Sts2GameState): void {
  const player = state.player;
  if (!player) return;

  const deck = (player.deck ?? []).map(recapDeckCard).filter((card): card is RunRecapDeckCard => card !== null);
  if (deck.length) report.deckCards = deck;

  const relics = (player.relics ?? []).map(recapRelicItem).filter((relic): relic is RunRecapRelicItem => relic !== null);
  if (relics.length) report.relicItems = relics;

  const gold = player.gold;
  if (typeof gold === 'number' && Number.isFinite(gold) && gold >= 0) report.gold = gold;

  const potions = (player.potions ?? []).map(potion => String(potion?.name ?? '').trim()).filter(Boolean);
  if (potions.length) report.potions = potions;

  const elapsed = state.run?.elapsed_time;
  if (typeof elapsed === 'number' && Number.isFinite(elapsed) && elapsed > 0) report.elapsedTimeSec = elapsed;

  // 通关结算页把血量报成 0，`generateRunRecap` 会丢掉这个 0；终局状态里的 player.hp 才是真实收尾血量。
  const hp = typeof player.current_hp === 'number' ? player.current_hp
    : typeof player.hp === 'number' ? player.hp : undefined;
  if (typeof hp === 'number' && Number.isFinite(hp) && hp > 0
    && (report.finalHp === undefined || (report.outcome === 'victory' && report.finalHp === 0))) {
    report.finalHp = hp;
  }
  const maxHp = player.max_hp;
  if (report.finalMaxHp === undefined && typeof maxHp === 'number' && Number.isFinite(maxHp) && maxHp > 0) {
    report.finalMaxHp = maxHp;
  }
}

/** 战报只列玩家看得懂的对局节点：同步回执、卡牌统计与结算行属于内部记账。 */
const RECAP_INTERNAL_EVENT_TYPES = new Set<ChronicleEvent['type']>(['decision_sync', 'card_usage', 'run_end']);

/** 取最近 5 个真实节点，去掉连续重复的同一句话。 */
function recapTimeline(events: ChronicleEvent[], limit = 5): string[] {
  const summaries: string[] = [];
  for (const event of events) {
    if (RECAP_INTERNAL_EVENT_TYPES.has(event.type)) continue;
    const summary = event.summary?.trim();
    if (!summary || summaries.at(-1) === summary) continue;
    summaries.push(summary);
  }
  return summaries.slice(-limit);
}

export function generateRunRecap(state: Sts2GameState, events: ChronicleEvent[], runId: number, fallbackCharacter?: string): RunRecapReport {
  const p = state.player;
  const run = state.run;
  const st = state.state_type;

  const architectThreatAccepted = events.some(event => {
    if (event.type !== 'decision' || event.details?.decision !== 'event' || event.details.executed !== true) return false;
    const action = event.details.action;
    if (!action || typeof action !== 'object') return false;
    return 'action' in action
      && action.action === 'choose_event_option'
      && 'expected_event_id' in action
      && action.expected_event_id === 'THE_ARCHITECT'
      && 'expected_option_text_key' in action
      && action.expected_option_text_key === 'THE_ARCHITECT.dialogue.0';
  });
  const explicitOutcome = state.game_over?.outcome;
  const explicitVictory = typeof state.game_over?.victory === 'boolean' ? state.game_over.victory : null;
  const won = explicitOutcome === 'victory' ? true : explicitOutcome === 'loss' ? false : explicitVictory;
  const outcome: 'victory' | 'loss' = (won ?? (st === 'victory' || st === 'win' || (st === 'game_over' && architectThreatAccepted)))
    ? 'victory'
    : 'loss';
  const rawChar = getSts2Character(state) || String(fallbackCharacter ?? '').trim();
  const char = resolveSts2CharacterTitle(rawChar) || '未知角色';
  const isDread = run?.game_mode === 'dread' || run?.base_game_mode === 'dread';
  const ascension = getSts2RunAscension(run);
  const modeHeader = isDread ? '职业与模式' : '职业与进阶';
  const modeDesc = isDread ? '恐惧模式' : `进阶 ${ascension}`;
  const seed = typeof run?.seed === 'string' && run.seed.trim() ? run.seed.trim() : undefined;
  const lastRecordedLocation = [...events].reverse().find(event =>
    Number.isSafeInteger(event.act) && (event.act ?? 0) > 0
      && Number.isSafeInteger(event.floor) && (event.floor ?? 0) > 0,
  );
  const stateAct = state.run?.act_num ?? state.run?.act;
  const stateFloor = state.run?.floor_num ?? state.run?.floor;
  const act = Number.isSafeInteger(stateAct) && (stateAct ?? 0) > 0
    ? stateAct!
    : lastRecordedLocation?.act ?? 1;
  const floor = Number.isSafeInteger(stateFloor) && (stateFloor ?? 0) > 0
    ? stateFloor!
    : lastRecordedLocation?.floor ?? 0;
  const rawFinalHp = p?.current_hp ?? p?.hp;
  const recordedHp = typeof rawFinalHp === 'number' && Number.isFinite(rawFinalHp) ? rawFinalHp : undefined;
  // 通关结算页把玩家血量报成 0（建筑师结局的收尾演出），那不是真实血量，不能写进战报。
  const finalHp = outcome === 'victory' && recordedHp === 0 ? undefined : recordedHp;
  const finalMaxHp = typeof p?.max_hp === 'number' && Number.isFinite(p.max_hp) && p.max_hp > 0 ? p.max_hp : undefined;

  const deck = p?.deck ?? [];
  const deckSize = deck.length;
  const deckSummary = deck.map(getSts2CardDisplayName);

  const relics = (p?.relics ?? []).map(formatSts2RelicDisplayName).filter(Boolean);
  const relicCount = relics.length;

  let killer: string | undefined;
  if (outcome === 'loss') {
    const aliveEnemies = (state.battle?.enemies ?? []).filter((e) => e.hp > 0);
    if (aliveEnemies.length > 0) {
      killer = aliveEnemies[0].name;
    } else {
      const go = (state.game_over ?? {}) as Record<string, unknown>;
      const goKiller = [go.killed_by, go.killer, go.encounter_name]
        .find((v): v is string => typeof v === 'string' && v.trim().length > 0);
      if (goKiller) {
        killer = goKiller.trim();
      } else {
        const lastCombatStart = [...events].reverse().find(e => e.type === 'combat_start');
        const detailEnemies = Array.isArray(lastCombatStart?.details?.enemies)
          ? (lastCombatStart!.details!.enemies as unknown[])
            .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
            .map(v => v.trim())
          : [];
        if (detailEnemies.length > 0) {
          killer = detailEnemies.slice(0, 2).join('、');
        } else if (lastCombatStart?.summary) {
          const matched = lastCombatStart.summary.match(/遭遇\s+(.+)$/u);
          if (matched?.[1]?.trim()) {
            killer = matched[1]
              .replace(/\([^)]*HP\)/gu, '')
              .trim();
          }
        }
        const mapBoss = (state.map as { boss?: unknown } | undefined)?.boss;
        if (!killer && typeof mapBoss === 'string' && mapBoss.trim()) {
          killer = mapBoss.trim();
        }
      }
    }
  }

  const title = outcome === 'victory' ? '🏆【杀戮尖塔2 · 登顶大捷】🏆' : '💀【杀戮尖塔2 · 战局总结】💀';
  const outcomeText = outcome === 'victory' ? '获胜通关！' : `止步于第 ${act} 幕 · 第 ${floor} 层`;
  const lines: string[] = [
    title,
    `- **${modeHeader}**：${char} (${modeDesc})`,
    `- **种子**：${seed || '未记录'}`,
    ...(isDread && run?.dominion ? [`- **统治领域**：${run.dominion.id}${run.dominion.description ? ` (${run.dominion.description})` : ''}`] : []),
    `- **最终结局**：${outcomeText}${killer ? ` (击杀者: ${killer})` : ''}`,
    `- **卡组规模**：共 ${deckSize} 张牌`,
    `- **持有遗物**：${relics.join('、') || '无'}`,
  ];
  if (events.length > 0) {
    const recentMoments = recapTimeline(events).map((summary) => `  * ${summary}`).join('\n');
    if (recentMoments) lines.push(`- **关键历程**：\n${recentMoments}`);
  }
  const summaryMarkdown = lines.join('\n');

  return {
    runId,
    ...(seed ? { seed } : {}),
    ...(run?.game_mode ? { runMode: run.game_mode } : (isDread ? { runMode: 'dread' as const } : {})),
    completedAt: new Date().toISOString(),
    outcome,
    ...(typeof state.game_over?.outcome_source === 'string' ? {outcomeSource:state.game_over.outcome_source} : {}),
    character: char,
    ascension,
    act,
    floor,
    ...(finalHp !== undefined ? { finalHp } : {}),
    ...(finalMaxHp !== undefined ? { finalMaxHp } : {}),
    deckSize,
    relicCount,
    deckSummary,
    relics,
    killer,
    summaryMarkdown,
    firstPersonDiary: '',
  };
}
