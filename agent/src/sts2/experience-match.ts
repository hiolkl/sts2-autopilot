/**
 * 策略经验的适用条件判定：把 `sts2_strategy_conditions.conditions_json` 里的显式谓词
 * 对当前局面求值。条件不满足直接排除；条件字段缺失时不算通过，标为待人工核验。
 */
import { resolveSts2CharacterName, sts2CharacterCatalog } from './character-names.ts';
import { getSts2GameMode, normalizeSts2EntityKey } from './state-utils.ts';
import type { Sts2GameState } from './types.ts';

export interface Sts2StrategyCondition {
  path: string;
  op: string;
  value?: unknown;
}

export interface Sts2ConditionMatch {
  eligible: boolean;
  /** 有字段缺失导致无法判定的条件；此时经验仍可用，但要按当前局势自行核验。 */
  manual_review_needed: boolean;
  checks: string[];
}

/** 与知识库同一口径：去命名空间前缀，去掉下划线、空白、加号与连字符后比较。 */
export function sts2EntityKey(value: unknown): string {
  return normalizeSts2EntityKey(value);
}

function readPath(state: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((current, key) => {
    if (!current || typeof current !== 'object') return undefined;
    return (current as Record<string, unknown>)[key];
  }, state);
}

function entityIds(item: unknown): string[] {
  if (typeof item === 'string') return [item];
  if (!item || typeof item !== 'object') return [];
  const row = item as Record<string, unknown>;
  return [row.id, row.name, row.card_id, row.relic_id, row.card_name]
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0);
}

const CHARACTER_PATTERNS = sts2CharacterCatalog().map(char => {
  const escaped = char.aliases
    .filter(a => a.length >= 2 || /^[a-z0-9]+$/iu.test(a))
    .map(a => {
      const esc = a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return /^[a-z0-9\s]+$/iu.test(a) ? `\\b${esc}\\b` : esc;
    });
  return {
    key: char.id.toUpperCase(),
    pattern: new RegExp(`(?:${escaped.join('|')})`, 'iu'),
  };
});

function normalizeCharacterValue(raw: unknown): string {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return '';
  const direct = resolveSts2CharacterName(s);
  if (direct) return direct.id.toUpperCase();
  for (const entry of CHARACTER_PATTERNS) {
    if (entry.pattern.test(s)) return entry.key;
  }
  return s.toUpperCase();
}

function readConditionValue(state: Sts2GameState, path: string): unknown {
  const direct = readPath(state, path);
  if (direct !== undefined && direct !== null) return direct;
  if (path === 'run.act_num') return state.run?.act;
  if (path === 'run.game_mode') return getSts2GameMode(state);
  if (path === 'player.character') return state.player?.character ?? state.run?.character;
  if (path === 'player.hp_ratio') {
    const hp = state.player?.current_hp ?? state.player?.hp;
    const maxHp = state.player?.max_hp;
    return typeof hp === 'number' && typeof maxHp === 'number' && maxHp > 0 ? hp / maxHp : undefined;
  }
  return undefined;
}

/**
 * 从复盘给出的适用前提里提取可求值的结构化条件：
 * 识别幕次（第N幕 / 第N幕及以后）、游戏模式（恐惧/标准）、角色及低血线前提。
 */
export function deriveSts2StrategyConditions(applicability: unknown): Sts2StrategyCondition[] {
  const text = typeof applicability === 'string' ? applicability : '';
  if (!text) return [];
  const conditions: Sts2StrategyCondition[] = [];

  const actMatch = /第\s*([123一二三])\s*幕/u.exec(text);
  if (actMatch) {
    const act = ({ 一: 1, 二: 2, 三: 3 } as Record<string, number>)[actMatch[1]] ?? Number(actMatch[1]);
    if (Number.isSafeInteger(act) && act >= 1 && act <= 3) {
      const rest = text.slice(actMatch.index + actMatch[0].length);
      conditions.push(/^(?:及以后|以后|起|之后|后)/u.test(rest)
        ? { path: 'run.act_num', op: 'gte', value: act }
        : { path: 'run.act_num', op: 'eq', value: act });
    }
  }

  if (/恐惧模式|\bdread\b/iu.test(text)) {
    conditions.push({ path: 'run.game_mode', op: 'eq', value: 'dread' });
  } else if (/标准模式|\bstandard\b/iu.test(text)) {
    conditions.push({ path: 'run.game_mode', op: 'eq', value: 'standard' });
  }

  for (const entry of CHARACTER_PATTERNS) {
    if (entry.pattern.test(text)) {
      conditions.push({ path: 'player.character', op: 'eq', value: entry.key });
      break;
    }
  }

  if (/残血|低血线|生命低于一半/u.test(text)) {
    conditions.push({ path: 'player.hp_ratio', op: 'lte', value: 0.5 });
  }

  return conditions;
}

/** 逐条求值；任一条不满足即不合格。 */export function matchSts2StrategyConditions(conditions: unknown, state: Sts2GameState): Sts2ConditionMatch {
  if (!Array.isArray(conditions) || conditions.length === 0) {
    return { eligible: true, manual_review_needed: false, checks: [] };
  }
  const checks: string[] = [];
  let unknown = false;
  for (const raw of conditions) {
    if (!raw || typeof raw !== 'object') continue;
    const condition = raw as Sts2StrategyCondition;
    if (typeof condition.path !== 'string' || !condition.path.trim()) continue;
    const value = readConditionValue(state, condition.path);
    if (value === undefined || value === null) {
      unknown = true;
      checks.push(`${condition.path}未知，条件待核验`);
      continue;
    }
    if (condition.op === 'contains_entity' || condition.op === 'excludes_entity') {
      if (!Array.isArray(value)) {
        unknown = true;
        checks.push(`${condition.path}不是完整集合，条件待核验`);
        continue;
      }
      const target = sts2EntityKey(condition.value);
      const found = value.some(item => entityIds(item).some(id => sts2EntityKey(id) === target));
      const satisfies = condition.op === 'contains_entity' ? found : !found;
      if (!satisfies) return { eligible: false, manual_review_needed: unknown, checks: [`${condition.path}不满足显式条件`] };
      checks.push(`${condition.path}显式条件符合`);
      continue;
    }
    if (condition.op === 'eq') {
      const equal = condition.path === 'player.character'
        ? normalizeCharacterValue(value) === normalizeCharacterValue(condition.value)
        : value === condition.value;
      if (!equal) return { eligible: false, manual_review_needed: unknown, checks: [`${condition.path}不满足显式条件`] };
      checks.push(`${condition.path}显式条件符合`);
      continue;
    }
    if (typeof value !== 'number' || typeof condition.value !== 'number') {
      unknown = true;
      checks.push(`${condition.path}数值未知，条件待核验`);
      continue;
    }
    const satisfies = condition.op === 'gte' ? value >= condition.value
      : condition.op === 'lte' ? value <= condition.value
        : null;
    if (satisfies === null) {
      unknown = true;
      checks.push(`${condition.path}算子 ${condition.op} 未登记，条件待核验`);
      continue;
    }
    if (!satisfies) return { eligible: false, manual_review_needed: unknown, checks: [`${condition.path}不满足显式条件`] };
    checks.push(`${condition.path}显式条件符合`);
  }
  return { eligible: true, manual_review_needed: unknown, checks };
}
