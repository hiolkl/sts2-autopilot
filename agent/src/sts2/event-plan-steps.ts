/**
 * 事件后续步骤的骨架推断与解析。
 *
 * 事件选项文字本身经常就写明了后面会给什么（「获得2次卡牌奖励」「变化2张牌」
 * 「获得一个卡包」……），这部分是机械可读的，不依赖 oracle 预测数据。真实数据里
 * 只有 23% 的 event 决策带 predicted/followup_oracle 之类的字段，把计划存储挂在这类
 * 字段上会让绝大多数普通事件连一条计划都存不下来。
 *
 * 分工：骨架（有几步、每步是什么页）由这里推断或由模型给出；每步的具体目标（拿哪张牌、
 * 哪个遗物）由模型填。推断出来的步骤没有目标，只用于跟踪进度并在上下文里提醒模型
 * 「这个事件后面还有几步」，不会替模型做选择。
 */

export type LocalEventPlanStepKind =
  | 'card_reward'
  | 'card_select'
  | 'treasure_relic'
  | 'bundle_select'
  | 'card_upgrade'
  | 'card_removal'
  | 'card_transform'
  | 'card_enchant'
  | 'event_option';

export interface LocalEventPlanStep {
  kind: LocalEventPlanStepKind;
  /** card_reward / card_select：目标卡名（空数组表示计划跳过）。 */
  targetCards?: string[];
  /** treasure_relic：按顺序要领取的遗物名（空数组表示领取本页全部）。 */
  targetRelics?: string[];
  /** bundle_select：目标卡包名。 */
  targetBundle?: string;
  /** card_upgrade / card_removal / card_transform / card_enchant：目标卡名或实例 ID。 */
  targetCard?: string;
  /** event_option：目标选项标题。 */
  targetOption?: string;
}

export const MAX_EVENT_PLAN_STEPS = 12;

const CN_NUM: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6 };

/** 事件选项里可能承载后续信息的字段；只读，不要求全部存在。 */
export interface EventOptionLike {
  title?: string;
  description?: string;
  text?: string;
  label?: string;
  predicted?: unknown;
  predicted_structured?: unknown;
  followup_oracle?: unknown;
  ancient_followup_oracle?: unknown;
  ancient_prediction?: unknown;
}

function toCount(raw: string): number {
  const numeric = Number(raw);
  if (Number.isFinite(numeric) && numeric > 0) return Math.min(Math.floor(numeric), 6);
  return CN_NUM[raw] ?? 1;
}

/** 选项文字里声明的卡牌奖励页数（「获得2次卡牌奖励」「2组普通+2组罕见+1组稀有」）。 */
function countCardRewardPages(text: string): number {
  if (!/卡牌奖励|选牌奖励/u.test(text)) return 0;
  const groups = [...text.matchAll(/(\d+|[一二两三四五六])\s*组/gu)].map(match => toCount(match[1]));
  if (groups.length > 0) return Math.min(groups.reduce((sum, n) => sum + n, 0), 6);
  const times = [...text.matchAll(/(\d+|[一二两三四五六])\s*次/gu)].map(match => toCount(match[1]));
  if (times.length > 0) return Math.min(times.reduce((sum, n) => sum + n, 0), 6);
  return 1;
}

/** 「变化2张牌」「移除一张牌」「升级2张牌」这类一次性改造的页数。 */
function countSingleTargetPages(text: string, verb: string): number {
  const patterns = [
    new RegExp(`${verb}\\s*(\\d+|[一二两三四五六])?\\s*张`, 'u'),
    new RegExp(`(\\d+|[一二两三四五六])\\s*张牌[^。；]{0,6}${verb}`, 'u'),
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (!match) continue;
    return Math.min(toCount(match[1] ?? '一'), 6);
  }
  return 0;
}

/**
 * 从事件选项推断后续页骨架（只给类型，不给目标）。
 * 顺序按真实游戏里这些页出现的常见次序排列：选项页 → 卡牌奖励 → 单卡改造 → 卡包 → 遗物。
 */
export function inferEventPlanStepKinds(option: EventOptionLike | undefined): LocalEventPlanStepKind[] {
  if (!option) return [];
  const text = [option.title, option.description, option.text, option.label]
    .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
    .join(' ');
  if (!text.trim()) return [];

  const kinds: LocalEventPlanStepKind[] = [];
  const cardRewards = countCardRewardPages(text);
  for (let i = 0; i < cardRewards; i++) kinds.push('card_reward');

  for (const [verb, kind] of [
    ['变化', 'card_transform'],
    ['移除', 'card_removal'],
    ['升级', 'card_upgrade'],
  ] as const) {
    const pages = countSingleTargetPages(text, verb);
    for (let i = 0; i < pages; i++) kinds.push(kind);
  }
  if (/附魔/u.test(text)) kinds.push('card_enchant');
  if (/卡包|牌包/u.test(text)) kinds.push('bundle_select');
  if (/获得[^。；]{0,10}遗物/u.test(text)) kinds.push('treasure_relic');

  return kinds.slice(0, MAX_EVENT_PLAN_STEPS);
}

function normalizeNameList(rawList: unknown, rawSingle?: unknown): string[] | null {
  if (Array.isArray(rawList)) {
    const out: string[] = [];
    for (const item of rawList) {
      if (typeof item !== 'string') return null;
      const trimmed = item.trim();
      if (!trimmed || trimmed.length > 80) return null;
      out.push(trimmed);
    }
    return out;
  }
  if (typeof rawSingle === 'string') {
    const trimmed = rawSingle.trim();
    return trimmed && trimmed.length <= 80 ? [trimmed] : null;
  }
  return null;
}

function normalizeTargetGroupList(raw: unknown): string[][] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_EVENT_PLAN_STEPS) return null;
  const groups: string[][] = [];
  for (const item of raw) {
    if (!Array.isArray(item)) return null;
    const group = normalizeNameList(item);
    if (!group) return null;
    groups.push(group);
  }
  return groups;
}

export type ModelFollowUpParse =
  | { ok: true; steps: LocalEventPlanStep[] }
  | { ok: false }
  | { ok: null };

/**
 * 把模型输出的 `follow_up` 解析成步骤队列。
 * `ok: null` 表示模型根本没打算规划（没有 follow_up 或没有 reason），此时可回退到骨架推断；
 * `ok: false` 表示模型给了计划但结构非法，直接拒绝，不拿推断兜底。
 */
export function parseModelFollowUpSteps(rawFollowUp: unknown): ModelFollowUpParse {
  if (!rawFollowUp || typeof rawFollowUp !== 'object' || Array.isArray(rawFollowUp)) return { ok: null };
  const f = rawFollowUp as Record<string, unknown>;
  const kind = typeof f.kind === 'string' ? f.kind.trim() : '';
  const reason = typeof f.reason === 'string' ? f.reason.trim() : '';
  if (!kind) return { ok: null };
  if (!reason) return { ok: null };

  if (kind === 'card_reward' || kind === 'card_select') {
    const groups = normalizeTargetGroupList(f.target_card_groups);
    const single = f.skip === true ? [] : normalizeNameList(f.target_cards, f.target_card);
    const sequence = groups ?? (single ? [single] : null);
    if (!sequence) return { ok: false };
    // 单次卡牌奖励只能拿一张；多选页（card_select）才允许一组多张。
    if (kind === 'card_reward' && sequence.some(group => group.length > 1)) return { ok: false };
    return { ok: true, steps: sequence.map(group => ({ kind, targetCards: group })) };
  }

  if (kind === 'treasure_relic') {
    const relics = normalizeNameList(f.target_relics, f.target_relic);
    if (!relics) return { ok: true, steps: [{ kind: 'treasure_relic' }] };
    return { ok: true, steps: relics.length === 0 ? [{ kind: 'treasure_relic' }] : relics.map(name => ({ kind: 'treasure_relic', targetRelics: [name] })) };
  }

  if (kind === 'bundle_select') {
    const bundle = typeof f.target_bundle === 'string' ? f.target_bundle.trim() : '';
    if (bundle.length > 80) return { ok: false };
    return { ok: true, steps: [{ kind: 'bundle_select', ...(bundle ? { targetBundle: bundle } : {}) }] };
  }

  if (kind === 'card_upgrade' || kind === 'card_removal' || kind === 'card_transform' || kind === 'card_enchant') {
    const target = typeof f.target_card_instance_id === 'string' ? f.target_card_instance_id.trim() : '';
    if (!target || target.length > 80) return { ok: false };
    return { ok: true, steps: [{ kind, targetCard: target }] };
  }

  if (kind === 'event_option') {
    const options = normalizeNameList(f.target_options, f.target_option);
    if (!options || options.length === 0 || options.length > MAX_EVENT_PLAN_STEPS) return { ok: false };
    return { ok: true, steps: options.map(targetOption => ({ kind: 'event_option', targetOption })) };
  }

  return { ok: false };
}

/** 步骤类型的中文短名，用于提示词与失配提示。 */
export function describeEventPlanStepKind(kind: LocalEventPlanStepKind): string {
  switch (kind) {
    case 'card_reward': return '卡牌奖励';
    case 'card_select': return '选牌页';
    case 'treasure_relic': return '领取遗物';
    case 'bundle_select': return '选卡包';
    case 'card_upgrade': return '升级一张牌';
    case 'card_removal': return '移除一张牌';
    case 'card_transform': return '变化一张牌';
    case 'card_enchant': return '附魔一张牌';
    case 'event_option': return '事件选项页';
  }
}
