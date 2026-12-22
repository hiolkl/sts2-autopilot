/**
 * 卡牌 ID → 中文名索引。
 * v2 战斗报文只给 `cardId`，牌名要从别处取：卡组快照覆盖在册牌，令牌与衍生牌（如君主之剑）只能靠卡表补齐。
 * 与 `advisor.ts` 不互相引用，避免把名字查询拖进运行时循环依赖；卡表只解析一次。
 */
import { fileURLToPath } from 'node:url';
import { readTextFile } from '../compat/util.ts';
import { normalizeSts2EntityKey } from './state-utils.ts';

let nameIndex: Map<string, string> | null = null;

/** 卡牌 ID 归一：去 `CARD.` 前缀与分隔符，仅保留字母数字，与卡表键同口径。 */
function nameKey(value: string): string {
  return normalizeSts2EntityKey(value).toUpperCase();
}

function loadNameIndex(): Map<string, string> {
  const index = new Map<string, string>();
  try {
    const url = new URL('./data/advisor-data.json', import.meta.url);
    const raw = JSON.parse(readTextFile(fileURLToPath(url))) as {
      cards?: Record<string, { name_zh?: unknown }>;
    };
    for (const [id, value] of Object.entries(raw.cards ?? {})) {
      const name = typeof value?.name_zh === 'string' ? value.name_zh.trim() : '';
      const key = nameKey(id);
      if (key && name) index.set(key, name);
    }
  } catch {
    // 卡表缺失时退回卡牌 ID，不阻断战斗统计。
  }
  return index;
}

/** 按卡牌 ID 查中文名；卡表未收录时返回空串，由调用方决定回退。 */
export function sts2CardNameZh(cardId: string): string {
  const key = nameKey(cardId);
  if (!key) return '';
  nameIndex ??= loadNameIndex();
  return nameIndex.get(key) ?? '';
}

let nameList: string[] | null = null;

/**
 * 全部已收录中文牌名（去重、按长度降序），供从自由文本里提取牌名。
 * 长度降序保证「光子切割」优先于「切割」，避免短名切碎长名。
 */
export function sts2CardNameList(): string[] {
  if (!nameList) {
    nameIndex ??= loadNameIndex();
    nameList = [...new Set(nameIndex.values())].sort((a, b) => b.length - a.length);
  }
  return nameList;
}
