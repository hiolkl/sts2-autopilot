import { fileURLToPath } from 'node:url';
import { readTextFile } from '../compat/util.ts';
import type { Sts2CardState, Sts2GameState } from './types.ts';
import type { Sts2ChoiceCandidate } from './cognitive-choice.ts';
import { getSts2Act, getSts2Floor, isSts2BossReward } from './state-utils.ts';
import { isV0115StaleStatCard, type Sts2StaleStatCardsStore } from './stale-stat-cards.ts';

export interface AdvisorCardStats {
  id: string;
  name_zh: string;
  win: number;
  pick: number;
  score: number;
  tier: string;
  act: number[];
}

export interface AdvisorUpgradeStats {
  base_win: number;
  upg_win: number;
  gain: number;
  base_tier: string;
  upg_tier: string;
}

export interface AdvisorRelicStats {
  name_zh: string;
  score: number;
  tier: string;
}

interface RawAdvisorData {
  axes: Record<string, string[]>;
  cards: Record<string, AdvisorCardStats>;
  upgrades: Record<string, AdvisorUpgradeStats>;
  relics: Record<string, AdvisorRelicStats>;
}

let advisorDataCache: RawAdvisorData | null = null;

export function getAdvisorData(): RawAdvisorData {
  if (!advisorDataCache) {
    try {
      const url = new URL('./data/advisor-data.json', import.meta.url);
      advisorDataCache = JSON.parse(readTextFile(fileURLToPath(url))) as RawAdvisorData;
    } catch {
      advisorDataCache = { axes: {}, cards: {}, upgrades: {}, relics: {} };
    }
  }
  return advisorDataCache;
}

export function getAdvisorUpgradeData(key: string): AdvisorUpgradeStats | undefined {
  return getAdvisorData().upgrades[key];
}

const STARTER_NAME_MAP: Record<string, string> = {
  '打击': 'strike',
  '防御': 'defend',
  '痛击': 'bash',
  '中和': 'neutralize',
  '生存者': 'survivor',
  '双重放电': 'dualcast',
  '电击': 'zap',
  '警惕': 'vigilance',
  '强打': 'eruption',
};

export function normalizeAdvisorKey(rawId?: string, rawName?: string): string {
  const data = getAdvisorData();
  if (rawId) {
    const s = String(rawId).trim();
    const lastSeg = s.includes('.') ? s.slice(s.lastIndexOf('.') + 1) : s;
    const stripped = lastSeg
      .replace(/^CARD\./i, '')
      .replace(/_(IRONCLAD|SILENT|DEFECT|WATCHER|NECROBINDER|REGENT|FOOL)$/i, '')
      .replace(/_(R|G|B|P)$/i, '');
    const key = stripped.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (key && (data.axes[key] || data.cards[key] || data.upgrades[key])) {
      return key;
    }
  }
  if (rawName) {
    const name = String(rawName).trim().replace(/\+$/, '');
    if (STARTER_NAME_MAP[name]) return STARTER_NAME_MAP[name];
    for (const [k, v] of Object.entries(data.cards)) {
      if (v?.name_zh === name) return k;
    }
  }
  if (rawId) {
    const s = String(rawId).trim();
    const lastSeg = s.includes('.') ? s.slice(s.lastIndexOf('.') + 1) : s;
    return lastSeg
      .replace(/^CARD\./i, '')
      .replace(/_(IRONCLAD|SILENT|DEFECT|WATCHER|NECROBINDER|REGENT|FOOL)$/i, '')
      .replace(/_(R|G|B|P)$/i, '')
      .toLowerCase().replace(/[^a-z0-9]/g, '');
  }
  return '';
}

/** 愚者源码（v0.114.0）中实际发射/消耗箭矢的卡牌 ID 集合（含衍生牌 THE_SHOT）。 */
const FOOL_ARROW_SHOOTER_KEYS = new Set([
  'foolishshot', 'rainshot', 'heavyshot', 'quickshot', 'repeatshot',
  'skyshot', 'melodicshot', 'trickshot', 'blossomshot', 'divineshot',
  'hobblingshot', 'twinshot', 'theshot',
]);

const FOOL_ARROW_SHOOTER_NAMES = new Set([
  '愚蠢射击', '散雨射击', '沉重射击', '快速射击', '重复射击',
  '天空射击', '旋律射击', '花样射击', '绽放射击', '神力射击',
  '蹒跚射击', '双重射击', '全力射击',
]);

/** 愚者源码（v0.114.0）中主动触发松脱/拔箭（DislodgeArrow）的卡牌集合。 */
const FOOL_ARROW_DISLODGER_KEYS = new Set(['recall', 'wrest', 'uproot']);
const FOOL_ARROW_DISLODGER_NAMES = new Set(['召回', '拧下', '连根拔起']);

export function isFoolArrowShooterCard(card: Sts2CardState): boolean {
  const normKey = normalizeAdvisorKey(card.id, card.name);
  if (FOOL_ARROW_SHOOTER_KEYS.has(normKey)) return true;
  const baseName = String(card.name ?? '').replace(/\++$/u, '').trim();
  return FOOL_ARROW_SHOOTER_NAMES.has(baseName);
}

export function isFoolStarterShooterCard(card: Sts2CardState): boolean {
  const normKey = normalizeAdvisorKey(card.id, card.name);
  const baseName = String(card.name ?? '').replace(/\++$/u, '').trim();
  return normKey === 'foolishshot' || baseName === '愚蠢射击' || card.rarity === 'Basic';
}

export function isFoolQualityShooterCard(card: Sts2CardState): boolean {
  if (isFoolStarterShooterCard(card)) return false;
  return isFoolArrowShooterCard(card);
}

export function isFoolArrowSupportCard(card: Sts2CardState): boolean {
  const normKey = normalizeAdvisorKey(card.id, card.name);
  if (FOOL_ARROW_DISLODGER_KEYS.has(normKey)) return true;
  const baseName = String(card.name ?? '').replace(/\++$/u, '').trim();
  return FOOL_ARROW_DISLODGER_NAMES.has(baseName);
}

export function isFoolQuiverCard(card: Sts2CardState): boolean {
  const normKey = normalizeAdvisorKey(card.id, card.name);
  const baseName = String(card.name ?? '').replace(/\++$/u, '').trim();
  return normKey === 'quiver' || baseName === '箭袋';
}

export interface DeckProfile {
  cardCopies?: Record<string, number>;
  totalCards: number;
  attackCount: number;
  basicAttackCount: number;
  qualityAttackCount: number;
  transitionAttackCount: number;
  mediocreAttackCount: number;
  skillCount: number;
  powerCount: number;
  blockCount: number;
  basicBlockCount: number;
  qualityBlockCount: number;
  drawCount: number;
  aoeCount: number;
  energyCount: number;
  energyProducerCount: number;
  lowCostEnergyProducerCount?: number;
  permanentEnergyPowerCount?: number;
  xCostCardCount?: number;
  scalingCount: number;
  offenseScalingCount: number;
  defenseScalingCount: number;
  strengthSourceCount: number;
  highCostCardCount: number;
  highCostCards: string[];
  basicStrikeCount: number;
  basicDefendCount: number;
  basicCardCount: number;
  curseCount: number;
  exhaustCardCount: number;
  exhaustCards: string[];
  exhaustPayoffCount: number;
  arrowShooterCount?: number;
  arrowShooterCards?: string[];
  qualityShooterCount?: number;
  zeroCostShooterCount?: number;
  cheapShooterCount?: number;
  arrowSupportCount?: number;
  arrowSupportCards?: string[];
  hasQuiver?: boolean;
  melodyWahCount?: number;
  melodyChoCount?: number;
  melodyKiCount?: number;
  starProducerCount?: number;
  starConsumerCount?: number;
  orbProducerCount?: number;
  focusSourceCount?: number;
  soulProducerCount?: number;
  doomProducerCount?: number;
  discardPayoffCount?: number;
  axesCount: Record<string, number>;
}

/** 词表未标 ENERGY_PRODUCER 但实质提供产费/免单/等离子球的核心跨职业牌。 */
const EXTRA_ENERGY_PRODUCER_KEYS = new Set([
  'corruption',
  'doubleenergy',
  'fusion',
  'meteorstrike',
  'bullettime',
  'fuel',
  'luminesce',
]);

/** 跨回合持续产费或永久免单的核心牌（如铁甲腐化、机器人聚变等离子球）。 */
const EXTRA_PERMANENT_ENERGY_KEYS = new Set([
  'corruption',
  'fusion',
]);

/** 不依赖已有星辉即可直接产星的储君核心产星牌。 */
const REGENT_STAR_PRODUCER_KEYS = new Set([
  'bigbang', 'convergence', 'gatherlight', 'genesis', 'glow',
  'hiddencache', 'knockoutblow', 'shiningstrike', 'solarstrike', 'venerate',
]);

/** 需要支付星辉费用（star_cost > 0 或 X）才能打出的储君耗星牌。 */
const REGENT_STAR_CONSUMER_KEYS = new Set([
  'alignment', 'astralpulse', 'cloakofstars', 'comet', 'dyingstar',
  'fallingstar', 'guidingstar', 'meteorshower', 'royalgamble',
  'sevenstars', 'stardust', 'thesealedthrone',
]);

/**
 * 解析卡牌的星辉费用。游戏可能下发数字或数字字符串（"2"），X 费与非数字一律按 0 处理，
 * 与 `formatSts2CardCost` 的解析口径保持一致。
 */
function parseStarCost(raw: unknown): number {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : 0;
  if (typeof raw === 'string' && /^-?\d+(?:\.\d+)?$/u.test(raw.trim())) return Number(raw.trim());
  return 0;
}

/**
 * 卡牌费用的数值口径：真实载荷 `card.cost` 恒为纯数字字符串（实测 9593/9593 为 `"1"`/`"0"`/`"2"`），
 * 所以 `=== 0` / `=== -1` 这类严格等值判断永远不成立。X 费、空值与其它非数字一律返回 null。
 */
function parseCardCostNumber(raw: unknown): number | null {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (!text) return null;
    if (/^[+-]?\d+$/u.test(text)) return Number(text);
  }
  return null;
}

/** 仅提供持久格挡、敏捷或防线成长的牌，不计入进攻伤害成长。 */
const DEFENSE_SCALING_ONLY_KEYS = new Set([
  'alliswell', 'coveringfire', 'fasten', 'geneticalgorithm', 'harmonicshield',
  'hiddenroots', 'lullaby', 'songpath', 'shroud', 'feelnopain', 'afterimage',
  'barricade', 'metallicize', 'pillarofcreation', 'parry', 'spiritofash',
]);

/** 带 SCALING 标签但属于过牌、产费、补箭或通用辅助的牌，不计入进攻伤害成长。 */
const UTILITY_SCALING_KEYS = new Set([
  'motif', 'ennui', 'borrowedtime', 'compost', 'transfigure', 'yah', 'quiver',
  'splash', 'stoke', 'quasar', 'largesse', 'apotheosis', 'armaments',
  'manifestauthority', 'tune', 'demesne',
]);

export function createDeckProfile(deck: Sts2CardState[]): DeckProfile {
  const data = getAdvisorData();
  const profile: DeckProfile = {
    cardCopies: {},
    totalCards: deck.length,
    attackCount: 0,
    basicAttackCount: 0,
    qualityAttackCount: 0,
    transitionAttackCount: 0,
    mediocreAttackCount: 0,
    skillCount: 0,
    powerCount: 0,
    blockCount: 0,
    basicBlockCount: 0,
    qualityBlockCount: 0,
    drawCount: 0,
    aoeCount: 0,
    energyCount: 0,
    energyProducerCount: 0,
    lowCostEnergyProducerCount: 0,
    permanentEnergyPowerCount: 0,
    xCostCardCount: 0,
    scalingCount: 0,
    offenseScalingCount: 0,
    defenseScalingCount: 0,
    strengthSourceCount: 0,
    highCostCardCount: 0,
    highCostCards: [],
    basicStrikeCount: 0,
    basicDefendCount: 0,
    basicCardCount: 0,
    curseCount: 0,
    exhaustCardCount: 0,
    exhaustCards: [],
    exhaustPayoffCount: 0,
    arrowShooterCount: 0,
    arrowShooterCards: [],
    qualityShooterCount: 0,
    cheapShooterCount: 0,
    arrowSupportCount: 0,
    arrowSupportCards: [],
    hasQuiver: false,
    starProducerCount: 0,
    starConsumerCount: 0,
    orbProducerCount: 0,
    focusSourceCount: 0,
    soulProducerCount: 0,
    doomProducerCount: 0,
    discardPayoffCount: 0,
    axesCount: {},
  };

  for (const card of deck) {
    const key = normalizeAdvisorKey(card.id, card.name);
    if (key) profile.cardCopies![key] = (profile.cardCopies![key] ?? 0) + 1;
    const axes = data.axes[key] ?? [];
    for (const axis of axes) {
      profile.axesCount[axis] = (profile.axesCount[axis] ?? 0) + 1;
    }

    const rawType = card.type?.toLowerCase();
    const hasExplicitType = rawType === 'attack' || rawType === 'skill' || rawType === 'power' || rawType === 'curse' || rawType === 'status';
    const isAttack = hasExplicitType
      ? rawType === 'attack'
      : (axes.includes('ATTACK_TYPE') || key === 'strike' || key === 'bash');
    const isSkill = hasExplicitType
      ? rawType === 'skill'
      : (axes.includes('SKILL_TYPE') || key === 'defend');
    const isPower = hasExplicitType
      ? rawType === 'power'
      : axes.includes('POWER_TYPE');
    const baseCardName = String(card.name ?? '').replace(/\++$/u, '').trim();
    const isBasicStrike = /^strike/iu.test(key) || baseCardName === '打击';
    const isBasicDefend = /^defend/iu.test(key) || baseCardName === '防御';

    if (isBasicStrike) profile.basicStrikeCount++;
    if (isBasicDefend) profile.basicDefendCount++;

    const isCurse = rawType === 'curse' || axes.includes('CURSE') || key.startsWith('curse');
    if (isCurse) profile.curseCount++;

    if (isAttack) {
      profile.attackCount++;
      if (isBasicStrike) {
        profile.basicAttackCount++;
      } else {
        profile.qualityAttackCount++;
        const isMediocre = ['anger', 'twinstrike', 'ironwave'].includes(key)
          || Boolean(card.name && /愤怒|双重打击|铁斩波/.test(card.name));
        const isTransition = ['uppercut', 'pommelstrike', 'hemokinesis', 'whirlwind', 'bludgeon', 'cleave', 'clothesline'].includes(key)
          || Boolean(card.name && /上勾拳|剑柄打击|御血术|旋风斩|重锤|顺劈斩|金钟罩/.test(card.name));
        if (isMediocre) profile.mediocreAttackCount++;
        else if (isTransition) profile.transitionAttackCount++;
      }
    } else if (isSkill) {
      profile.skillCount++;
    } else if (isPower) {
      profile.powerCount++;
    }

    const isBlock = key === 'defend' || key === 'defendfool' || axes.includes('BLOCK') || axes.includes('BLOCK_PAYOFF') || axes.includes('BLOCK_SCALING');
    if (isBlock) {
      profile.blockCount++;
      if (isBasicDefend) profile.basicBlockCount++;
      else profile.qualityBlockCount++;
    }

    // 亡灵契约师产灵魂牌（如挽歌）与机器人条件过牌（如编译冲击）一并计入过牌；排除禁抽牌的子弹时间
    const isDraw = key !== 'bullettime'
      && (axes.includes('DRAW') || axes.includes('DRAW_CYCLE') || axes.includes('DRAW_CONDITIONAL') || axes.includes('SOUL_PRODUCER'));
    if (isDraw) profile.drawCount++;

    const isAoe = axes.includes('AOE_DAMAGE');
    if (isAoe) profile.aoeCount++;

    const isEnergyProducer = axes.includes('ENERGY_PRODUCER') || EXTRA_ENERGY_PRODUCER_KEYS.has(key);
    if (isEnergyProducer) {
      profile.energyProducerCount++;
      if (isPower || EXTRA_PERMANENT_ENERGY_KEYS.has(key)) {
        profile.permanentEnergyPowerCount = (profile.permanentEnergyPowerCount ?? 0) + 1;
      }
    }
    const isEnergy = isEnergyProducer || axes.includes('ENERGY');
    if (isEnergy) profile.energyCount++;

    const descText = String(card.description ?? '');
    const isScaling = axes.includes('SCALING')
      || axes.includes('STRENGTH_PRODUCER')
      || axes.includes('POISON_PRODUCER')
      || axes.includes('FOCUS')
      || axes.includes('FORGE')
      || axes.includes('DOOM_PRODUCER')
      || ['sleightofflesh', 'shroud', 'calcify', 'demesne'].includes(key)
      || (isPower && /每当你给予.*(?:负面|灾厄)|每回合开始时.*获得.*能量/u.test(descText));
    if (isScaling) profile.scalingCount++;

    const isDefenseScaling = (axes.includes('DEXTERITY') && !axes.includes('DURATION') && key !== 'wraithform')
      || DEFENSE_SCALING_ONLY_KEYS.has(key)
      || (isPower && axes.includes('BLOCK') && !['envenom', 'juggernaut'].includes(key))
      || /(?:获得|增加)\s*\d+\s*点?\s*(?:敏捷|柔韧)|每当你.*获得.*格挡|回合结束时.*获得.*格挡/u.test(descText);
    if (isDefenseScaling) profile.defenseScalingCount++;

    const isOffenseScaling = !DEFENSE_SCALING_ONLY_KEYS.has(key)
      && !UTILITY_SCALING_KEYS.has(key)
      && (
        axes.includes('STRENGTH_PRODUCER')
        || axes.includes('POISON_PRODUCER')
        || axes.includes('POISON_AMPLIFIER')
        || axes.includes('FOCUS')
        || axes.includes('FORGE')
        || axes.includes('FORGE_AMPLIFIER')
        || axes.includes('DOOM_PRODUCER')
        || axes.includes('DOOM_AMPLIFIER')
        || axes.includes('SCALING')
        || ['sleightofflesh', 'calcify', 'accuracy', 'envenom', 'juggernaut', 'demonform', 'inflame', 'spotweakness', 'rupture', 'serratedarrows', 'honing'].includes(key)
        || (isPower && /(?:获得|增加)\s*\d+\s*点?\s*(?:力量|集中|锻造)|攻击.*额外造成|伤害.*增加|每当你给予.*(?:负面|灾厄)/u.test(descText))
      );
    if (isOffenseScaling) profile.offenseScalingCount++;

    if (axes.includes('STRENGTH_PRODUCER') || key === 'inflame' || key === 'demonform' || key === 'spotweakness') {
      profile.strengthSourceCount++;
    }
    const starCost = parseStarCost(card.star_cost);
    if (REGENT_STAR_PRODUCER_KEYS.has(key)) {
      profile.starProducerCount = (profile.starProducerCount ?? 0) + 1;
    }
    if (REGENT_STAR_CONSUMER_KEYS.has(key) || starCost > 0) {
      profile.starConsumerCount = (profile.starConsumerCount ?? 0) + 1;
    }
    if (axes.includes('ORB_PRODUCER')) profile.orbProducerCount = (profile.orbProducerCount ?? 0) + 1;
    if (axes.includes('FOCUS')) profile.focusSourceCount = (profile.focusSourceCount ?? 0) + 1;
    if (axes.includes('SOUL_PRODUCER')) profile.soulProducerCount = (profile.soulProducerCount ?? 0) + 1;
    if (axes.includes('DOOM_PRODUCER')) profile.doomProducerCount = (profile.doomProducerCount ?? 0) + 1;
    if (axes.includes('DISCARD_PAYOFF') || axes.includes('CUNNING_PRODUCER')) {
      profile.discardPayoffCount = (profile.discardPayoffCount ?? 0) + 1;
    }

    // 2费及以上高费大牌检测
    const rawCost: unknown = card.cost;
    const numericCost = parseCardCostNumber(rawCost);
    const isXCost = numericCost === -1 || String(card.cost).toUpperCase() === 'X' || key === 'whirlwind';
    if (isXCost) {
      profile.xCostCardCount = (profile.xCostCardCount ?? 0) + 1;
    }
    // 统计 0-1 费低门槛产费牌，避免把 2-3 费高费产费牌算作稳定产费来源
    if (isEnergyProducer && !isXCost && numericCost !== null && numericCost >= 0 && numericCost <= 1) {
      profile.lowCostEnergyProducerCount = (profile.lowCostEnergyProducerCount ?? 0) + 1;
    }
    const isHighCost = !isXCost && (card.cost !== undefined ? (numericCost !== null && numericCost >= 2)
      : axes.includes('HIGH_COST') || ['demonform', 'bludgeon', 'impervious', 'corruption', 'immolate', 'carnage', 'uppercut', 'shockwave', 'heavyblade', 'seversoul', 'colossus'].includes(key));
    if (isHighCost) {
      profile.highCostCardCount++;
      profile.highCostCards.push(card.name || key);
    }

    // 战内消耗精简牌检测（基于真实轴标签与关键词）
    const isExhaustProducer = axes.includes('EXHAUST_PRODUCER')
      || (Array.isArray(card.keywords) && card.keywords.some(kw => String(kw).toLowerCase() === 'exhaust_other'));
    if (isExhaustProducer) {
      profile.exhaustCardCount++;
      profile.exhaustCards.push(card.name || key);
    }
    // 军师将这两张触发消耗收益的能力标为 EXHAUST_TAG，需要按已核实机制补足画像。
    if (axes.includes('EXHAUST_CONSUMER') || key === 'feelnopain' || key === 'darkembrace') {
      profile.exhaustPayoffCount++;
    }

    // 愚者职业：箭矢相关机制统计 (射箭牌、松脱回收牌、箭袋能力)
    if (isFoolArrowShooterCard(card)) {
      profile.arrowShooterCount = (profile.arrowShooterCount ?? 0) + 1;
      (profile.arrowShooterCards ??= []).push(card.name || key);
      if (isFoolQualityShooterCard(card)) {
        profile.qualityShooterCount = (profile.qualityShooterCount ?? 0) + 1;
      }
      if (numericCost === 0) {
        profile.zeroCostShooterCount = (profile.zeroCostShooterCount ?? 0) + 1;
        profile.cheapShooterCount = (profile.cheapShooterCount ?? 0) + 1;
      }
    }
    if (isFoolArrowSupportCard(card)) {
      profile.arrowSupportCount = (profile.arrowSupportCount ?? 0) + 1;
      (profile.arrowSupportCards ??= []).push(card.name || key);
    }
    if (isFoolQuiverCard(card)) {
      profile.hasQuiver = true;
    }

    // 愚者三旋律统计：先按 card.id 词边界匹配，避免 KINGLY_KICK 误中 KI；未命中时回退中文牌名前缀。
    const cardIdUpper = String(card.id ?? '').trim().toUpperCase();
    const idWah = /(?:^|[._])WAH(?:$|[._])/u.test(cardIdUpper);
    const idCho = /(?:^|[._])CHO(?:$|[._])/u.test(cardIdUpper);
    const idKi = /(?:^|[._])KI(?:$|[._])/u.test(cardIdUpper);
    if (idWah || idCho || idKi) {
      if (idWah) profile.melodyWahCount = (profile.melodyWahCount ?? 0) + 1;
      if (idCho) profile.melodyChoCount = (profile.melodyChoCount ?? 0) + 1;
      if (idKi) profile.melodyKiCount = (profile.melodyKiCount ?? 0) + 1;
    } else {
      const prefixMatch = baseCardName.match(/^((?:哇|啾|叽)+)(?=[\s·]|$)/u);
      const prefix = prefixMatch?.[1] ?? '';
      if (prefix.includes('哇')) profile.melodyWahCount = (profile.melodyWahCount ?? 0) + 1;
      if (prefix.includes('啾')) profile.melodyChoCount = (profile.melodyChoCount ?? 0) + 1;
      if (prefix.includes('叽')) profile.melodyKiCount = (profile.melodyKiCount ?? 0) + 1;
    }
  }

  profile.basicCardCount = profile.basicStrikeCount + profile.basicDefendCount;
  return profile;
}

export interface DeckGap {
  type: 'defense' | 'draw' | 'aoe' | 'scaling' | 'energy' | 'offenseSaturation' | 'defenseSaturation' | 'earlyDamage' | 'energyBottleneck' | 'deckThinning' | 'arrowSaturation' | 'arrowSupportNeeded';
  severity: 'high' | 'medium' | 'low';
  description: string;
}

export function detectDeckGaps(profile: DeckProfile, act: number = 1, floor: number = 1): DeckGap[] {
  const gaps: DeckGap[] = [];

  // 1. 防守缺口检测
  if (profile.blockCount <= 4) {
    if (act === 1 && floor <= 5) {
      gaps.push({
        type: 'defense',
        severity: 'medium',
        description: `防守储备偏弱：全牌组仅有 ${profile.blockCount} 张防御牌，遇到高攻敌人需注意血线缓冲`,
      });
    } else {
      gaps.push({
        type: 'defense',
        severity: 'high',
        description: `防守储备偏弱：全牌组仅有 ${profile.blockCount} 张防御牌，前2~3回合抗压能力偏弱，遇到高爆发敌人需注意平衡格挡与清场速度`,
      });
    }
  } else if (profile.blockCount <= 5 && profile.qualityBlockCount === 0 && (act >= 2 || profile.totalCards >= 15)) {
    gaps.push({
      type: 'defense',
      severity: 'medium',
      description: `防守质量偏低：缺乏优质单卡格挡支撑，面对第${act}幕高额伤害缺乏缓冲`,
    });
  }

  // 2. 第1幕前期攻坚直伤缺口检测 (防止初始仅有基础打击时被误判输出饱和或盲目跳过)
  if (act === 1 && floor <= 6 && profile.qualityAttackCount < 2) {
    gaps.push({
      type: 'earlyDamage',
      severity: 'high',
      description: `第1幕急需补强过渡直伤：当前仅有 ${profile.qualityAttackCount} 张过渡攻击，面对第1幕高压精英需补充 1~2 张高数值爆发或带功能性的直伤卡确立击杀线`,
    });
  }

  // 3. 费用瓶颈缺口检测 (高费大牌多且缺乏能量/伪加费)
  if (profile.highCostCardCount >= 2 && profile.energyCount === 0) {
    gaps.push({
      type: 'energyBottleneck',
      severity: 'high',
      description: `费用瓶颈预警：卡组已有 ${profile.highCostCardCount} 张 2+ 费大牌（${profile.highCostCards.slice(0, 3).join('、')}），缺乏产费/减费手段，急需产费（放血/祭品/哨兵）或伪加费偷打（破灭）打破费用限制`,
    });
  }

  // 4. 战内卡组精简缺口检测 (基础废牌多且无消耗手段)
  if (profile.basicCardCount >= 4 && profile.exhaustCardCount === 0 && (act >= 2 || floor >= 6 || profile.totalCards >= 13)) {
    gaps.push({
      type: 'deckThinning',
      severity: 'medium',
      description: `卡组精简缺口：卡组仍有 ${profile.basicCardCount} 张基础废牌（${profile.basicStrikeCount}打击/${profile.basicDefendCount}防御），缺乏战内消耗精简手段，急需战内消耗牌（坚毅/燃烧契约/重振精神/破灭）快速提纯卡组`,
    });
  }

  // 5. 过牌缺口检测
  if (profile.drawCount === 0) {
    gaps.push({
      type: 'draw',
      severity: act === 1 && floor <= 4 ? 'low' : 'medium',
      description: '缺少过牌循环：核心牌抽取不稳定，长线战斗容易断档',
    });
  } else if (profile.drawCount <= 1 && profile.totalCards >= 18) {
    gaps.push({
      type: 'draw',
      severity: 'low',
      description: '卡组较厚但过牌不足，核心流转稍慢',
    });
  }

  // 6. AOE 群体伤害缺口检测
  if (profile.aoeCount === 0 && (act >= 2 || floor >= 6)) {
    gaps.push({
      type: 'aoe',
      severity: act >= 2 ? 'high' : 'medium',
      description: '群体伤害缺失：面对多目标战（如群怪/多体敌人）缺乏有效清场手段',
    });
  }

  // 7. 成长性 (Scaling) 缺口检测
  if (profile.scalingCount === 0 && (act >= 2 || floor >= 10)) {
    gaps.push({
      type: 'scaling',
      severity: act >= 2 ? 'high' : 'medium',
      description: '长盘成长性匮乏：缺少力量/毒/成长能力，对战长血量精英与关底Boss压力巨大',
    });
  }

  // 8. 伤害饱和 / 防守稀释预警 (初始基础打击不误判为输出饱和，第1幕前5层不触发)
  const isTrulySaturated = (act >= 2 || floor >= 7)
    ? (profile.qualityAttackCount >= 2 || (profile.attackCount >= 7 && profile.totalCards >= 14))
    : false;
  if (isTrulySaturated && profile.blockCount <= 5) {
    gaps.push({
      type: 'offenseSaturation',
      severity: 'medium',
      description: `当前已有 ${profile.attackCount} 张攻击，增加普通直伤前需权衡防守与循环；具备成长、多段成长或构筑联动的攻击应按其机制和现有支持评估，不按攻击数量直接封顶。`,
    });
  }

  // 9. 愚者职业：箭矢机制瓶颈与严重过饱和预警
  // 愚者初始自带《愚蠢射击》与1支箭。打出射击牌后箭矢留在怪身上（扎穿），怪未脱落箭前手中无箭。
  // 重点是避免滥抓劣质/0费射击牌以及在缺乏松脱回收时过度堆积射击牌（>=3张射箭牌且无回收）。
  const arrowShooterCount = profile.arrowShooterCount ?? 0;
  const arrowSupportCount = profile.arrowSupportCount ?? 0;
  const arrowShooterCards = profile.arrowShooterCards ?? [];
  const hasQuiver = profile.hasQuiver ?? false;
  const zeroCostShooterCount = profile.zeroCostShooterCount ?? profile.cheapShooterCount ?? 0;

  const isArrowTrulySaturated = !hasQuiver && (
    (arrowShooterCount >= 2 && arrowSupportCount === 0)
    || (arrowShooterCount >= 3 && arrowSupportCount < Math.floor(arrowShooterCount / 2))
    || (zeroCostShooterCount >= 2)
  );

  if (isArrowTrulySaturated) {
    gaps.push({
      type: 'arrowSaturation',
      severity: arrowShooterCount >= 3 || zeroCostShooterCount >= 2 ? 'high' : 'medium',
      description: `【箭矢严重饱和警告】：愚者初始仅1支箭，卡组已有 ${arrowShooterCount} 张射箭牌（${arrowShooterCards.slice(0, 3).join('、')}），但仅有 ${arrowSupportCount} 张松脱/回收牌！所有射箭牌共用单支箭矢，在缺乏松脱手段时抽到手中无法连续发射，需优先补充拔箭回收或转向防守流转。`,
    });
  }

  // 10. 愚者职业：已有射击卡但急需松脱/拔箭牌支持
  if (arrowShooterCount >= 1 && arrowSupportCount === 0 && !hasQuiver) {
    gaps.push({
      type: 'arrowSupportNeeded',
      severity: arrowShooterCount >= 2 ? 'high' : 'medium',
      description: `【急需箭矢回收】：卡组已有 ${arrowShooterCount} 张射箭牌，但尚无任何松脱回收卡（如召回/拧下），箭矢射出后难以回收，急需补充拔箭回收手段以实现顺畅循环！`,
    });
  }

  // 11. 防守饱和 / 输出稀释预警 (全牌组防守牌过多，继续堆叠会严重稀释抽牌与斩杀线)
  const isDefenseSaturated = profile.blockCount >= 8 || (profile.totalCards >= 14 && profile.blockCount >= 7);
  if (isDefenseSaturated) {
    gaps.push({
      type: 'defenseSaturation',
      severity: 'medium',
      description: `防守储备已充裕：全牌组已有 ${profile.blockCount} 张防御牌（含基础防御 ${profile.basicBlockCount} 张），继续抓取普通防御牌会稀释伤害与核心运转，建议优先确立终端输出、过牌或精简。`,
    });
  }

  return gaps;
}

export interface CardRecommendation {
  key: string;
  cardName: string;
  tier: string;
  communityWinRate?: number;
  recommendation: 'MUST_PICK' | 'HIGH' | 'SITUATIONAL' | 'CAUTION' | 'LOW_PRIORITY' | 'SKIP';
  reason: string;
  coverGaps: string[];
  scoreDelta: number;
}

/**
 * `staleCards` 由部署侧传入，读取热加载的屏蔽名单；省略时退回内置兜底表，
 * 让没有部署知识目录的调用方（纯函数测试、旧报告生成）保持原有行为。
 */
export interface AdvisorRecommendOptions {
  isBossReward?: boolean;
  staleCards?: Sts2StaleStatCardsStore;
}

export function evaluateCardRecommendation(
  card: Sts2CardState,
  profile: DeckProfile,
  gaps: DeckGap[],
  act: number = 1,
  floor: number = 1,
  options?: AdvisorRecommendOptions,
): CardRecommendation {
  const rec = evaluateCardRecommendationBase(card, profile, gaps, act, floor, options);
  const copies = profile.cardCopies?.[normalizeAdvisorKey(card.id, card.name)] ?? 0;
  if (!copies) return rec;
  const axes = getAdvisorData().axes[rec.key] ?? [];
  const base = card.type?.toLowerCase() === 'power' || axes.includes('POWER_TYPE') ? 36 : (parseCardCostNumber(card.cost) ?? 0) >= 2 ? 24 : 18;
  const penalty = copies * base + Math.max(0, copies - 1) * 6;
  return { ...rec, recommendation: rec.recommendation === 'MUST_PICK' ? 'HIGH' : rec.recommendation,
    scoreDelta: rec.scoreDelta - penalty,
    reason: `已有${copies}张同名牌，新增收益降权${penalty}分，仍按当前缺口和联动评估。${rec.reason}` };
}

function evaluateCardRecommendationBase(card: Sts2CardState, profile: DeckProfile, gaps: DeckGap[],
  act: number, floor: number, options?: AdvisorRecommendOptions): CardRecommendation {
  const data = getAdvisorData();
  const key = normalizeAdvisorKey(card.id, card.name);
  // 名单内改过牌面的卡：旧快照的胜率/评分/档位与升级收益都不再成立，一律按无统计处理。
  const staleStats = options?.staleCards
    ? options.staleCards.isStale(card.id, card.name)
    : isV0115StaleStatCard(card.id, card.name);
  const cardStats = staleStats ? undefined : data.cards[key];
  const upgStats = staleStats ? undefined : data.upgrades[key];
  const axes = data.axes[key] ?? [];
  const cardName = card.name || key;
  const isBossReward = options?.isBossReward ?? false;

  const hasDefenseGap = gaps.some(g => g.type === 'defense');
  const hasDefenseSaturation = gaps.some(g => g.type === 'defenseSaturation');
  const hasOffenseSaturation = gaps.some(g => g.type === 'offenseSaturation');
  const hasDrawGap = gaps.some(g => g.type === 'draw');
  const hasAoeGap = gaps.some(g => g.type === 'aoe');
  const hasScalingGap = gaps.some(g => g.type === 'scaling');
  const hasEnergyBottleneck = gaps.some(g => g.type === 'energyBottleneck');
  const hasThinningGap = gaps.some(g => g.type === 'deckThinning');

  let recommendation: CardRecommendation['recommendation'] = 'SITUATIONAL';
  let reason = '';
  const coverGaps: string[] = [];
  let scoreDelta = 0;

  // 0. 顶级核心爆发终端 (主宰 Dominate - S级稀有牌，力量成长与易伤斩杀终结核心)
  if (key === 'dominate' || card.name === '主宰') {
    coverGaps.push('scaling', 'earlyDamage');
    recommendation = 'MUST_PICK';
    scoreDelta += 32;
    reason = '★ 核心爆发与攻坚终端（主宰）：铁甲战士S级核心稀有牌！高额易伤与力量成长联动，大幅拔高单体斩杀线与精英/Boss攻坚爆发！';
    return {
      key,
      cardName,
      tier: 'S',
      communityWinRate: cardStats?.win ?? 65,
      recommendation,
      reason,
      coverGaps,
      scoreDelta,
    };
  }

  // 0.01. 愚者核心质变能力：箭袋 (Quiver - 增加箭矢槽位上限，彻底打破单箭物理瓶颈)
  if (isFoolQuiverCard(card)) {
    coverGaps.push('scaling');
    recommendation = 'MUST_PICK';
    scoreDelta += 34;
    reason = '★ 愚者核心质变能力（箭袋）：增加箭矢槽位上限！彻底打破初始单箭物理瓶颈，使多张射击牌可以连续打出并盘活射箭循环！';
    return {
      key, cardName, tier: 'S', communityWinRate: cardStats?.win ?? 65,
      recommendation, reason, coverGaps, scoreDelta,
    };
  }

  // 0.02. 愚者箭矢松脱/拔箭/回收支持牌 (召回 Recall / 拧下 Wrest / 连根拔起 Uproot / 搭箭 Nock 等)
  if (isFoolArrowSupportCard(card)) {
    if ((profile.arrowShooterCount ?? 0) >= 1) {
      coverGaps.push('draw');
      recommendation = 'MUST_PICK';
      scoreDelta += 26;
      reason = `★ 愚者箭矢循环核心（${cardName}）：拔出钉在敌人身上的箭矢并提供收益，使手中重新获得箭矢，彻底解决射箭卡手死结！`;
    } else {
      recommendation = 'SITUATIONAL';
      scoreDelta += 8;
      reason = `愚者箭矢回收组件（${cardName}）：当前卡组尚无射箭卡，可按后续射箭流构筑按需储备。`;
    }
    return {
      key, cardName, tier: cardStats?.tier || 'A', communityWinRate: cardStats?.win,
      recommendation, reason, coverGaps, scoreDelta,
    };
  }

  // 0.03. 愚者射箭牌精细化评估 (重点防范0费快速射击等劣质陷阱；积极抓取优质主力射箭牌)
  if (isFoolArrowShooterCard(card)) {
    const arrowShooterCount = profile.arrowShooterCount ?? 0;
    const qualityShooterCount = profile.qualityShooterCount ?? 0;
    const arrowSupportCount = profile.arrowSupportCount ?? 0;
    const arrowShooterCards = profile.arrowShooterCards ?? [];
    const hasQuiver = profile.hasQuiver ?? false;
    const isZeroCostShooter = parseCardCostNumber(card.cost) === 0;
    const isQualityShooter = isFoolQualityShooterCard(card);

    // 1. 0费射箭牌：不耗能量却受制于唯一物理箭矢。在单箭且无松脱手段时，极易产生同回合空放错觉并卡死手牌
    if (isZeroCostShooter && !hasQuiver && arrowSupportCount === 0 && arrowShooterCount >= 1) {
      recommendation = 'LOW_PRIORITY';
      scoreDelta -= 32;
      reason = `0费射击受单箭物理限制：打出仍需消耗箭矢，在缺乏松脱回收时无法同回合倾泻，且射出后手中无箭极易卡手，建议优先确立回收循环或防守。`;
      return {
        key, cardName, tier: 'D', communityWinRate: cardStats?.win ?? 25,
        recommendation, reason, coverGaps, scoreDelta,
      };
    }

    // 2. 拥有箭袋能力扩充箭槽：多张射击卡均可流畅打出
    if (hasQuiver) {
      if (qualityShooterCount >= 3) {
        recommendation = 'SITUATIONAL';
        scoreDelta += 2;
        reason = `已有${arrowShooterCount}张射箭牌，即便有箭袋槽位，射击输出也已充裕，适度兼顾防守与过牌。`;
      } else {
        recommendation = 'HIGH';
        scoreDelta += 18;
        reason = `★ 射箭输出组件（已有箭袋支撑）：卡组已有额外箭矢槽位，能够支撑多张射击卡连续打出。`;
      }
      return {
        key, cardName, tier: cardStats?.tier || 'A', communityWinRate: cardStats?.win,
        recommendation, reason, coverGaps, scoreDelta,
      };
    }

    // 3. 优质主力射击牌 (散雨射击、沉重射击、遮天蔽日、致命射击等)
    if (isQualityShooter) {
      if (qualityShooterCount === 0) {
        // 卡组当前仅有起手自带的愚蠢射击，强烈推荐抓取第1张优质射箭牌！
        coverGaps.push('earlyDamage');
        recommendation = 'HIGH';
        scoreDelta += 22;
        reason = `★ 愚者主力射箭输出（${cardName}）：高爆发优质射箭核心！当前卡组仅有起手《愚蠢射击》，积极抓取优质主力射箭牌确立核心斩杀线（后续搭配松脱牌或箭袋即可高效循环）。`;
        return {
          key, cardName, tier: cardStats?.tier || 'A', communityWinRate: cardStats?.win,
          recommendation, reason, coverGaps, scoreDelta,
        };
      }

      if (qualityShooterCount >= 1) {
        if (arrowSupportCount >= 1) {
          recommendation = 'HIGH';
          scoreDelta += 14;
          reason = `★ 优质射箭输出（已有回收支持）：卡组已有松脱回收牌支撑箭矢流转，可顺畅打出多张优质射击。`;
        } else if (arrowShooterCount >= 2) {
          recommendation = 'LOW_PRIORITY';
          scoreDelta -= 38;
          reason = `【箭矢严重过饱和】：愚者初始仅1支箭，卡组已有 ${arrowShooterCount} 张射箭牌（${arrowShooterCards.slice(0, 3).join('、')}），共用1支箭导致缺乏回收时无法射击，多抓会严重稀释卡组循环，建议优先维持卡组精炼或寻找松脱牌。`;
        } else {
          recommendation = 'SITUATIONAL';
          scoreDelta += 4;
          reason = `优质射箭组件（${cardName}）：卡组已有1张主力射击，当前缺乏松脱回收卡，可按构筑攻防缺口按需考虑，注意后续补充拔箭牌。`;
        }
        return {
          key, cardName, tier: cardStats?.tier || 'B', communityWinRate: cardStats?.win,
          recommendation, reason, coverGaps, scoreDelta,
        };
      }
    }

    // 常规射箭卡保底逻辑
    if (arrowShooterCount >= 3 && arrowSupportCount === 0) {
      recommendation = 'LOW_PRIORITY';
      scoreDelta -= 32;
      reason = `【箭矢严重过饱和】：卡组已有 ${arrowShooterCount} 张射箭牌且无松脱支持，抽到手中无箭发射，建议跳过以维持流转效率。`;
      return {
        key, cardName, tier: cardStats?.tier || 'D', communityWinRate: cardStats?.win,
        recommendation, reason, coverGaps, scoreDelta,
      };
    }

    recommendation = arrowShooterCount >= 2 && arrowSupportCount === 0 ? 'LOW_PRIORITY' : 'SITUATIONAL';
    scoreDelta += arrowShooterCount >= 2 && arrowSupportCount === 0 ? -20 : 0;
    reason = arrowShooterCount >= 2 && arrowSupportCount === 0
      ? `【箭矢饱和】：卡组已有 ${arrowShooterCount} 张射箭牌且缺乏松脱手段，谨慎抓取。`
      : `射箭组件（${cardName}）：可按攻防节奏按需补充。`;
    return {
      key, cardName, tier: cardStats?.tier || 'C', communityWinRate: cardStats?.win,
      recommendation, reason, coverGaps, scoreDelta,
    };
  }

  // 0.1. 格挡反伤终端 (势不可当 Juggernaut - 格挡转化为输出)
  if (key === 'juggernaut' || card.name === '势不可当') {
    coverGaps.push('scaling', 'defense');
    const hasBlockEngine = profile.blockCount >= 3 || hasDefenseGap || profile.qualityBlockCount >= 1;
    if (hasBlockEngine || hasScalingGap) {
      recommendation = 'MUST_PICK';
      scoreDelta += 30;
      reason = '★ 核心终端质变（势不可当）：防战与格挡反伤流绝对核心！获得格挡即对随机敌人造成伤害，将防御转化为稳定巨额输出，攻防一体终结长盘！';
    } else {
      recommendation = 'HIGH';
      scoreDelta += 22;
      reason = '★ 强力质变能力（势不可当）：格挡反伤终端能力，为后续防守卡牌提供极大伤害转化收益。';
    }
    return {
      key,
      cardName,
      tier: 'S',
      communityWinRate: cardStats?.win ?? 62,
      recommendation,
      reason,
      coverGaps,
      scoreDelta,
    };
  }

  if (key === 'barricade' || card.name === '壁垒') {
    coverGaps.push('defense', 'scaling');
    recommendation = profile.blockCount >= 3 ? 'MUST_PICK' : 'HIGH';
    scoreDelta += profile.blockCount >= 3 ? 30 : 22;
    reason = '★ 核心防守质变（壁垒）：格挡不再在回合开始时消失，防战超长线作战绝对支柱！';
    return {
      key, cardName, tier: 'S', communityWinRate: cardStats?.win ?? 60, recommendation, reason, coverGaps, scoreDelta,
    };
  }

  // 1. 战内定向消耗与精简组件 (坚毅 True Grit - 兼顾格挡与战内定向烧牌提纯)
  if (key === 'truegrit' || key === 'true_grit' || card.name === '坚毅') {
    const existingTrueGritCount = profile.exhaustCards.filter(c => /坚毅|truegrit|true_grit/i.test(c)).length;
    if (existingTrueGritCount >= 2) {
      recommendation = 'LOW_PRIORITY';
      scoreDelta -= 15;
      reason = '卡组已有2张坚毅，定向消耗与防守组件已充裕，建议避免重复堆叠以维持流转效率。';
    } else if (existingTrueGritCount === 1 && profile.totalCards <= 20) {
      recommendation = 'SITUATIONAL';
      scoreDelta += 6;
      reason = '卡组已有1张坚毅，当前规模暂不急需第2张，按需补充。';
    } else if (hasDefenseGap || hasThinningGap || profile.curseCount > 0) {
      coverGaps.push('defense', 'deckThinning');
      recommendation = 'HIGH';
      scoreDelta += 20;
      reason = `优质按需组件（坚毅）：兼顾实用格挡与战内定向精简！弥补防守缺口并可在战内定向消耗劣质基础打击/防御或诅咒提纯卡组（按需抓取，不盲目跳过）。`;
    } else {
      recommendation = 'SITUATIONAL';
      scoreDelta += 10;
      reason = '战内精简与防守组件（坚毅）：兼顾基础防御与战内定向消耗，可根据卡组实际循环与防守需求按需选择。';
    }
    return {
      key,
      cardName,
      tier: cardStats?.tier || upgStats?.upg_tier || 'B',
      communityWinRate: cardStats?.win,
      recommendation,
      reason,
      coverGaps,
      scoreDelta,
    };
  }

  // 2. 伪加费与节奏引擎 (破灭 Havoc - 偷打抽牌堆顶部大牌并消耗)
  if (key === 'havoc' || card.name === '破灭') {
    if (hasEnergyBottleneck || profile.highCostCardCount >= 2) {
      coverGaps.push('energyBottleneck', 'deckThinning');
      recommendation = 'HIGH';
      scoreDelta += 28;
      reason = `★ 伪加费与节奏引擎：当前卡组有 ${profile.highCostCardCount} 张 2+ 费大牌（${profile.highCostCards.slice(0, 3).join('、')}），破灭以低费偷打抽牌堆顶部大牌（能力牌打出后本就不进弃牌堆、不会被消耗烧没，翻出高费能力属于无损省费启动），既能突破3费瓶颈抢节奏，又能战内精简卡组！`;
    } else if (hasThinningGap || profile.basicCardCount >= 4) {
      coverGaps.push('deckThinning');
      recommendation = 'HIGH';
      scoreDelta += 18;
      reason = '优质战内精简牌：打出抽牌堆顶部的卡牌并将其消耗，加速卡组循环并提纯废牌。';
    } else {
      recommendation = 'SITUATIONAL';
      scoreDelta += 6;
      reason = '战内精简与节奏组件，根据卡组费用曲线按需选择';
    }
    return {
      key,
      cardName,
      tier: cardStats?.tier || 'C',
      communityWinRate: cardStats?.win,
      recommendation,
      reason,
      coverGaps,
      scoreDelta,
    };
  }

  // 3. 批量防守消耗精简 (重振精神 Second Wind) 与 定向过牌消耗精简 (燃烧契约 Burning Pact)
  if (key === 'secondwind' || key === 'second_wind' || card.name === '重振精神') {
    coverGaps.push('defense', 'deckThinning');
    recommendation = 'HIGH';
    scoreDelta += 26;
    reason = '★ 爆发防守+批量精简：一键消耗手牌中所有非攻击牌（清除基础防御/诅咒/状态），提供巨额格挡，防守与战内精简双修核心！';
    return {
      key, cardName, tier: cardStats?.tier || 'B', communityWinRate: cardStats?.win, recommendation, reason, coverGaps, scoreDelta,
    };
  }
  if (key === 'burningpact' || key === 'burning_pact' || card.name === '燃烧契约') {
    coverGaps.push('draw', 'deckThinning');
    recommendation = 'HIGH';
    scoreDelta += 26;
    reason = '★ 顶级过牌+定向精简：定向消耗手牌任意1张废牌/诅咒并补充手牌，完美解决过牌与战内精简双重缺口！';
    return {
      key, cardName, tier: cardStats?.tier || 'B', communityWinRate: cardStats?.win, recommendation, reason, coverGaps, scoreDelta,
    };
  }

  if (key === 'stoke') {
    const hasFuel = profile.basicCardCount >= 4 || profile.curseCount > 0;
    const hasExhaustPayoff = profile.exhaustPayoffCount > 0;
    const hasEnergy = profile.energyProducerCount > 0;
    const hasDrawSupport = profile.drawCount >= 2;
    const upgraded = card.is_upgraded === true || (card.upgrades ?? 0) > 0 || cardName.endsWith('+');
    coverGaps.push('scaling');
    if (hasFuel) coverGaps.push('deckThinning');
    recommendation = cardStats?.tier === 'S' ? 'MUST_PICK' : 'HIGH';
    scoreDelta += 26 + (hasFuel ? 12 : 0) + (hasExhaustPayoff ? 12 : 0)
      + (hasEnergy ? 6 : 0) + (hasDrawSupport ? 6 : 0) + (upgraded ? 6 : 0);
    const support = [
      ...(hasFuel ? ['基础牌或诅咒较多，置换闲置手牌并减少后续循环中的废牌'] : []),
      ...(hasExhaustPayoff ? ['已有消耗收益组件，可把整手消耗转化为联动收益'] : []),
      ...(hasEnergy ? ['已有产费支持，更容易利用生成牌'] : []),
      ...(hasDrawSupport ? ['已有过牌支持，能补充可置换的手牌'] : []),
    ].join('；');
    reason = `★ 卡牌生成与消耗成长核心${cardStats ? `（顾问库综合评分${cardStats.score}/100）` : ''}：消耗所有手牌，每消耗一张就生成一张随机牌加入手牌。升级后生成升级随机牌，收益覆盖每张生成牌。${support ? `${support}。` : ''}首张应优先评估，不能只因随机性就降为低优先；先考虑保护要打出的关键牌及剩余费用。它不提供能量，也不是从抽牌堆抽牌；重复抓取仍需比较边际收益。`;
    return { key, cardName, tier: cardStats?.tier ?? 'A', communityWinRate: cardStats?.win,
      recommendation, reason, coverGaps, scoreDelta };
  }

  if (cardStats?.tier === 'S' && cardStats.score >= 90 && axes.includes('CARD_GEN') && axes.includes('SCALING')) {
    const mechanics = [
      ...(axes.includes('CARD_GEN') ? ['卡牌生成'] : []),
      ...(axes.includes('SCALING') ? ['成长'] : []),
      ...(axes.includes('EXHAUST_PRODUCER') ? ['消耗联动'] : []),
      ...(axes.includes('RANDOM') ? ['随机效果'] : []),
    ].join('、');
    coverGaps.push('scaling');
    recommendation = 'MUST_PICK';
    scoreDelta += 26;
    reason = `★ S档高价值成长核心（顾问库综合评分${cardStats.score}/100）：机制标签显示其具备${mechanics}，不是普通过渡牌，拥有高上限与构筑价值，应列为最高优先级。`;
    return {
      key,
      cardName,
      tier: cardStats.tier,
      communityWinRate: cardStats.win,
      recommendation,
      reason,
      coverGaps,
      scoreDelta,
    };
  }

  // 4. 防守缺口弥补与防守过饱和判定
  const isBlockCard = key === 'defend' || axes.includes('BLOCK') || axes.includes('BLOCK_SCALING') || axes.includes('BLOCK_PAYOFF') || key === 'colossus'
    || Boolean(card.name && /防|壁|障|盾|甲/.test(card.name));
  if (hasDefenseSaturation && isBlockCard && cardStats?.tier !== 'S' && upgStats?.upg_tier !== 'S' && key !== 'colossus') {
    recommendation = 'LOW_PRIORITY';
    scoreDelta -= 15;
    reason = `防守端已充裕：全牌组已有 ${profile.blockCount} 张防御牌，继续抓取普通防御牌会稀释伤害与核心运转，建议优先确立输出或精简。`;
    return {
      key,
      cardName,
      tier: cardStats?.tier || 'C',
      communityWinRate: cardStats?.win,
      recommendation,
      reason,
      coverGaps,
      scoreDelta,
    };
  }

  if (hasDefenseGap && isBlockCard) {
    coverGaps.push('defense');
    const isTopTier = upgStats?.upg_tier === 'S' || cardStats?.tier === 'S' || cardStats?.tier === 'A' || key === 'colossus';
    if (isTopTier) {
      recommendation = 'MUST_PICK';
      scoreDelta += 35;
      const upgWin = upgStats?.upg_win ? `${upgStats.upg_win}%` : '59.6%';
      const tier = upgStats?.upg_tier || 'S';
      reason = `★ 必拿：填补当前急迫的防守缺口（当前仅${profile.blockCount}张防牌）；社区升级胜率高达${upgWin} (${tier}档质变)`;
    } else {
      if (profile.totalCards >= 14 && axes.includes('ATTACK_TYPE') && !isTopTier) {
        recommendation = 'SITUATIONAL';
        scoreDelta += 6;
        reason = `按需：提供微量格挡（当前仅${profile.blockCount}张防牌），但数值偏低不足以作为主力防御`;
      } else {
        recommendation = 'HIGH';
        scoreDelta += 22;
        reason = `高优先级：有效补充防守缺口（当前仅${profile.blockCount}张防牌）`;
      }
    }
    return {
      key,
      cardName,
      tier: cardStats?.tier || upgStats?.upg_tier || 'B',
      communityWinRate: cardStats?.win,
      recommendation,
      reason,
      coverGaps,
      scoreDelta,
    };
  }

  // 4.4. 优质单体爆发 (御血术 Hemokinesis - 自残扣血在Boss战后完全被跨幕回血抵消)
  if ((key === 'hemokinesis' || card.name === '御血术') && isBossReward) {
    coverGaps.push('earlyDamage');
    recommendation = 'HIGH';
    scoreDelta += 22;
    reason = '★ 优质单体爆发（御血术）：Boss战后跨幕将恢复大量生命值，自残扣血代价被完全抵消，提供极高单卡数值爆发！';
    return {
      key, cardName, tier: 'A', communityWinRate: cardStats?.win ?? 60, recommendation, reason, coverGaps, scoreDelta,
    };
  }

  // 4.5. 顶级启动与爆发神卡 (祭品 Offering - 0费+2能量+大量过牌，自残扣血在Boss战后完全被跨幕回血抵消)
  if (key === 'offering' || card.name === '祭品') {
    coverGaps.push('energy', 'draw');
    recommendation = 'MUST_PICK';
    scoreDelta += 35;
    reason = isBossReward
      ? '★ 顶级神卡（祭品）：0费提供2点能量与超强过牌！Boss战后跨幕将恢复大量生命值，自残掉血代价完全被跨幕回血抵消，最强爆发启动核心！'
      : '★ 顶级神卡（祭品）：0费提供2点能量与超强过牌，神级爆发启动核心！';
    return {
      key, cardName, tier: 'S', communityWinRate: cardStats?.win ?? 65, recommendation, reason, coverGaps, scoreDelta,
    };
  }

  // 5. 纯产费与费用支持判定
  const isPureEnergyProducer = axes.includes('ENERGY_PRODUCER') && key !== 'offering';
  if (isPureEnergyProducer) {
    if (isBossReward) {
      // Boss 战后跨幕阶段生命值解耦：进入下一幕恢复大量生命值，绝对不因残血拒绝放血/自残
      if (hasEnergyBottleneck || profile.highCostCardCount >= 2) {
        coverGaps.push('energy');
        recommendation = 'HIGH';
        scoreDelta += 24;
        reason = '★ 优质产费引擎：Boss战后跨幕将恢复大量生命值，无需顾虑自残扣血！卡组有高费大牌，放血提供0费启动2点能量，打破费用瓶颈！';
      } else {
        recommendation = 'SITUATIONAL';
        scoreDelta += 12;
        reason = '产费引擎：Boss战后跨幕将恢复大量生命值，无需顾虑残血；为后续高费组件或多卡打出提供能量储备';
      }
      return {
        key, cardName, tier: cardStats?.tier || 'B', communityWinRate: cardStats?.win, recommendation, reason, coverGaps, scoreDelta,
      };
    }

    if (profile.highCostCardCount >= 2) {
      coverGaps.push('energy');
      recommendation = 'HIGH';
      scoreDelta += 18;
      reason = '解决费用短缺：当前卡组有高费大牌，放血/产费可快速提供能量支撑高费大牌打出';
      return {
        key, cardName, tier: cardStats?.tier || 'B', communityWinRate: cardStats?.win, recommendation, reason, coverGaps, scoreDelta,
      };
    }

    if (key === 'bloodletting' && profile.drawCount === 0 && profile.highCostCardCount === 0 && profile.totalCards <= 12) {
      recommendation = 'CAUTION';
      scoreDelta -= 20;
      const baseWin = upgStats?.base_win ? `${upgStats.base_win}%` : (cardStats?.win ? `${cardStats.win}%` : '37.5%');
      const baseTier = upgStats?.base_tier || cardStats?.tier || 'F';
      reason = `慎选：当前卡组0过牌且无高费大牌，放血极易手牌空转自残卡手，社区未升级胜率仅${baseWin} (${baseTier}档)，需过牌支持`;
      return {
        key, cardName, tier: cardStats?.tier || 'C', communityWinRate: cardStats?.win, recommendation, reason, coverGaps, scoreDelta,
      };
    }
  }

  // 6. 输出端饱和 / 防守稀释判定 (输出端充足或检测到饱和时，优先触发输出端已充足判定)
  const isAttackCard = axes.includes('ATTACK_TYPE') || axes.includes('DAMAGE') || key === 'anger' || card.type?.toLowerCase() === 'attack';
  const isMediocreAttack = ['anger', 'carnage', 'twinstrike', 'ironwave'].includes(key)
    || Boolean(card.name && /愤怒|残杀|双重打击|铁斩波/.test(card.name));
  const isTransitionAttack = ['uppercut', 'pommelstrike', 'hemokinesis', 'whirlwind', 'bludgeon', 'cleave', 'clothesline'].includes(key)
    || Boolean(card.name && /上勾拳|剑柄打击|御血术|旋风斩|重锤|顺劈斩|金钟罩/.test(card.name));
  const hasScalingOrSynergyAxis = axes.some(axis => axis === 'SCALING' || axis === 'MULTI_HIT_SCALING'
    || axis.endsWith('_CONSUMER') || axis.endsWith('_AMPLIFIER') || axis.endsWith('_PAYOFF'));
  const isPlainAttack = isAttackCard && !axes.includes('AOE_DAMAGE') && !axes.includes('DRAW') && !hasScalingOrSynergyAxis;

  if (axes.includes('EXHAUST_CONSUMER') && profile.exhaustCardCount > 0) {
    coverGaps.push('scaling');
    const hasExhaustSupport = profile.exhaustCardCount >= 2;
    recommendation = hasExhaustSupport ? 'HIGH' : 'SITUATIONAL';
    scoreDelta += hasExhaustSupport ? 18 : 8;
    reason = `消耗联动成长牌：当前卡组已有 ${profile.exhaustCardCount} 张战内消耗组件，应结合实战触发次数评估成长，不能按普通过渡攻击封顶。`;
    return {
      key, cardName, tier: cardStats?.tier || 'B', communityWinRate: cardStats?.win, recommendation, reason, coverGaps, scoreDelta,
    };
  }

  if (hasOffenseSaturation && (isPlainAttack || isMediocreAttack)) {
    recommendation = 'LOW_PRIORITY';
    scoreDelta -= 18;
    const win = cardStats?.win ? `${cardStats.win}%` : '22%';
    const tier = cardStats?.tier || 'D';
    reason = `优先级低：输出端已充足（${profile.attackCount}张攻击，含${profile.qualityAttackCount}张优质攻击），继续抓取基础直伤会严重稀释防御循环（社区胜率仅${win} ${tier}档)`;
    return {
      key,
      cardName,
      tier: cardStats?.tier || 'D',
      communityWinRate: cardStats?.win,
      recommendation,
      reason,
      coverGaps,
      scoreDelta,
    };
  }

  // 7. 区分攻击牌层次：平庸打工攻击 (愤怒/双重打击/铁斩波) vs 优质过渡攻击 (上勾拳/剑柄/御血术/旋风斩/重锤)
  if (isMediocreAttack) {
    if (act === 1 && floor <= 6 && profile.qualityAttackCount < 2) {
      coverGaps.push('earlyDamage');
      recommendation = 'HIGH';
      scoreDelta += 20;
      reason = `★ 第1幕攻坚直伤：补充前中期急需的单体爆发（当前优质攻击仅${profile.qualityAttackCount}张），为第1幕精英战提供稳定击杀线（此类打工牌上限仅限1张）`;
    } else {
      recommendation = 'LOW_PRIORITY';
      scoreDelta -= 15;
      reason = '基础打工攻击牌：单卡数值较为基础且缺乏后期长盘成长，卡组基础伤害成型后需权衡流转效率，避免无必要稀释。';
    }
    return {
      key, cardName, tier: cardStats?.tier || 'D', communityWinRate: cardStats?.win, recommendation, reason, coverGaps, scoreDelta,
    };
  }

  if (isTransitionAttack) {
    if (act === 1 && profile.qualityAttackCount < 3) {
      coverGaps.push('earlyDamage');
      recommendation = 'HIGH';
      scoreDelta += 20;
      reason = `★ 优质过渡攻击：第1幕攻坚利器（提供易伤/过牌/高爆发/AOE，当前已有${profile.qualityAttackCount}张优质攻击），在第1幕按需抓取2~3张保障精英与Boss斩杀线！`;
    } else if (profile.qualityAttackCount >= 3 || act >= 2) {
      recommendation = 'LOW_PRIORITY';
      scoreDelta -= 16;
      reason = '过渡攻击已饱和：上勾拳/剑柄/御血术/旋风斩等为前期过渡牌，到中后期缺乏成长性已严重贬值；当前卡组已有足够过渡伤害，应转向运转消耗或核心终结。';
    } else {
      recommendation = 'SITUATIONAL';
      scoreDelta += 4;
      reason = '过渡攻击组件，根据卡组直伤需求按需抓取';
    }
    return {
      key, cardName, tier: cardStats?.tier || 'B', communityWinRate: cardStats?.win, recommendation, reason, coverGaps, scoreDelta,
    };
  }

  // 8. AOE 群体伤害弥补判定
  if (hasAoeGap && axes.includes('AOE_DAMAGE')) {
    coverGaps.push('aoe');
    recommendation = 'HIGH';
    scoreDelta += 24;
    reason = '弥补卡组缺乏的群体清场能力，应对多目标怪群';
    return {
      key,
      cardName,
      tier: cardStats?.tier || 'A',
      communityWinRate: cardStats?.win,
      recommendation,
      reason,
      coverGaps,
      scoreDelta,
    };
  }

  // 9. 过牌缺口弥补判定
  if (hasDrawGap && (axes.includes('DRAW') || axes.includes('DRAW_CYCLE'))) {
    coverGaps.push('draw');
    recommendation = 'HIGH';
    scoreDelta += 20;
    reason = '提供卡组急需的过牌运转循环，加速核心牌抽取';
    return {
      key,
      cardName,
      tier: cardStats?.tier || 'A',
      communityWinRate: cardStats?.win,
      recommendation,
      reason,
      coverGaps,
      scoreDelta,
    };
  }

  // 10. 成长性缺口弥补判定
  if (hasScalingGap && (axes.includes('SCALING') || axes.includes('STRENGTH_PRODUCER') || axes.includes('POISON_PRODUCER'))) {
    coverGaps.push('scaling');
    recommendation = 'HIGH';
    scoreDelta += 20;
    reason = '提供攻坚长盘战斗的成长性，增强Boss战终结能力';
    return {
      key,
      cardName,
      tier: cardStats?.tier || 'A',
      communityWinRate: cardStats?.win,
      recommendation,
      reason,
      coverGaps,
      scoreDelta,
    };
  }

  // 11. 社区基准分梯队判断
  if (cardStats) {
    if (cardStats.tier === 'S') {
      recommendation = 'MUST_PICK';
      scoreDelta += 26;
      reason = `社区S档顶级神卡（胜率${cardStats.win}%），高抓位优质组件`;
    } else if (cardStats.tier === 'A') {
      recommendation = 'HIGH';
      scoreDelta += 14;
      reason = `社区A档强力卡牌（胜率${cardStats.win}%），质量优异`;
    } else if (cardStats.tier === 'D' || cardStats.tier === 'F') {
      recommendation = 'LOW_PRIORITY';
      scoreDelta -= 12;
      reason = `社区${cardStats.tier}档偏弱卡牌（胜率${cardStats.win}%），非特定构筑不建议抓取`;
    } else {
      recommendation = 'SITUATIONAL';
      reason = `社区${cardStats.tier}档整体表现（胜率${cardStats.win}%），档位不代表卡牌机制定位，结合当前构筑判断`;
    }
  } else {
    recommendation = 'SITUATIONAL';
    reason = '常规功能牌，根据当前流派选择';
  }

  return {
    key,
    cardName,
    tier: cardStats?.tier || 'B',
    communityWinRate: cardStats?.win,
    recommendation,
    reason,
    coverGaps,
    scoreDelta,
  };
}

export interface Sts2AdvisorReport {
  act: number;
  floor: number;
  deckProfile: DeckProfile;
  gaps: DeckGap[];
  recommendations: Array<{
    candidateIndex: number;
    cardName: string;
    tier: string;
    recommendation: 'MUST_PICK' | 'HIGH' | 'SITUATIONAL' | 'CAUTION' | 'LOW_PRIORITY' | 'SKIP';
    reason: string;
    coverGaps: string[];
    scoreDelta: number;
  }>;
  summary: string;
}

export function generateSts2AdvisorReport(
  state: Sts2GameState,
  candidates: Sts2ChoiceCandidate[],
  staleCards?: Sts2StaleStatCardsStore,
): Sts2AdvisorReport {
  const act = getSts2Act(state);
  const floor = getSts2Floor(state);
  const isBossReward = isSts2BossReward(state);
  const deck = state.player?.deck ?? [];
  const profile = createDeckProfile(deck);
  const gaps = detectDeckGaps(profile, act, floor);
  const cards = state.card_reward?.cards ?? [];

  const recommendations: Sts2AdvisorReport['recommendations'] = [];

  for (const candidate of candidates) {
    if (candidate.index === -1) {
      const allMediocre = cards.every(c => {
        const r = evaluateCardRecommendation(c, profile, gaps, act, floor, { isBossReward, staleCards });
        return r.recommendation !== 'MUST_PICK' && r.recommendation !== 'HIGH';
      });
      const isEarlyAct1 = act === 1 && floor <= 6;
      const shouldStronglySkip = allMediocre && ((!isEarlyAct1 && profile.totalCards >= 14) || profile.totalCards >= 18);
      recommendations.push({
        candidateIndex: -1,
        cardName: '跳过卡牌',
        tier: 'N/A',
        recommendation: shouldStronglySkip ? 'MUST_PICK' : 'SKIP',
        reason: shouldStronglySkip
          ? `★ 建议跳过：候选均非质变牌（当前卡组${profile.totalCards}张）；果断跳过以维持卡组精炼与核心启动！`
          : (isEarlyAct1
            ? '跳过卡牌奖励：若无合适攻防过渡牌可跳过，但前期注意保持足够战力'
            : '跳过卡牌奖励，维持卡组精炼与核心循环'),
        coverGaps: [],
        scoreDelta: 0,
      });
      continue;
    }

    const card = cards.find((c, idx) => (c.index ?? idx) === candidate.index);
    if (!card) continue;

    const rec = evaluateCardRecommendation(card, profile, gaps, act, floor, { isBossReward, staleCards });
    recommendations.push({
      candidateIndex: candidate.index,
      cardName: rec.cardName,
      tier: rec.tier,
      recommendation: rec.recommendation,
      reason: rec.reason,
      coverGaps: rec.coverGaps,
      scoreDelta: rec.scoreDelta,
    });
  }

  const gapLabels = gaps.map(g => {
    switch (g.type) {
      case 'defense': return '缺防守';
      case 'draw': return '缺过牌';
      case 'aoe': return '缺AOE';
      case 'scaling': return '缺成长';
      case 'earlyDamage': return '缺前期直伤';
      case 'energyBottleneck': return '卡费用瓶颈';
      case 'deckThinning': return '待战内精简';
      case 'offenseSaturation': return '输出饱和';
      case 'arrowSaturation': return '⚠️箭矢严重饱和';
      case 'arrowSupportNeeded': return '急需箭矢回收';
      default: return g.type;
    }
  }).join('、') || '攻防均衡';

  const highlights = recommendations
    .filter(r => r.candidateIndex !== -1)
    .map(r => `${r.cardName}(${r.recommendation === 'MUST_PICK' ? '★必拿' : r.recommendation === 'CAUTION' ? '慎选' : r.recommendation === 'HIGH' ? '高优先' : r.recommendation === 'LOW_PRIORITY' ? '低优先' : r.recommendation})`)
    .join('；');

  const bossTag = isBossReward ? ' (★Boss跨幕回血阶段)' : '';
  const arrowShooterCount = profile.arrowShooterCount ?? 0;
  const arrowSupportCount = profile.arrowSupportCount ?? 0;
  const arrowInfo = (arrowShooterCount > 0 || arrowSupportCount > 0 || profile.hasQuiver)
    ? ` 箭矢: 射击${arrowShooterCount}张/回收${arrowSupportCount}张${profile.hasQuiver ? '[有箭袋]' : ''}。`
    : '';
  const summary = `卡组${profile.totalCards}张(${profile.attackCount}攻[${profile.qualityAttackCount}优质]/${profile.blockCount}防/${profile.drawCount}抽/${profile.aoeCount}AOE)。${arrowInfo}费用支持：产费牌 ${profile.energyProducerCount} 张，能量相关牌 ${profile.energyCount} 张。当前缺口：${gapLabels}。参谋简评：${highlights || '无特殊'}${bossTag}`;

  return {
    act,
    floor,
    deckProfile: profile,
    gaps,
    recommendations,
    summary,
  };
}
