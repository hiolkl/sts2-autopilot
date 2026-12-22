/**
 * 营地回血溢出判据与真实回血数值：只用于决策预览与判据，不裁剪候选、不替模型选哪一项。
 *
 * 多选项营地一律交给模型：回血与强化的机会成本取决于遗物、药水与后续路线，
 * 血量比例本身不构成限制选项的理由。
 */
import type { Sts2CardState, Sts2GameState, Sts2RelicState, Sts2RestOption } from './types.ts';
import { isSts2CardUpgradable, isSts2RelicExhausted, normalizeSts2RelicKey } from './state-utils.ts';

const compact = (text?: string) => text?.replace(/\s+/gu, '') ?? '';

/**
 * 休息时额外回血的遗物。数值取自 sts2_source_index 的 CanonicalVars：
 * RegalPillow HealVar(15m)。未核对的遗物不写进来。
 */
const REST_HEAL_RELICS: ReadonlyArray<{ ids: string[]; names: string[]; heal: number }> = [
  { ids: ['regalpillow'], names: ['皇家枕头', 'Regal Pillow'], heal: 15 },
];

/**
 * 每场战斗开始时回血的遗物。数值取自 sts2_source_index 的 CanonicalVars：
 * BathTowel HealVar(8m)、BloodVial HealVar(2m)、FakeBloodVial HealVar(1m)、Pantograph HealVar(25m)（仅首领战）。
 */
const PANTOGRAPH_RELIC_ENTRY = { ids: ['pantograph'], names: ['缩放仪', 'Pantograph'], heal: 25, bossOnly: true };

const COMBAT_START_HEAL_RELICS: ReadonlyArray<{
  ids: string[]; names: string[]; heal: number; bossOnly?: boolean;
}> = [
  { ids: ['bathtowel'], names: ['浴巾', 'Bath Towel'], heal: 8 },
  { ids: ['bloodvial'], names: ['小血瓶', 'Blood Vial'], heal: 2 },
  { ids: ['fakebloodvial'], names: ['小血瓶？？？', 'Blood Vial???'], heal: 1 },
  PANTOGRAPH_RELIC_ENTRY,
];

/** 能确定开战的房间类型；未知房可能不是战斗，不预支开战回血。 */
const COMBAT_NODE_TYPES = new Set(['monster', 'elite', 'boss']);

type RelicLike = Pick<Sts2RelicState, 'status' | 'is_melted'> & { id?: string; name?: string };

function relicMatches(relic: RelicLike | undefined, entry: { ids: string[]; names: string[] }): boolean {
  if (isSts2RelicExhausted(relic)) return false;
  const key = normalizeSts2RelicKey(relic?.id);
  if (key && entry.ids.includes(key)) return true;
  const name = String(relic?.name ?? '').trim();
  return name.length > 0 && entry.names.includes(name);
}

function getRestHealAmount(option: Sts2RestOption, maxHp: number): number {
  const direct = (option as any).heal_amount ?? (option as any).amount ?? (option as any).value;
  if (typeof direct === 'number' && Number.isFinite(direct) && direct > 0) return Math.floor(direct);
  const lines = option.description?.split(/[\r\n]+/u).map(compact).filter(Boolean) ?? [];
  const baseMatch = /^回复最大生命值的\d+%[（(](\d+)[）)]。?$/u.exec(lines[0] ?? '')
    ?? /^回复(\d+)点生命。?$/u.exec(lines[0] ?? '');
  if (baseMatch) {
    let total = Number(baseMatch[1]);
    for (const line of lines.slice(1)) {
      const bonus = /^(.+)提供\+(\d+)点生命。?$/u.exec(line);
      if (bonus) total += Number(bonus[2]);
    }
    if (Number.isFinite(total) && total > 0) return Math.floor(total);
  }
  return Math.floor(maxHp * 0.3);
}

const STS2_TENT_RELIC_IDS = ['miniaturetent'];
const STS2_TENT_NAMES = /帐篷/u;

/** 是否持有迷你帐篷：持有后选完一个营地选项仍保留其余选项。 */
export function hasSts2MiniatureTent(relics: Array<{ id?: string; name?: string }> | undefined): boolean {
  for (const relic of relics ?? []) {
    if (STS2_TENT_RELIC_IDS.includes(normalizeSts2RelicKey(relic?.id))) return true;
    if (relic?.name && STS2_TENT_NAMES.test(String(relic.name))) return true;
  }
  return false;
}

/** 进营地时会自动触发异步回血的遗物（核对自 EternalFeather.cs：AfterRoomEntered -> RestSiteRoom）。 */
const REST_ENTRY_HEAL_RELICS: ReadonlyArray<{ ids: string[]; names: string[] }> = [
  { ids: ['eternalfeather'], names: ['永恒羽毛', 'Eternal Feather'] },
];

/** 是否持有进入营地后会自动触发异步回血的遗物（如永恒羽毛）。 */
export function hasSts2RestEntryHealRelic(relics: RelicLike[] | undefined): boolean {
  return (relics ?? []).some(relic => REST_ENTRY_HEAL_RELICS.some(entry => relicMatches(relic, entry)));
}

export function isRestOptionEnabled(option: Sts2RestOption): boolean {
  return option.enabled !== false && option.is_enabled !== false;
}

/**
 * 营地回血的确定性数值。`nominal_heal` 已含能核对的遗物加成（皇家枕头 +15），
 * 但描述里已经展开该加成行时不重复相加；`next_fight_heal` 在下一个房间确定开战
 * 或缩放仪处于 Active（直连首领房）时给出，并据此折算休息的净回血与溢出。
 */
export interface Sts2RestValues {
  /** 名义回血：基础回复 + 已确认的遗物加成。 */
  nominal_heal: number;
  /** 实际净收益：不超过缺失生命；存在确定的下战开战回血时扣除被其覆盖的部分。 */
  actual_heal: number;
  /** 溢出量：名义回血中未兑现或被下战开战回血覆盖的部分。 */
  waste: number;
  /** 休息后立即达到的生命值。 */
  hp_after: number;
  /** 下一场战斗开始时能确定的额外回血（浴巾 / 小血瓶 / 首领战前的缩放仪）。 */
  next_fight_heal?: number;
  /** 扣除下战开战回血前的营地即时回血（仅在 next_fight_heal 存在时给出）。 */
  immediate_heal?: number;
  /** 不休息直接进下一战开场回血后的生命值（仅在 next_fight_heal 存在时给出）。 */
  hp_before_next_fight_without_rest?: number;
  /** 休息后进下一战开场回血后的生命值（仅在 next_fight_heal 存在时给出）。 */
  hp_before_next_fight_with_rest?: number;
  /** 当前牌组可升级张数。 */
  upgradable_count: number;
}

/** 可升级张数：与统一可升级判据保持一致。 */
export function countSts2UpgradableCards(deck: Sts2CardState[] | undefined): number {
  let count = 0;
  for (const card of deck ?? []) {
    if (isSts2CardUpgradable(card)) count += 1;
  }
  return count;
}

/** 缩放仪仅在当前节点直连首领房时置为 Active（核对自 Pantograph.cs：AfterRoomEntered）。 */
function hasActivePantograph(relics: RelicLike[] | undefined): boolean {
  return (relics ?? []).some(
    relic => relicMatches(relic, PANTOGRAPH_RELIC_ENTRY)
      && String(relic?.status ?? '').trim().toLowerCase() === 'active',
  );
}

/** 下一场战斗开始时的确定性回血；房间未知且缩放仪未激活时不猜。 */
function nextFightHeal(relics: RelicLike[] | undefined, nextNodeType?: string): number | undefined {
  const rawNext = String(nextNodeType ?? '').trim().toLowerCase();
  const next = hasActivePantograph(relics)
    ? 'boss'
    : (COMBAT_NODE_TYPES.has(rawNext) ? rawNext : '');
  if (!next) return undefined;
  let total = 0;
  for (const entry of COMBAT_START_HEAL_RELICS) {
    if (entry.bossOnly && next !== 'boss') continue;
    if ((relics ?? []).some(relic => relicMatches(relic, entry))) total += entry.heal;
  }
  return total > 0 ? total : undefined;
}

/**
 * 计算营地休息的真实回血与边际数值。生命未知或本营地没有回血项时返回 undefined，
 * 提示词里不会出现 rest_values 字段。
 */
export function buildSts2RestValues(
  state: Sts2GameState,
  options?: { nextNodeType?: string },
): Sts2RestValues | undefined {
  const player = state.player;
  return computeSts2RestValues({
    hp: player?.current_hp ?? player?.hp,
    maxHp: player?.max_hp,
    relics: player?.relics,
    deck: player?.deck,
    options: state.rest_site?.options,
    nextNodeType: options?.nextNodeType,
  });
}

/** 不依赖完整游戏状态的纯计算入口：评估器与测试都走这里。 */
export function computeSts2RestValues(input: {
  hp?: number;
  maxHp?: number;
  relics?: RelicLike[];
  deck?: Sts2CardState[];
  options?: Sts2RestOption[];
  nextNodeType?: string;
}): Sts2RestValues | undefined {
  const hp = input.hp, maxHp = input.maxHp;
  if (!Number.isFinite(hp) || !Number.isFinite(maxHp) || !maxHp || maxHp! <= 0 || hp! <= 0) return undefined;
  const heal = (input.options ?? []).find(option => String(option.id ?? '').toUpperCase() === 'HEAL'
    || isSts2RestHealLabel(option.name ?? ''));
  if (!heal) return undefined;

  const described = heal.description ?? '';
  let relicBonus = 0;
  for (const entry of REST_HEAL_RELICS) {
    if (!(input.relics ?? []).some(relic => relicMatches(relic, entry))) continue;
    // 描述已展开这条加成时以游戏文本为准，避免同一份加成算两次。
    if (entry.names.some(name => described.includes(name))) continue;
    relicBonus += entry.heal;
  }
  const nominal = getRestHealAmount(heal, maxHp!) + relicBonus;
  const immediateHeal = Math.max(0, Math.min(nominal, maxHp! - hp!));
  const hpAfterRest = hp! + immediateHeal;
  const fightHeal = nextFightHeal(input.relics, input.nextNodeType);
  const upgradableCount = countSts2UpgradableCards(input.deck);
  if (fightHeal !== undefined) {
    const hpWithoutRest = Math.min(maxHp!, hp! + fightHeal);
    const hpWithRest = Math.min(maxHp!, hpAfterRest + fightHeal);
    const netHeal = Math.max(0, hpWithRest - hpWithoutRest);
    return {
      nominal_heal: nominal,
      actual_heal: netHeal,
      waste: nominal - netHeal,
      hp_after: hpAfterRest,
      next_fight_heal: fightHeal,
      immediate_heal: immediateHeal,
      hp_before_next_fight_without_rest: hpWithoutRest,
      hp_before_next_fight_with_rest: hpWithRest,
      upgradable_count: upgradableCount,
    };
  }
  return {
    nominal_heal: nominal,
    actual_heal: immediateHeal,
    waste: nominal - immediateHeal,
    hp_after: hpAfterRest,
    upgradable_count: upgradableCount,
  };
}

/** 营地回血选项的标签：候选只带 name/id，判定回血项只能看这个。 */
export function isSts2RestHealLabel(label: string): boolean {
  return /^(?:HEAL|休息|回复)/iu.test(label.trim());
}

/** 营地回血是否已溢出：缺失生命不超过回复量的一半时，休息的边际价值最低。 */
export function isSts2RestHealWasteful(state: Sts2GameState): boolean {
  const values = buildSts2RestValues(state);
  if (!values || values.nominal_heal <= 0) return false;
  return values.waste * 2 >= values.nominal_heal;
}
