/**
 * 强化前后事实：费用、关键词与清洗后的牌面文本。
 *
 * 数据来源按可靠性排序：选牌页实时牌面的 `upgrade_*` 字段 → 本地源码索引里
 * 「基础牌面 / 升级一次后的牌面」两段（营地等只有牌名与牌组的场景）。
 * 这里只陈述事实，不排序、不打分：强化优先级由模型结合本局出手率判断。
 */
import { cleanSts2CardDescription } from './state-utils.ts';
import type { Sts2CardState } from './types.ts';

export interface Sts2UpgradeFacts {
  cost?: string;
  keywords: string[];
  text: string;
}

export interface Sts2UpgradeDiff {
  cost?: { from: string; to: string };
  keywords_added?: string[];
  keywords_removed?: string[];
  before: string;
  after: string;
  /** 前后文本除数字外完全一致时按顺序给出数字变化；句式一变就不产出，避免错配。 */
  numeric_changes?: Array<{ from: number; to: number }>;
}

const NUMBER_RE = /\d+(?:\.\d+)?/gu;

/**
 * 词条只留名字：兼容字符串与 `{title}` 两种游戏侧写法。
 * 带 `card_id` / `entity_type: 'Card'` 的条目是这张牌**引用的卡牌**，不是它自己的关键词
 * （铸剑者的 keywords 里就混着「君王之剑」和它的「保留」），这里一并剔除。
 */
export function upgradeKeywordNames(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const names: string[] = [];
  for (const item of raw) {
    if (typeof item === 'string') {
      const name = item.trim();
      if (name && !names.includes(name)) names.push(name);
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    const record = item as {
      name?: unknown;
      title?: unknown;
      card_id?: unknown;
      cardId?: unknown;
      entity_type?: unknown;
    };
    // 带 card_id / entity_type: 'Card' 的条目是这张牌**引用的卡牌**，不是它自己的关键词
    // （铸剑者的 keywords 里就混着「君王之剑」和它的「保留」），这里一并剔除。
    const cardId = typeof record.card_id === 'string' && record.card_id.trim()
      ? record.card_id
      : typeof record.cardId === 'string' ? record.cardId : '';
    if (cardId || String(record.entity_type ?? '').toLowerCase() === 'card') continue;
    // 实时牌面关键词对象是 { name, description }；旧资料/部分来源用 { title }，两者都兼容。
    const rawName = typeof record.name === 'string'
      ? record.name
      : typeof record.title === 'string' ? record.title : '';
    const name = rawName.trim();
    if (name && !names.includes(name)) names.push(name);
  }
  return names;
}

/** 前后文本只有数字不同时，按出现顺序给出数字变化。 */
function numericChanges(before: string, after: string): Array<{ from: number; to: number }> | undefined {
  if (!before || !after || before === after) return undefined;
  if (before.replace(NUMBER_RE, '#') !== after.replace(NUMBER_RE, '#')) return undefined;
  const from = before.match(NUMBER_RE) ?? [];
  const to = after.match(NUMBER_RE) ?? [];
  if (!from.length || from.length !== to.length) return undefined;
  const changes = from.flatMap((raw, i) => {
    const a = Number(raw);
    const b = Number(to[i]);
    return Number.isFinite(a) && Number.isFinite(b) && a !== b ? [{ from: a, to: b }] : [];
  });
  return changes.length ? changes : undefined;
}

/** 合成一份强化前后对比；升级后文本缺失且费用、关键词都没变时返回 undefined。 */
export function composeSts2UpgradeDiff(
  before: Sts2UpgradeFacts,
  after: Sts2UpgradeFacts,
): Sts2UpgradeDiff | undefined {
  const beforeText = cleanSts2CardDescription(before.text);
  const afterText = cleanSts2CardDescription(after.text);
  const added = after.keywords.filter(k => !before.keywords.includes(k));
  const removed = before.keywords.filter(k => !after.keywords.includes(k));
  const costChanged = Boolean(before.cost && after.cost && before.cost !== after.cost);
  if (!afterText && !costChanged && !added.length && !removed.length) return undefined;

  const numeric = numericChanges(beforeText, afterText);
  return {
    ...(before.cost && after.cost ? { cost: { from: before.cost, to: after.cost } } : {}),
    ...(added.length ? { keywords_added: added } : {}),
    ...(removed.length ? { keywords_removed: removed } : {}),
    before: beforeText,
    after: afterText,
    ...(numeric ? { numeric_changes: numeric } : {}),
  };
}

/** 选牌页实时牌面：费用、关键词与牌面文本都取游戏给出的 `upgrade_*`。 */
export function buildSts2UpgradeDiffFromCard(card: Sts2CardState | undefined): Sts2UpgradeDiff | undefined {
  if (!card) return undefined;
  return composeSts2UpgradeDiff(
    {
      cost: card.cost !== undefined && card.cost !== null ? String(card.cost) : undefined,
      keywords: upgradeKeywordNames(card.keywords),
      text: card.description ?? '',
    },
    {
      cost: card.upgrade_cost !== undefined && card.upgrade_cost !== null ? String(card.upgrade_cost) : undefined,
      keywords: upgradeKeywordNames(card.upgrade_keywords),
      text: card.upgrade_description ?? '',
    },
  );
}

/** 源码索引回落的牌面：营地等场景牌组只带牌名，升级前后只能从索引取。 */
export function buildSts2UpgradeDiffFromPreview(
  preview: { base: Sts2UpgradeFacts; upgraded: Sts2UpgradeFacts } | undefined,
): Sts2UpgradeDiff | undefined {
  if (!preview) return undefined;
  return composeSts2UpgradeDiff(preview.base, preview.upgraded);
}
