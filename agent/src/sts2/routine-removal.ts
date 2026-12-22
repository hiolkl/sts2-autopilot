/**
 * STS2 固定事件必选项与永久删牌优先级判定：
 * 1. 三层审判事件（TRIAL）初始页拒绝即暴毙，直接固定选接受；
 * 2. 永久删牌按「负面诅咒 > 占位诅咒 > 基础打击 > 基础防御 > 低影响诅咒」直通，
 *    均不足以覆盖所需张数或属暂扣返还时回落模型思考。
 */
import { normalizeSts2CardId } from './state-utils.ts';
import type { Sts2CardState, Sts2EventOption, Sts2GameState } from './types.ts';

export interface Sts2RemovalClassification {
  tier: 1 | 2 | 3 | 4 | 5;
  subRank: number;
  label: string;
}

const ETERNAL_CURSE_IDS = new Set([
  'ASCENDERS_BANE',
  'BAD_LUCK',
  'CURSE_OF_THE_BELL',
  'ENTHRALLED',
  'FOLLY',
  'GREED',
]);

const ETERNAL_CURSE_NAMES = new Set([
  '进阶之灾',
  '霉运',
  '铃铛的诅咒',
  '执迷',
  '愚行',
  '贪婪',
]);

/** 判断卡牌是否带有「永恒」或不可移除特性，避免删牌/变牌选中不可移除目标。 */
export function isSts2EternalCard(
  card: Pick<Sts2CardState, 'id' | 'name' | 'description' | 'keywords'>,
): boolean {
  const id = normalizeSts2CardId(card.id);
  const baseName = String(card.name ?? '').replace(/\++$/u, '').trim();
  if (ETERNAL_CURSE_IDS.has(id) || ETERNAL_CURSE_NAMES.has(baseName)) {
    return true;
  }
  if (Array.isArray(card.keywords) && card.keywords.some(kw => /eternal|永恒/iu.test(String(kw ?? '')))) {
    return true;
  }
  const desc = String(card.description ?? '');
  return /永恒|无法从你的牌组中移除/u.test(desc);
}

const NEGATIVE_CURSE_ORDER: Readonly<Record<string, number>> = {
  NORMALITY: 0,
  REGRET: 1,
  DECAY: 2,
  DOUBT: 3,
  SHAME: 4,
  DEBT: 5,
};

const NEGATIVE_CURSE_NAME_ORDER: Readonly<Record<string, number>> = {
  凡庸: 0,
  悔恨: 1,
  腐朽: 2,
  疑虑: 3,
  羞耻: 4,
  债务: 5,
};

const PASSIVE_CURSE_ORDER: Readonly<Record<string, number>> = {
  WRITHE: 0,
  INJURY: 1,
};

const PASSIVE_CURSE_NAME_ORDER: Readonly<Record<string, number>> = {
  苦恼: 0,
  受伤: 1,
};

const BENIGN_CURSE_ORDER: Readonly<Record<string, number>> = {
  POOR_SLEEP: 0,
  SPORE_MIND: 1,
  CLUMSY: 2,
  GUILTY: 3,
};

const BENIGN_CURSE_NAME_ORDER: Readonly<Record<string, number>> = {
  睡眠不佳: 0,
  孢子心灵: 1,
  笨拙: 2,
  愧疚: 3,
};

const NEGATIVE_CURSE_DESC_RE = /失去.*生命|受到.*伤害|虚弱|脆弱|易伤|失去.*金币|不能打出超过|必须优先打出/u;
const BENIGN_CURSE_DESC_RE = /虚无|消耗|战斗后从你的牌组中移除/u;
const BASIC_STRIKE_ID_RE = /^STRIKE(?:_(?:IRONCLAD|SILENT|DEFECT|NECROBINDER|REGENT|FOOL|DEPRIVED|WATCHER|RED|GREEN|BLUE|PURPLE))?$/u;
const BASIC_DEFEND_ID_RE = /^DEFEND(?:_(?:IRONCLAD|SILENT|DEFECT|NECROBINDER|REGENT|FOOL|DEPRIVED|WATCHER|RED|GREEN|BLUE|PURPLE))?$/u;

/** 对可删除卡牌进行固定 5 档优先级归类；不属于这 5 类或带有永恒/不可移除标记时返回 null。 */
export function classifySts2RemovalCard(card: Sts2CardState): Sts2RemovalClassification | null {
  if (card.is_removable === false || isSts2EternalCard(card)) {
    return null;
  }
  const id = normalizeSts2CardId(card.id);
  const baseName = String(card.name ?? '').replace(/\++$/u, '').trim();
  const desc = String(card.description ?? '');
  const typeLower = String(card.type ?? '').toLowerCase();
  const rarityLower = String(card.rarity ?? '').toLowerCase();
  const isCurse = typeLower === 'curse' || rarityLower === 'curse';

  // 第 1 档：带负面效果的诅咒
  if (id in NEGATIVE_CURSE_ORDER) {
    return { tier: 1, subRank: NEGATIVE_CURSE_ORDER[id], label: '负面诅咒' };
  }
  if (baseName in NEGATIVE_CURSE_NAME_ORDER) {
    return { tier: 1, subRank: NEGATIVE_CURSE_NAME_ORDER[baseName], label: '负面诅咒' };
  }

  // 第 5 档：几乎无影响的诅咒（虚无/消耗/限时自动移除）——优先于未知诅咒判断以免误归入第 2 档
  if (id in BENIGN_CURSE_ORDER) {
    return { tier: 5, subRank: BENIGN_CURSE_ORDER[id], label: '低影响诅咒' };
  }
  if (baseName in BENIGN_CURSE_NAME_ORDER) {
    return { tier: 5, subRank: BENIGN_CURSE_NAME_ORDER[baseName], label: '低影响诅咒' };
  }

  // 第 2 档：无负面效果只占抽牌位的诅咒
  if (id in PASSIVE_CURSE_ORDER) {
    return { tier: 2, subRank: PASSIVE_CURSE_ORDER[id], label: '占位诅咒' };
  }
  if (baseName in PASSIVE_CURSE_NAME_ORDER) {
    return { tier: 2, subRank: PASSIVE_CURSE_NAME_ORDER[baseName], label: '占位诅咒' };
  }

  // 未知诅咒按牌面描述兜底归类
  if (isCurse) {
    if (NEGATIVE_CURSE_DESC_RE.test(desc)) {
      return { tier: 1, subRank: 8, label: '负面诅咒' };
    }
    if (BENIGN_CURSE_DESC_RE.test(desc)) {
      return { tier: 5, subRank: 5, label: '低影响诅咒' };
    }
    return { tier: 2, subRank: 4, label: '占位诅咒' };
  }

  // 第 3 档：基础牌打击
  if (BASIC_STRIKE_ID_RE.test(id) || baseName === '打击' || (rarityLower === 'basic' && /strike/iu.test(id))) {
    return { tier: 3, subRank: 0, label: '基础打击' };
  }

  // 第 4 档：基础牌防御
  if (BASIC_DEFEND_ID_RE.test(id) || baseName === '防御' || (rarityLower === 'basic' && /defend/iu.test(id))) {
    return { tier: 4, subRank: 0, label: '基础防御' };
  }

  return null;
}

/** 按固定 5 档优先级挑选永久删牌目标；非永久移除或 5 档数量不足必删数时返回 null 交由模型思考。 */
export function pickDeterministicSts2RemovalIndexes(input: {
  cards: readonly Sts2CardState[];
  candidateIndexes: readonly number[];
  selectedCount: number;
  minCards?: number;
  maxCards?: number;
  prompt?: string;
}): { indexes: number[]; reason: string } | null {
  if (/暂扣|返还|归还|寄存|借走|还给你/u.test(input.prompt ?? '')) {
    return null;
  }

  const remainingMax = Number.isSafeInteger(input.maxCards) && input.maxCards! > 0
    ? Math.max(0, input.maxCards! - input.selectedCount)
    : 1;
  const remainingMin = Number.isSafeInteger(input.minCards) && input.minCards! >= 0
    ? Math.max(0, input.minCards! - input.selectedCount)
    : 1;
  if (remainingMax <= 0) return null;

  const ranked = input.candidateIndexes
    .flatMap((index) => {
      const card = input.cards[index];
      if (!card) return [];
      const cls = classifySts2RemovalCard(card);
      if (!cls) return [];
      const hasEnchant = Number((card.enchantments?.length ?? 0) > 0);
      const isUpgraded = Number(
        card.is_upgraded === true || (card.upgrades ?? 0) > 0 || String(card.name ?? '').endsWith('+'),
      );
      return [{ index, card, cls, hasEnchant, isUpgraded }];
    })
    .sort((a, b) =>
      a.cls.tier - b.cls.tier
      || a.cls.subRank - b.cls.subRank
      || a.hasEnchant - b.hasEnchant
      || a.isUpgraded - b.isUpgraded
      || a.index - b.index,
    );

  if (ranked.length < Math.max(1, remainingMin)) {
    return null;
  }

  const takeCount = Math.min(remainingMax, ranked.length);
  const picked = ranked.slice(0, takeCount);
  const indexes = picked.map(item => item.index);
  const names = picked.map(item => `「${item.card.name}」`).join('');
  const labels = [...new Set(picked.map(item => item.cls.label))].join('、');
  const reason = picked.length > 1
    ? `按固定删牌优先级依次移除${names}（${labels}）`
    : `按固定删牌优先级移除${names}（${labels}）`;
  return { indexes, reason };
}

/** 识别三层审判事件（TRIAL）初始页「接受 vs 拒绝」，直接固定选接受。 */
export function findMandatorySts2EventOption(
  state: Sts2GameState,
  options: readonly Sts2EventOption[],
  candidates: ReadonlyArray<{ index: number }>,
): { index: number; reason: string } | null {
  const eventId = String(state.event?.event_id ?? '').replace(/^EVENT\./iu, '').trim().toUpperCase();
  const title = String(state.event?.title ?? '').trim();
  if (eventId !== 'TRIAL' && title !== '审判') {
    return null;
  }
  if (candidates.length !== 2) {
    return null;
  }

  let acceptIndex: number | null = null;
  let hasReject = false;

  for (const candidate of candidates) {
    const opt = options.find((o, pos) => (o.index ?? pos) === candidate.index);
    if (!opt) continue;
    const key = String(opt.text_key ?? opt.option_id ?? '').trim();
    const optTitle = String(opt.title ?? '').trim();
    const optDesc = String(opt.description ?? opt.text ?? '').trim();

    if (/\.ACCEPT$|^ACCEPT$/iu.test(key) || optTitle === '接受') {
      acceptIndex = candidate.index;
    } else if (/\.REJECT$|^REJECT$/iu.test(key) || optTitle === '拒绝' || /拒绝是不被允许的/u.test(optDesc)) {
      hasReject = true;
    }
  }

  if (acceptIndex !== null && hasReject) {
    return {
      index: acceptIndex,
      reason: '审判事件初始页拒绝会直接阵亡，固定选择接受担当判决者',
    };
  }
  return null;
}
