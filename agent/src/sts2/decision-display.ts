/**
 * 决策展示层：入库理由保留完整的逐候选比较与结论，界面与运行日志只呈现精简结论。
 *
 * 入库与展示是两份预算，不能共用：`local-decision.ts` 的 composeReason 会把比较段与结论
 * 拼成 600 字的 `reason` 写入 SQLite，复盘与经验沉淀要读全量；日志行与 WebUI 事件只放
 * 结论，否则一条决策在界面上要占七八行。
 */
import type { Sts2EventOption } from './types.ts';

/** 展示层结论预算：够放下一次取舍的动作与关键依据，又不超过两行日志。 */
export const STS2_DECISION_DISPLAY_MAX_CHARS = 180;

/** 展示层事件标题的选项名上限，超长时回落到选项文本首句。 */
const EVENT_OPTION_NAME_MAX_CHARS = 24;

/** 确定性路径的来源注记，由 agent-loop 追加在入库理由尾部，展示时要留在结论后面。 */
const ROUTINE_REASON_NOTE = '（采用本地策略）';

/** 结论标记：比较段以「比较：」开头，中间隔着句末标点，不能只匹配行首。 */
const CONCLUSION_MARK = /(?:^|[。；;])\s*结论[:：]\s*/u;
/** 残留的段标题（模型自己写了「结论：」而没有比较段时）。 */
const SECTION_HEAD = /^(?:结论|比较)[:：]\s*/u;
/** 自然裁剪的落点：句末标点整句保留，逗号处收尾并补省略号。 */
const SENTENCE_END = new Set(['。', '；', ';', '！', '!', '？', '?']);
const CLAUSE_END = new Set(['，', ',']);
/** 选项标题常带方括号（如「[离开]」），标题本身已说明动作，方括号只是游戏内的排版。 */
const BRACKETED_TITLE = /^[\[【]\s*([\s\S]+?)\s*[\]】]$/u;

function clampChars(text: string, max: number): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  return `${chars.slice(0, Math.max(0, max - 1)).join('')}…`;
}

/** 在预算内就近找句末或分句标点收尾，避免把一句话切成半句。 */
function trimNaturally(text: string, max: number): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  const floor = Math.max(1, Math.floor(max * 0.6));
  for (let i = max - 1; i >= floor; i--) {
    const char = chars[i]!;
    if (SENTENCE_END.has(char)) return chars.slice(0, i + 1).join('');
    if (CLAUSE_END.has(char)) return `${chars.slice(0, i).join('')}…`;
  }
  return `${chars.slice(0, Math.max(0, max - 1)).join('')}…`;
}

/** 去掉比较段与「结论：」标题，只留结论正文。 */
function stripReasonHead(text: string): string {
  const marked = CONCLUSION_MARK.exec(text);
  const body = marked ? text.slice(marked.index + marked[0].length) : text;
  return body.replace(SECTION_HEAD, '').trim();
}

/**
 * 决策理由的展示文本：丢掉整段逐候选比较，保留精简结论。
 *
 * 只用于日志与界面；写入 SQLite 的 `reason`、经验沉淀与复盘读取的仍是完整理由。
 */
export function formatSts2DecisionDisplay(reason: string, maxChars = STS2_DECISION_DISPLAY_MAX_CHARS): string {
  const normalized = reason.replace(/\s+/gu, ' ').trim();
  if (!normalized) return '';
  const note = normalized.endsWith(ROUTINE_REASON_NOTE) ? ROUTINE_REASON_NOTE : '';
  const body = stripReasonHead(note ? normalized.slice(0, -note.length) : normalized);
  const budget = Math.max(8, maxChars - Array.from(note).length);
  const trimmed = body ? trimNaturally(body, budget) : '';
  return `${trimmed}${note}`;
}

function firstSentence(raw: string | undefined): string {
  const text = (raw ?? '').replace(/\s+/gu, ' ').trim();
  if (!text) return '';
  const match = /^[\s\S]*?[。！？!?]/u.exec(text);
  return (match ? match[0] : text).trim();
}

/** 事件选项的展示名：标题优先，标题缺失时退回选项文本首句。 */
export function sts2EventOptionName(option: Sts2EventOption | undefined): string {
  const title = (option?.title || option?.relic_name || '').trim();
  const bracketed = BRACKETED_TITLE.exec(title);
  const name = (bracketed ? bracketed[1]! : title)
    || firstSentence(option?.text)
    || firstSentence(option?.description);
  return clampChars(name.replace(/\s+/gu, ' ').trim(), EVENT_OPTION_NAME_MAX_CHARS);
}

/**
 * 事件决策的日志标题：直接用选项名，不带序号。
 *
 * 理由里的候选序号是 0-based（`0 营养牡蛎`），标题若写 `选项 1`（1-based）会被读成
 * 「论证选 0、实际点 1」；名称本身足以定位，序号就没有存在的必要。
 */
export function formatSts2EventChoiceTitle(option: Sts2EventOption | undefined, index: number): string {
  const name = sts2EventOptionName(option);
  return name ? `选择事件 ${name}` : `选择事件 第 ${index + 1} 项`;
}
