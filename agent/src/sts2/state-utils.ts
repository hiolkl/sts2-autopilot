import { fileURLToPath } from 'node:url';
import { readTextFile } from '../compat/util.ts';
import type {
  Sts2CardSelectState, Sts2CardState, Sts2EventOption, Sts2GameState,
  Sts2PlayerState, Sts2PotionState, Sts2RelicState, Sts2RewardItem, Sts2RunInfo,
} from './types.ts';

/** 原生Title已带强化后缀；仅旧接口缺后缀时按升级次数补齐，不把状态标记再次相加。 */
export function getSts2CardDisplayName(card: Pick<Sts2CardState,'name'|'upgrades'|'is_upgraded'>): string {
  if (/[+＋](?:\d+)?$/u.test(card.name)) return card.name;
  const upgrades=Number.isSafeInteger(card.upgrades) && card.upgrades!>=0 ? card.upgrades! : card.is_upgraded ? 1 : 0;
  return upgrades>1 ? `${card.name}+${upgrades}` : upgrades===1 ? `${card.name}+` : card.name;
}

/** 返回当前牌页中的已选位置；同名牌只按实例身份或页内索引匹配。 */
export function getSts2SelectedCardIndexes(selection?: Sts2CardSelectState): number[] {
  const selectedCards = [
    ...(selection?.selected_cards ?? []),
    ...(selection?.transform_selection?.SelectedCards ?? []),
    ...(selection?.enchant_selection?.SelectedCards ?? []),
  ];
  return (selection?.cards ?? []).flatMap((card, index) => {
    const selected = card.is_selected === true || card.selected === true || selectedCards.some(target =>
      target.card_instance_id
        ? target.card_instance_id === card.card_instance_id
        : target.index !== undefined && target.index === (card.index ?? index));
    return selected ? [index] : [];
  });
}

/** 当前对局的角色：优先读游戏真实返回的 character / character_id，class 仅为历史兼容。 */
export function getSts2Character(state?: Sts2GameState | null): string {
  const p = state?.player;
  const run = state?.run;
  const raw = run?.character ?? run?.character_id
    ?? p?.character ?? p?.character_id ?? p?.class;
  return typeof raw === "string" ? raw.trim() : "";
}

export function getSts2Act(state: Sts2GameState): number {
  return state.run?.act_num ?? state.run?.act ?? 1;
}

/** 计算当前幕普通战斗弱怪池剩余场次与下一场普通战斗怪池类型（第 1 幕默认前 3 场、第 2/3 幕默认前 2 场为弱怪池）。 */
export function resolveSts2NormalPoolInfo(
  state: Sts2GameState,
  visitedFallback?: number,
): {
  weakLimit: number;
  visited: number;
  weakPoolLeft: number;
  nextNormalPool: 'weak_pool' | 'hard_pool';
} {
  const act = getSts2Act(state) ?? 1;
  const rawLimit = state.encounter_progress?.weak_encounter_count;
  const weakLimit = typeof rawLimit === 'number' && Number.isFinite(rawLimit) && rawLimit >= 0
    ? rawLimit
    : (act === 1 ? 3 : 2);
  const rawVisited = state.encounter_progress?.normal_encounters_visited;
  const visited = typeof rawVisited === 'number' && Number.isFinite(rawVisited) && rawVisited >= 0
    ? rawVisited
    : Math.max(0, visitedFallback ?? 0);
  const weakPoolLeft = Math.max(0, weakLimit - visited);
  return {
    weakLimit,
    visited,
    weakPoolLeft,
    nextNormalPool: weakPoolLeft > 0 ? 'weak_pool' : 'hard_pool',
  };
}

export function getSts2Floor(state: Sts2GameState): number {
  return state.run?.floor_num ?? state.run?.floor ?? 0;
}

export type Sts2FloorPhase = 'early' | 'middle' | 'late';

export function getSts2FloorPhase(act: number, floor: number): Sts2FloorPhase | null {
  if (!Number.isSafeInteger(act) || !Number.isSafeInteger(floor)) return null;
  const bounds: Record<number, [number, number]> = { 1: [1, 17], 2: [18, 34], 3: [35, 51] };
  const range = bounds[act];
  if (!range || floor < range[0] || floor > range[1]) return null;
  const offset = floor - range[0];
  return offset < 6 ? 'early' : offset < 12 ? 'middle' : 'late';
}

export function getSts2PlayerHp(player?: Sts2PlayerState | null, fallback = 0): number {
  return player?.current_hp ?? player?.hp ?? fallback;
}

/** 判断脱离战斗后的状态是否为战败（排除建筑师结局等 victory 结算页 0 血演出）。 */
export function isSts2CombatDefeat(state: {
  state_type?: Sts2GameState['state_type'];
  game_over?: Sts2GameState['game_over'];
  player?: Partial<Sts2PlayerState> | null;
}): boolean {
  const st = state.state_type;
  if (st === 'victory' || st === 'win') return false;
  if (st === 'game_over') {
    return !(state.game_over?.outcome === 'victory' || state.game_over?.victory === true);
  }
  const hp = state.player?.current_hp ?? state.player?.hp;
  return typeof hp === 'number' && Number.isFinite(hp) && hp <= 0;
}

/**
 * 当前局难度：真实载荷只有 `run.ascension`（实测 15024/15024 条 state_json 无 `ascension_level`），
 * `ascension_level` 仅作旧接口兼容。读不到一律按 0。
 */
export function getSts2RunAscension(run?: Sts2RunInfo | null): number {
  if (typeof run?.ascension === 'number' && Number.isFinite(run.ascension)) return run.ascension;
  if (typeof run?.ascension_level === 'number' && Number.isFinite(run.ascension_level)) return run.ascension_level;
  return 0;
}

/** 判断当前是否处于击败关底 Boss 后的跨幕奖励阶段（第1幕 16~17层、第2幕 32~34层、第3幕 48~51层）。 */
export function isSts2BossReward(state: Sts2GameState): boolean {
  const floor = getSts2Floor(state);
  if (
    floor === 16 || floor === 17 ||
    floor === 32 || floor === 33 || floor === 34 ||
    floor === 48 || floor === 49 || floor === 50 || floor === 51
  ) {
    return true;
  }
  const roomType = (state as any).room_type || (state as any).room?.type || (state as any).current_room_type;
  if (typeof roomType === 'string' && roomType.toLowerCase().includes('boss')) {
    return true;
  }
  return false;
}

/** 判定遗物是否已消耗或失效（Disabled / 蜡制熔化）。 */
export function isSts2RelicExhausted(
  relic?: Pick<Sts2RelicState, 'status' | 'is_melted'> | null,
): boolean {
  if (!relic) return false;
  return relic.is_melted === true || String(relic.status ?? '').trim().toLowerCase() === 'disabled';
}

/** v0.114.0 中每回合稳定提供额外能量的遗物 ID（归一化后）。 */
const PERMANENT_ENERGY_RELIC_KEYS = new Set([
  'blessedantler',
  'bloodsoakedrose',
  'bread',
  'ectoplasm',
  'philosophersstone',
  'prismaticgem',
  'pumpkincandle',
  'sealofgold',
  'sozu',
  'spikedgauntlets',
  'velvetchoker',
  'whisperingearring',
]);

/** 统计未失效的每回合永久加费遗物数量（优先按已知遗物 ID 匹配，兼容文本兜底）。 */
export function countSts2PermanentEnergyRelics(
  relics?: ReadonlyArray<Pick<Sts2RelicState, 'id' | 'description' | 'status' | 'is_melted'> | null | undefined> | null,
): number {
  let count = 0;
  for (const relic of relics ?? []) {
    if (!relic || isSts2RelicExhausted(relic)) continue;
    const key = String(relic.id ?? '')
      .replace(/^RELIC\./iu, '')
      .toLowerCase()
      .replace(/[^a-z0-9]/gu, '');
    if (key && PERMANENT_ENERGY_RELIC_KEYS.has(key)) {
      count += 1;
      continue;
    }
    const desc = String(relic.description ?? '');
    if (
      /回合开始时.*获得.*(?:点?能量|energy_icon)/iu.test(desc)
      && !/第[一1-9\d]+回合|首回合|每\s*\d+\s*个?回合|从.*第\s*\d+\s*回合|休息|如果/u.test(desc)
    ) {
      count += 1;
    }
  }
  return count;
}

/** 为已失效遗物附加状态后缀，避免决策与口播仍按可用遗物引用。 */
export function formatSts2RelicDisplayName(
  relic: Pick<Sts2RelicState, 'name' | 'id' | 'status' | 'is_melted'>,
): string {
  const base = String(relic.name ?? relic.id ?? '').trim();
  if (!base) return '';
  return isSts2RelicExhausted(relic) && !base.includes('已失效') ? `${base}（已失效）` : base;
}

/** 可在休息处添火复燃的遗物（目前为南瓜蜡烛）：失效后仍可恢复，不是一次性消耗品。 */
export function isSts2RekindlableRelic(
  relic?: Pick<Sts2RelicState, 'id' | 'name'> | null,
): boolean {
  if (!relic) return false;
  if (normalizeSts2EntityKey(relic.id) === 'pumpkincandle') return true;
  return /南瓜蜡烛/u.test(String(relic.name ?? ''));
}

/** 已熄灭但可在休息处添火复燃的遗物展示名：不贴「已失效」，改写为可复燃状态。 */
export function formatSts2RekindlableRelicName(
  relic: Pick<Sts2RelicState, 'name' | 'id' | 'counter'>,
): string {
  const base = String(relic.name ?? relic.id ?? '').trim().replace(/（已失效）$/u, '');
  if (!base || /添火|复燃/u.test(base)) return base;
  const counter = typeof relic.counter === 'number' && Number.isFinite(relic.counter) ? relic.counter : undefined;
  const suffix = counter !== undefined
    ? `（当前${counter}层，可在休息处添火复燃）`
    : '（已熄灭，可在休息处添火复燃）';
  return `${base}${suffix}`;
}

const ON_PICKUP_RELIC_PREFIX_RE = /^(?:拾起时|Upon\s+pickup\b)/iu;
const ONGOING_RELIC_EFFECT_RE = /每场战斗|每回合|每当|每经过|回合开始|回合结束|战斗开始|战斗结束|陪伴你|接下来|第一次|下一次|这些战斗|营地|休息处|商店|重掷|地图|every\s+combat|each\s+turn|start\s+of|end\s+of|whenever|next\s+\d|first\s+card\s+reward/iu;

/** 判定遗物是否为纯一次性「拾起时」生效遗物（Mod 仍标 Normal，投影时标注已生效并去噪）。 */
export function isSts2PickupOnlyRelic(
  relic?: Pick<Sts2RelicState, 'description' | 'status' | 'is_melted'> | null,
): boolean {
  if (!relic || isSts2RelicExhausted(relic)) return false;
  const desc = String(relic.description ?? '').trim();
  if (!desc || !ON_PICKUP_RELIC_PREFIX_RE.test(desc)) return false;
  return !ONGOING_RELIC_EFFECT_RE.test(desc);
}

/** 实体键归一：去命名空间前缀、下划线、空白、加号与连字符并转小写。 */
export function normalizeSts2EntityKey(value: unknown): string {
  return String(value ?? '')
    .normalize('NFKC')
    .trim()
    .replace(/^.*\./u, '')
    .replace(/^(?:CARD|RELIC|POTION|EVENT):/iu, '')
    .replace(/[_\s+-]+/gu, '')
    .toLowerCase();
}

/** 卡牌 ID 归一：去 `CARD.` 前缀并转大写，保留下划线以匹配卡表键。 */
export function normalizeSts2CardId(value: unknown): string {
  return String(value ?? '').trim().replace(/^CARD[.:]/iu, '').toUpperCase();
}

/** 遗物 ID 归一：仅保留字母数字并转小写。 */
export function normalizeSts2RelicKey(value: unknown): string {
  return String(value ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** 判定卡牌是否仍可升级（显式 is_upgradable 优先，兼容黯淡匕首等可多次强化卡牌）。 */
export function isSts2CardUpgradable(
  card?: Pick<Sts2CardState, 'name' | 'upgrades' | 'is_upgraded' | 'is_upgradable'> | null,
): boolean {
  if (!card) return false;
  if (card.is_upgradable === false) return false;
  if (card.is_upgradable === true) return true;
  if (card.is_upgraded === true) return false;
  if (typeof card.upgrades === 'number' && card.upgrades > 0) return false;
  if (String(card.name ?? '').endsWith('+')) return false;
  return true;
}

/** 读取标准化后的本局游戏模式（恐惧模式优先返回 'dread'）。 */
export function getSts2GameMode(state?: Pick<Sts2GameState, 'run'> | null): string | undefined {
  const mode = state?.run?.game_mode;
  const base = state?.run?.base_game_mode;
  if (mode === 'dread' || base === 'dread') return 'dread';
  return base ?? mode;
}

/** 判定当前是否处于恐惧模式（Dread Mode）。 */
export function isSts2DreadMode(state?: Pick<Sts2GameState, 'run'> | null): boolean {
  return getSts2GameMode(state) === 'dread';
}

/** 格式化事件选项标签，拼接 title、text 与 description 并去除冗余重复。 */
export function formatEventOptionLabel(opt: Sts2EventOption, index: number): string {
  const title = (opt.title || opt.relic_name || '').trim();
  const text = (opt.text || '').trim();
  const desc = (opt.description || opt.relic_description || '').trim();
  if (text && title && text.startsWith(title)) return text;
  if (text && !title) return text;
  if (title && desc && !desc.includes(title)) return `${title} - ${desc}`;
  return title || text || desc || `事件选项 ${index + 1}`;
}

let potionIdentityKeys: Map<string, string> | null = null;
const POTION_ALIASES: Record<string, string> = {
  fearpotion: 'vulnerable_potion', explosivepotion: 'explosive_ampoule',
  '瓶中精灵': 'fairy_in_a_bottle', '鲜血药水': 'blood_potion', '力量药水': 'strength_potion',
  '敏捷药水': 'dexterity_potion', '护甲药水': 'block_potion', '铁心药水': 'heart_of_iron',
  '火药水': 'fire_potion', '速度药水': 'speed_potion', '衰弱药水': 'weak_potion',
  '恐惧药水': 'vulnerable_potion', '易伤药水': 'vulnerable_potion', '能量药水': 'energy_potion',
  '熔炉的祝福': 'blessing_of_the_forge', '能力药水': 'power_potion', '辉光药水': 'glowwater_potion',
};

function getPotionIdentityKeys(): Map<string, string> {
  if (!potionIdentityKeys) {
    try {
      const raw = JSON.parse(readTextFile(fileURLToPath(new URL('./data/potion-knowledge.json', import.meta.url)))) as {
        potions?: Record<string, unknown>;
      };
      potionIdentityKeys = new Map(Object.keys(raw.potions ?? {}).map(key => [key.replaceAll('_', ''), key]));
    } catch {
      potionIdentityKeys = new Map();
    }
  }
  return potionIdentityKeys;
}

/** 药水 ID 归一：支持 PascalCase、命名空间前缀及常见中文别名。 */
export function normalizePotionId(rawId?: string, rawName?: string): string {
  const normalize = (value: string): string => value.trim().split('.').at(-1)!
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
  const keys = getPotionIdentityKeys();
  for (const value of [rawId, rawName]) {
    if (!value) continue;
    const key = normalize(value).replace(/[^a-z0-9\u4e00-\u9fff]/g, '');
    const known = keys.get(key) ?? POTION_ALIASES[key];
    if (known) return known;
  }
  return rawId ? normalize(rawId) : '';
}

/** 规范化战斗奖励中的药水：兼容嵌套与平铺字段，推断缺失 ID 或名称。若无可识别字段返回 null。 */
export function normalizeSts2RewardPotion(reward: Sts2RewardItem): Sts2PotionState | null {
  if (!reward || typeof reward !== 'object') return null;
  if (reward.potion && typeof reward.potion === 'object') {
    const p = reward.potion;
    const rawId = typeof p.id === 'string' ? p.id.trim() : '';
    const rawName = typeof p.name === 'string' ? p.name.trim() : '';
    if (rawId || rawName) {
      return {
        ...p,
        id: rawId || normalizePotionId(undefined, rawName) || rawName,
        name: rawName || rawId,
        description: p.description ?? reward.potion_description,
      };
    }
  }
  const rawId = typeof reward.potion_id === 'string' ? reward.potion_id.trim() : '';
  const rawName = typeof reward.potion_name === 'string' ? reward.potion_name.trim() : '';
  if (!rawId && !rawName) return null;
  return {
    id: rawId || normalizePotionId(undefined, rawName) || rawName,
    name: rawName || rawId,
    description: reward.potion_description,
  };
}

/** 清理卡牌描述中的原始图标占位符与多余空白，转为可读中文资源量。 */
const STS2_RICH_TEXT_BLOCK = /\[img[^\]]*\][\s\S]*?\[\/img\]/giu;
const STS2_RICH_TEXT_TAG = /\[\/?(?:gold|blue|red|green|purple|yellow|orange|white|black|gray|grey|b|i|u|s|center|wave|shake|rainbow|pulse|tornado|fade|rise|color(?:=[^\]]*)?|font(?:=[^\]]*)?|img(?:=[^\]]*)?|url(?:=[^\]]*)?)\]/giu;

export function cleanSts2CardDescription(raw: unknown): string {
  const text = typeof raw === 'string' ? raw : '';
  if (!text) return '';
  return text
    .replace(STS2_RICH_TEXT_BLOCK, '')
    .replace(/(?:\[[a-z0-9_]*energy_icon\.png\])+/giu, match => {
      const count = match.match(/energy_icon\.png/giu)?.length ?? 1;
      return `${count}点能量`;
    })
    .replace(/(?:\[star_icon\.png\])+/giu, match => {
      const count = match.match(/star_icon\.png/giu)?.length ?? 1;
      return `${count}点星力`;
    })
    .replace(/\[[a-z0-9_]+_icon\.png\]/giu, '')
    .replace(STS2_RICH_TEXT_TAG, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 格式化卡牌费用与星力消耗（如 `0费/2星`），避免耗星牌被误判为 0 费白嫖。 */
export function formatSts2CardCost(cost: unknown, starCost?: unknown): string | null {
  const hasCost = cost !== undefined && cost !== null && String(cost).trim() !== '';
  const starNum = typeof starCost === 'number'
    ? starCost
    : typeof starCost === 'string' && /^-?\d+(?:\.\d+)?$/u.test(starCost.trim())
      ? Number(starCost.trim())
      : 0;
  const costPart = hasCost ? `${String(cost).trim()}费` : '';
  if (Number.isFinite(starNum) && starNum > 0) {
    return costPart ? `${costPart}/${starNum}星` : `${starNum}星`;
  }
  return costPart || null;
}

/** 将英文卡牌类型转为中文显示名称。 */
export function translateSts2CardType(type: unknown): string {
  const s = typeof type === 'string' ? type.trim() : '';
  if (!s) return '';
  const lower = s.toLowerCase();
  if (lower.includes('attack')) return '攻击';
  if (lower.includes('skill')) return '技能';
  if (lower.includes('power')) return '能力';
  if (lower.includes('curse')) return '诅咒';
  if (lower.includes('status')) return '状态';
  return s;
}
