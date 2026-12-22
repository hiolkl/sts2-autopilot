/**
 * STS2 战况自然语言排版器：将底层结构化 JSON 转化为易读的即时战况简报。
 */
import type {
  Sts2CardState,
  Sts2EnemyIntent,
  Sts2GameState,
  Sts2PlayerState,
  Sts2PowerState,
  Sts2RelicState,
} from './types.ts';
import { getSts2Act, getSts2Character, getSts2Floor, getSts2PlayerHp, getSts2RunAscension } from './state-utils.ts';
import { resolveSts2CharacterTitle } from './character-names.ts';

/** 在条目边界截断列表文本，避免截断在半个词中间。 */
function joinWithinLimit(items: string[], maxLength: number, overflowSuffix: string): string {
  if (items.length === 0) return '';
  let result = '';
  for (let i = 0; i < items.length; i += 1) {
    const next = i === 0 ? items[i]! : `${result}、${items[i]!}`;
    if (i > 0 && next.length + overflowSuffix.length > maxLength) {
      return `${result}${overflowSuffix}`;
    }
    result = next;
  }
  return result;
}

/** 格式化玩家当前已生效的战斗能力/状态（优先读取 Mod 下发的 status）。 */
export function formatSts2ActivePowersSummary(player?: Sts2PlayerState | null): string | null {
  if (!player) return null;
  const list: Sts2PowerState[] = (player.status && player.status.length > 0)
    ? player.status
    : (player.powers ?? []);
  const formatted = list
    .map((item) => {
      const label = (item.name || item.id || '').trim();
      if (!label) return null;
      return typeof item.amount === 'number' && Number.isFinite(item.amount) && item.amount !== 0
        ? `${label} ${item.amount}`
        : label;
    })
    .filter((item): item is string => Boolean(item));
  return formatted.length > 0 ? formatted.join('、') : null;
}

/** 格式化玩家当前遗物列表，标注已熔化或失效遗物。 */
export function formatSts2RelicsSummary(relics?: Sts2RelicState[], maxLength = 360): string | null {
  if (!relics || relics.length === 0) return null;
  const valid = relics
    .map((r) => {
      const name = (r.name || r.id || '').trim();
      if (!name) return null;
      return r.is_melted || r.status === 'Disabled' ? `${name}(已失效)` : name;
    })
    .filter((item): item is string => Boolean(item));
  if (valid.length === 0) return null;
  return joinWithinLimit(valid, maxLength, `…等共 ${valid.length} 件`);
}

function formatDeckCardLabel(card: Sts2CardState): string {
  const base = (card.name || card.id || '未知卡牌').trim();
  const upgrades = typeof card.upgrades === 'number' && Number.isFinite(card.upgrades) ? card.upgrades : 0;
  let label = base;
  if ((card.is_upgraded || upgrades > 0) && !base.includes('+')) {
    label = upgrades > 1 ? `${base}+${upgrades}` : `${base}+`;
  }
  const enchants = (card.enchantments ?? [])
    .map((e) => (e.localized_name || e.id || '').trim())
    .filter((e) => Boolean(e) && !label.includes(e));
  if (enchants.length > 0) {
    label = `${label}[${enchants.join('/')}]`;
  }
  return label;
}

function getDeckPriorityGroup(card: Sts2CardState): 0 | 1 | 2 {
  if (card.type === 'Power' || card.rarity === 'Rare') return 0;
  if (card.rarity !== 'Basic') return 1;
  return 2;
}

/**
 * 格式化牌库摘要：按能力/稀有 -> 其余非基础 -> 基础牌分组并折叠重复牌，
 * 确保超长牌库在截断时仍优先保留核心构筑组件。
 */
export function formatSts2DeckSummary(deck?: Sts2CardState[], maxLength = 700): string | null {
  if (!deck || deck.length === 0) return null;
  const buckets: Array<Map<string, number>> = [new Map(), new Map(), new Map()];
  for (const card of deck) {
    const label = formatDeckCardLabel(card);
    const group = buckets[getDeckPriorityGroup(card)]!;
    group.set(label, (group.get(label) ?? 0) + 1);
  }
  const entries: string[] = [];
  for (const group of buckets) {
    for (const [label, count] of group.entries()) {
      entries.push(count > 1 ? `${label}×${count}` : label);
    }
  }
  if (entries.length === 0) return null;
  return joinWithinLimit(entries, maxLength, `…等共 ${deck.length} 张`);
}

/** 格式化敌方意图，兼容旧测试字段与 Mod 实际下发的 type/title/label 字段。 */
function formatEnemyIntent(intent: Sts2EnemyIntent): string {
  const base = (intent.name || intent.title || intent.type || intent.intent_type || '未知意图').trim();
  if (typeof intent.damage === 'number' && Number.isFinite(intent.damage)) {
    if (typeof intent.hits === 'number' && Number.isFinite(intent.hits) && intent.hits > 1) {
      return `${base} (${intent.damage}×${intent.hits} 伤害)`;
    }
    return `${base} (${intent.damage} 伤害)`;
  }
  if (typeof intent.label === 'string' && intent.label.trim() && intent.label.trim() !== base) {
    return `${base} (${intent.label.trim()})`;
  }
  return base;
}

export function formatLiveStatus(state: Sts2GameState): string {
  const p = state.player;
  const run = state.run;
  const st = state.state_type;

  const act = getSts2Act(state);
  const floor = getSts2Floor(state);
  const rawChar = getSts2Character(state);
  const char = resolveSts2CharacterTitle(rawChar) || '未知角色';
  const isDread = run?.game_mode === 'dread' || run?.base_game_mode === 'dread';
  const asc = getSts2RunAscension(run);
  const modeOrAsc = isDread ? '恐惧模式' : `进阶 ${asc}`;
  // game_over 界面既可能是战败也可能是通关（建筑师结局），以游戏返回的结算结果为准。
  const terminalVictory = st === 'victory' || st === 'win'
    || (st === 'game_over' && (state.game_over?.outcome === 'victory' || state.game_over?.victory === true));

  const lines: string[] = ['【杀戮尖塔2 · 实时战况】'];
  lines.push(`进度：第 ${act} 幕 · 第 ${floor} 层 (${char} · ${modeOrAsc})`);
  if (isDread && run?.dominion) {
    lines.push(`统治领域：${run.dominion.id}${run.dominion.description ? ` (${run.dominion.description})` : ''}`);
  }

  if (p) {
    const hp = getSts2PlayerHp(p);
    const maxHp = p.max_hp;
    const hpPercent = maxHp > 0 ? Math.round((hp / maxHp) * 100) : 0;
    const gold = p.gold;
    const energy = p.energy !== undefined ? ` | 能量: ${p.energy}/${p.max_energy ?? 3}` : '';
    // 通关结算页的血量恒为 0（结局演出），不是真实战况，不写进战况简报。
    if (!(terminalVictory && hp === 0)) {
      lines.push(`状态：${hp} / ${maxHp} HP (${hpPercent}%) | 金币: ${gold} G${energy}`);
    }
  }

  // 场景态势
  if (st === 'monster' || st === 'elite' || st === 'boss' || st === 'combat') {
    const battle = state.battle;
    const round = battle?.round ?? 1;
    lines.push(`态势：正在交战中 (回合 ${round})`);

    const enemies = (battle?.enemies ?? []).filter((e) => !e.is_dead && e.hp > 0);
    if (enemies.length > 0) {
      const enemyDesc = enemies
        .map((e) => {
          const intentDesc = (e.intents ?? [])
            .map(formatEnemyIntent)
            .join(' + ') || '未知意图';
          return `${e.name} (${e.hp}/${e.max_hp} HP, 意图: ${intentDesc})`;
        })
        .join('；');
      lines.push(`敌方：${enemyDesc}`);
    }

    const activePowers = formatSts2ActivePowersSummary(p);
    if (activePowers) {
      lines.push(`自身状态：${activePowers}`);
    }

    const hand = p?.hand ?? [];
    if (hand.length > 0) {
      lines.push(`手牌：${hand.map((c) => c.name).join(', ')}`);
    }
  } else if (st === 'map') {
    lines.push('态势：当前在地图界面，正在选择前进路线。');
  } else if (st === 'event') {
    const ev = state.event;
    const name = ev?.event_name ?? ev?.name ?? ev?.event_id ?? '名称未提供';
    lines.push(ev?.is_ancient === true ? `态势：正在与先古之民『${name}』会面，选择先古之民赐福。`
      : `态势：遭遇事件『${name}』，正在权衡抉择。`);
  } else if (st === 'rest_site') {
    const opts = state.rest_site?.options ?? [];
    const optNames = opts.map((o) => o.name ?? o.id).join('、');
    lines.push(`态势：正在营地休息处 (${optNames || '休息/锻造'})。`);
  } else if (st === 'shop' || st === 'fake_merchant') {
    const shop = state.shop ?? state.fake_merchant?.shop;
    if (shop?.blitz_rule_hint) {
      lines.push(`态势：正在极速模式商店。${shop.blitz_rule_hint}`);
    } else {
      lines.push('态势：正在地精商人商店，挑选卡牌与遗物。');
    }
    const items = new Map<string, { name: string; price?: number; description: string }>();
    for (const item of shop?.items ?? []) {
      if (item.is_stocked === false) continue;
      const cat = item.category?.toLowerCase();
      if (cat === 'card') {
        const key = String(item.card_id ?? item.index ?? item.card_name ?? '');
        if (!key) continue;
        items.set(key, {
          name: item.card_name ?? item.card_id ?? '未知卡牌',
          price: item.price,
          description: item.card_description?.replace(/\s+/gu, ' ').trim() ?? '',
        });
      } else if (cat === 'blitz') {
        const key = String(item.index ?? item.name ?? '');
        if (!key) continue;
        const baseDesc = item.description?.replace(/\s+/gu, ' ').trim() ?? '';
        const predDesc = Array.isArray(item.predicted) && item.predicted.length > 0
          ? `（预测：${item.predicted.join('；')}）`
          : '';
        items.set(key, {
          name: item.name ?? '商店选项',
          price: item.price,
          description: `${baseDesc}${predDesc}`.trim(),
        });
      }
    }
    for (const item of shop?.cards ?? []) {
      const key = String(item.card?.id ?? item.index ?? item.name ?? '');
      if (!key) continue;
      const current = items.get(key);
      if (!current || (!current.description && item.card?.description)) {
        items.set(key, {
          name: item.card?.name ?? item.name ?? current?.name ?? '未知卡牌',
          price: item.cost ?? current?.price,
          description: item.card?.description?.replace(/\s+/gu, ' ').trim() ?? current?.description ?? '',
        });
      }
    }
    if (items.size > 0) {
      const cards = [...items.values()].slice(0, 6).map(item => {
        const description = item.description;
        const price = Number.isFinite(item.price) ? `（${item.price}金币）` : '';
        return `${item.name}${price}${description ? `：${description.slice(0, 220)}` : '：游戏未提供牌面说明'}`;
      });
      lines.push(shop?.blitz_rule_hint ? `货架备选商品说明：${cards.join('；')}` : `货架卡牌实时牌面：${cards.join('；')}`);
    }
  } else if (st === 'card_reward' || st === 'rewards') {
    const ev = state.event;
    const source = ev?.is_ancient === true
      ? `先古之民『${ev.event_name ?? ev.name ?? ev.event_id ?? '名称未提供'}』的赐福奖励`
      : '奖励';
    lines.push(st === 'card_reward' ? `态势：正在从${source}中选择卡牌。`
      : `态势：正在领取${source}。`);
  } else if (st === 'menu') {
    lines.push('态势：游戏处于主菜单界面。');
  } else if (st === 'game_over' || st === 'victory' || st === 'win') {
    lines.push(`态势：对局已结算 (${terminalVictory ? '通关胜利' : '败北阵亡'})。`);
  } else {
    lines.push(`态势：当前界面 (${st})。`);
  }

  if (st !== 'menu') {
    const relicsText = formatSts2RelicsSummary(p?.relics);
    if (relicsText) {
      lines.push(`遗物：${relicsText}`);
    }
    const deckText = formatSts2DeckSummary(p?.deck);
    if (deckText && p?.deck) {
      lines.push(`牌库（${p.deck.length}张）：${deckText}`);
    }
  }

  return lines.join('\n');
}

export function formatSts2SceneStatus(state: Sts2GameState): string {
  return formatLiveStatus(state).split('\n').find(line => line.startsWith('态势：'))!;
}
