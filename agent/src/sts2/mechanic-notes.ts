/**
 * 机制词条：按当前决策可见的牌名/说明命中的短注记，命中才注入提示词。
 *
 * 词条是人工维护的机制纠偏（自动回手不占抽牌位、拉伸按段结算），与 FAQ、源码索引分开存放：
 * FAQ 服务工坊模组排障，源码索引要模型主动查询才读到，这两条都需要在决策当场就到场。
 * 文件缺失、损坏或词条结构不合法时按空表处理，不影响决策。
 */
import { existsSync, statSync } from 'node:fs';
import { readTextFile } from '../compat/util.ts';

export interface Sts2MechanicNote {
  id: string;
  /** 命中任一即注入；按卡名、关键词或说明里的原词写。 */
  match_any: string[];
  /** 命中后仍不应触发的更长词，如「弹跳药瓶」不是「弹跳」。 */
  avoid_any?: string[];
  note: string;
  /** 显式指定时只在该源码提交生效；省略或 null 表示跨小版本通用。 */
  source_commit?: string | null;
  /** 词条依据（源码路径或索引条目），只用于人工审计，不进提示词。 */
  source_ref?: string;
}

export interface Sts2MechanicNotesPack {
  schema_version: number;
  /** 顶层版本要求，逐条未指定时继承；null 表示跨小版本通用。 */
  source_commit?: string | null;
  notes: Sts2MechanicNote[];
}

export const MECHANIC_NOTES_FILE = 'sts2_mechanic_notes.json';
/** 单条词条上限：再长就不是「提示」而是又一段攻略。 */
export const MECHANIC_NOTE_MAX_CHARS = 200;
export const MECHANIC_NOTES_MAX_COUNT = 5;
export const MECHANIC_NOTES_MAX_TOTAL_CHARS = 950;

const clipChars = (text: string, max: number): string => {
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join('')}…`;
};

/** 匹配用归一：全半角、大小写与空白都不该决定命中。 */
const normalize = (value: string): string => value.normalize('NFKC').toLowerCase().replace(/\s+/gu, '');

function stringList(raw: unknown, max: number): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item): item is string => typeof item === 'string')
    .map(item => item.trim())
    .filter(Boolean)
    .slice(0, max);
}

/** 解析词条文件；任何结构问题都退化成空表，不抛给决策链路。 */
export function parseSts2MechanicNotes(raw: string): Sts2MechanicNote[] {
  let pack: unknown;
  try {
    pack = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!pack || typeof pack !== 'object' || Array.isArray(pack)) return [];
  const body = pack as { source_commit?: unknown; notes?: unknown };
  if (!Array.isArray(body.notes)) return [];
  const packCommit = typeof body.source_commit === 'string' && body.source_commit.trim()
    ? body.source_commit.trim()
    : null;
  const notes: Sts2MechanicNote[] = [];
  for (const item of body.notes) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const id = typeof row.id === 'string' ? row.id.trim() : '';
    const note = typeof row.note === 'string' ? row.note.trim() : '';
    const matchAny = stringList(row.match_any, 12);
    const avoidAny = stringList(row.avoid_any, 12);
    if (!id || !note || !matchAny.length) continue;
    const rowCommit = typeof row.source_commit === 'string' && row.source_commit.trim()
      ? row.source_commit.trim()
      : packCommit;
    notes.push({
      id,
      match_any: matchAny,
      note: clipChars(note, MECHANIC_NOTE_MAX_CHARS),
      ...(avoidAny.length ? { avoid_any: avoidAny } : {}),
      source_commit: rowCommit,
      ...(typeof row.source_ref === 'string' && row.source_ref.trim() ? { source_ref: row.source_ref.trim() } : {}),
    });
  }
  return notes;
}

/** 词条文件的读取与按版本过滤；文件被改写时按 size:mtime 重新加载。 */
export class Sts2MechanicNotesStore {
  private cache: { stamp: string; notes: Sts2MechanicNote[] } | null = null;

  constructor(private readonly filePath: string) {}

  /**
   * `sourceCommit` 是当前源码索引的提交。显式绑定版本的词条只有在提交一致时才生效；
   * 未绑定版本的词条始终生效，避免一个小补丁就把人工维护的通用机制词条静默禁用。
   */
  list(sourceCommit?: string): Sts2MechanicNote[] {
    const notes = this.load();
    return notes.filter(note => !note.source_commit || note.source_commit === sourceCommit);
  }

  private load(): Sts2MechanicNote[] {
    if (!existsSync(this.filePath)) return [];
    const stat = statSync(this.filePath);
    const stamp = `${stat.size}:${stat.mtimeMs}`;
    if (this.cache?.stamp === stamp) return this.cache.notes;
    let notes: Sts2MechanicNote[] = [];
    try {
      notes = parseSts2MechanicNotes(readTextFile(this.filePath));
    } catch {
      notes = [];
    }
    this.cache = { stamp, notes };
    return notes;
  }
}

/** 剔除 avoid_any 后判断是否命中任意 match_any 关键词。 */
function matchesNote(note: Sts2MechanicNote, haystack: string): boolean {
  if (!haystack) return false;
  let hay = haystack;
  for (const avoid of note.avoid_any ?? []) {
    const word = normalize(avoid);
    if (word) hay = hay.split(word).join('\u0000');
  }
  return note.match_any.some(term => hay.includes(normalize(term)));
}

/**
 * 按当前决策可见的文本挑选词条：命中 `match_any` 才注入，命中上限 5 条、总计 950 字。
 * 传入 `priorityTexts` 时优先挑选命中焦点文本的词条，再用背景文本补齐，避免背景牌挤掉当前选项。
 * 未命中返回空数组，提示词里不会出现 mechanic_notes 字段。
 */
export function selectSts2MechanicNotes(
  notes: readonly Sts2MechanicNote[],
  texts: readonly string[],
  priorityTexts?: readonly string[],
): string[] {
  const raw = texts.filter(text => typeof text === 'string' && text.trim()).join('\n');
  const priorityRaw = (priorityTexts ?? []).filter(text => typeof text === 'string' && text.trim()).join('\n');
  if (!raw.trim() && !priorityRaw.trim()) return [];
  const haystack = raw.trim() ? normalize(raw) : '';
  const priorityHaystack = priorityRaw.trim() ? normalize(priorityRaw) : '';
  const picked: string[] = [];
  const pickedIds = new Set<string>();
  let total = 0;
  const tryPick = (note: Sts2MechanicNote): boolean => {
    if (picked.length >= MECHANIC_NOTES_MAX_COUNT) return false;
    if (pickedIds.has(note.id)) return true;
    const text = clipChars(note.note, MECHANIC_NOTE_MAX_CHARS);
    const size = Array.from(text).length;
    if (total + size > MECHANIC_NOTES_MAX_TOTAL_CHARS) return true;
    picked.push(text);
    pickedIds.add(note.id);
    total += size;
    return true;
  };
  if (priorityHaystack) {
    for (const note of notes) {
      if (!matchesNote(note, priorityHaystack)) continue;
      if (!tryPick(note)) break;
    }
  }
  if (haystack) {
    for (const note of notes) {
      if (!matchesNote(note, haystack)) continue;
      if (!tryPick(note)) break;
    }
  }
  return picked;
}
