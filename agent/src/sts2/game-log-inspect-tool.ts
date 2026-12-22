/**
 * 杀戮尖塔2 / Godot / Unity 玩家游戏日志渐进式取证工具（game_log_inspect）。
 * 支持 summary / read / grep / stack_frames 四个只读 action，严格校验 log_id 防路径穿越。
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import type { ToolDef } from '../compat/types.ts';
import { readTextFile } from '../compat/util.ts';

const MAX_OUTPUT_CHARS = 10_000;
const MAX_READ_LINES = 150;
const DEFAULT_READ_LINES = 100;
const DEFAULT_GREP_RESULTS = 30;
const MAX_GREP_RESULTS = 60;
const ENV_HEADER_SCAN_LINES = 120;

const LOG_ID_REGEX = /^[a-zA-Z0-9_-]{4,64}$/u;

const VANILLA_OR_RUNTIME_PREFIXES = [
  'MegaCrit.Sts2',
  'System',
  'Microsoft',
  'Godot',
  'HarmonyLib',
  'Mono',
  'UnityEngine',
];

/** 单条解析后的调用栈帧。 */
export interface ParsedStackFrame {
  frame: number;
  raw: string;
  assembly_or_namespace: string;
  class_name: string;
  method_name: string;
  is_vanilla_sts2: boolean;
}

/** 聚合后的异常块。 */
export interface AggregatedException {
  error_index: number;
  signature: string;
  header: string;
  first_line: number;
  last_line: number;
  count: number;
  frames: ParsedStackFrame[];
  raw_block: string[];
}

export interface GameLogInspectOptions {
  dataDir?: string;
  cacheDirs?: string[];
  characterId?: number;
}

export const GAME_LOG_INSPECT_DECL: Omit<ToolDef, 'handler'> = {
  name: 'game_log_inspect',
  tags: ['read'],
  description: '只读分析游戏崩溃/Mod报错日志（传入消息中的 log_id）。先用 summary 定位首发异常与可疑Mod，再用 read 向前读上下文或 stack_frames 拆调用栈，最后用 sts2_source_code 核实源码。',
  parameters: {
    type: 'object',
    additionalProperties: false,
    required: ['action', 'log_id'],
    properties: {
      action: {
        type: 'string',
        enum: ['summary', 'read', 'grep', 'stack_frames'],
        description: 'summary 概览与异常聚合，read 读行区间，grep 检索，stack_frames 拆解调用栈。',
      },
      log_id: {
        type: 'string',
        minLength: 4,
        maxLength: 64,
        description: '日志 log_id。',
      },
      start_line: {
        type: 'integer',
        minimum: 1,
        description: '起始行号（read 可选，默认 1）。',
      },
      end_line: {
        type: 'integer',
        minimum: 1,
        description: '结束行号（read 可选，单次最多 150 行）。',
      },
      pattern: {
        type: 'string',
        minLength: 2,
        maxLength: 200,
        description: '关键词或正则（grep 必填）。',
      },
      is_regex: {
        type: 'boolean',
        description: '是否正则（grep 可选）。',
      },
      max_results: {
        type: 'integer',
        minimum: 1,
        maximum: 60,
        description: '最多返回条数（grep 默认 30，上限 60）。',
      },
      error_index: {
        type: 'integer',
        minimum: 0,
        description: '异常序号（stack_frames 可选，默认 0）。',
      },
    },
  },
};

function collectCandidateCacheDirs(options: GameLogInspectOptions): string[] {
  const dirs: string[] = [];
  if (options.cacheDirs?.length) {
    dirs.push(...options.cacheDirs);
  }
  if (options.dataDir) {
    dirs.push(join(options.dataDir, 'cache', 'game-logs'));
    if (existsSync(options.dataDir)) {
      try {
        for (const entry of readdirSync(options.dataDir, { withFileTypes: true })) {
          if (entry.isDirectory()) {
            const sub = join(options.dataDir, entry.name, 'cache', 'game-logs');
            if (existsSync(sub)) dirs.push(sub);
          }
        }
      } catch {
        // 忽略不可读目录
      }
    }
  }
  dirs.push(join('data', 'cache', 'game-logs'));
  return [...new Set(dirs.map((d) => resolve(d)))];
}

/** 严格校验 log_id 并解析其本地缓存文件路径，防止路径穿越。 */
export function resolveGameLogPath(logId: string, options: GameLogInspectOptions): string | null {
  const clean = String(logId || '').trim();
  if (!LOG_ID_REGEX.test(clean) || clean.includes('..')) return null;
  const dirs = collectCandidateCacheDirs(options);
  for (const dir of dirs) {
    const candidate = resolve(dir, `${clean}.log`);
    if (!candidate.startsWith(`${dir}${sep}`)) continue;
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

function isExceptionStartLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  if (/^(?:\[?(?:ERROR|FATAL|CRITICAL|CRASH)\]?[:\s]|SCRIPT ERROR:|Unhandled [Ee]xception:|Stacktrace:|Traceback \(most recent call last\):)/iu.test(trimmed)) {
    return true;
  }
  // C# / .NET 异常头：例如 "System.NullReferenceException: ..." 或 "MyMod.CustomException: ..."
  if (/^(?:[A-Za-z_][A-Za-z0-9_.]*Exception)(?::|\s|$)/u.test(trimmed)) {
    return true;
  }
  // 带时间戳前缀的报错行
  if (/^\[[^\]]+\]\s*(?:\[(?:ERROR|FATAL|CRASH)\]|ERROR:|FATAL:|Unhandled\b|[A-Za-z_][A-Za-z0-9_.]*Exception:)/iu.test(trimmed)) {
    return true;
  }
  return false;
}

function isStackFrameLine(line: string): boolean {
  return /^\s+(?:at\s+|in\s+|---\s+End of|Caused by:|At:\s+res:\/\/)/u.test(line)
    || /^\s*at\s+[A-Za-z_]/u.test(line);
}

/** 解析单行调用栈帧，拆出命名空间、类名、方法名与是否原版 STS2。 */
export function parseStackFrame(rawLine: string, frameIndex: number): ParsedStackFrame {
  const raw = rawLine.trim();
  // C# 标准格式：at Namespace.Outer+Inner.Method(args) in ...
  const csMatch = raw.match(/^at\s+([^(<\s]+(?:<[^>]+>)?)(?:\s*\([^)]*\))?(?:\s+in\s+.+)?$/u);
  if (csMatch) {
    const fullTarget = csMatch[1]!.trim();
    // 清理异步状态机后缀如 .<Method>d__12.MoveNext
    const asyncMatch = fullTarget.match(/^(.+?)\.<([^>]+)>d__\d+\.MoveNext$/u);
    let fqClass = '';
    let methodName = '';
    if (asyncMatch) {
      fqClass = asyncMatch[1]!;
      methodName = asyncMatch[2]!;
    } else {
      const lastDot = fullTarget.lastIndexOf('.');
      if (lastDot > 0) {
        fqClass = fullTarget.slice(0, lastDot);
        methodName = fullTarget.slice(lastDot + 1);
      } else {
        methodName = fullTarget;
      }
    }
    const classDot = fqClass.lastIndexOf('.');
    const namespace = classDot > 0 ? fqClass.slice(0, classDot) : fqClass;
    const className = classDot > 0 ? fqClass.slice(classDot + 1) : fqClass;
    const isVanilla = fqClass.startsWith('MegaCrit.Sts2.');
    return {
      frame: frameIndex,
      raw,
      assembly_or_namespace: namespace || '(unknown)',
      class_name: className || '(unknown)',
      method_name: methodName || '(unknown)',
      is_vanilla_sts2: isVanilla,
    };
  }

  // Godot GDScript / 资源栈帧：At: res://... : line - function
  const godotMatch = raw.match(/^At:\s+(res:\/\/[^:\s]+)(?::\d+)?(?:\s*-\s*(.+))?$/iu);
  if (godotMatch) {
    return {
      frame: frameIndex,
      raw,
      assembly_or_namespace: 'Godot.Script',
      class_name: godotMatch[1]!,
      method_name: godotMatch[2]?.trim() || '(script)',
      is_vanilla_sts2: false,
    };
  }

  return {
    frame: frameIndex,
    raw,
    assembly_or_namespace: '(unknown)',
    class_name: '(unknown)',
    method_name: '(unknown)',
    is_vanilla_sts2: false,
  };
}

function normalizeErrorSignature(header: string, firstFrame?: ParsedStackFrame): string {
  const cleanHeader = header
    .replace(/^\[[^\]]+\]\s*/u, '')
    .replace(/\b0x[0-9a-f]+\b/giu, '<addr>')
    .replace(/:\s*line\s+\d+/giu, '')
    .trim()
    .slice(0, 140);
  const frameKey = firstFrame
    ? `${firstFrame.assembly_or_namespace}.${firstFrame.class_name}.${firstFrame.method_name}`
    : '';
  return `${cleanHeader}|${frameKey}`;
}

/** 按时间正序提取并聚合日志中的异常块。 */
export function extractAggregatedExceptions(lines: readonly string[]): AggregatedException[] {
  const rawBlocks: Array<{ startLine: number; header: string; lines: string[]; frames: ParsedStackFrame[] }> = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!isExceptionStartLine(line)) continue;

    const startLine = i + 1;
    const blockLines = [line];
    const frames: ParsedStackFrame[] = [];
    let j = i + 1;
    let nonFrameStreak = 0;
    while (j < lines.length && blockLines.length < 60) {
      const next = lines[j]!;
      if (isExceptionStartLine(next)) break;
      if (isStackFrameLine(next)) {
        blockLines.push(next);
        if (/^\s*(?:at|At:)\s+/u.test(next)) {
          frames.push(parseStackFrame(next, frames.length));
        }
        nonFrameStreak = 0;
      } else if (next.trim() && nonFrameStreak < 1 && frames.length === 0) {
        // 紧随异常头的补充描述行（如 Godot SCRIPT ERROR 的下一行）
        blockLines.push(next);
        nonFrameStreak++;
      } else {
        break;
      }
      j++;
    }

    rawBlocks.push({
      startLine,
      header: line.trim(),
      lines: blockLines,
      frames,
    });
    i = j - 1;
  }

  const aggregated: AggregatedException[] = [];
  const bySignature = new Map<string, AggregatedException>();

  for (const block of rawBlocks) {
    const sig = normalizeErrorSignature(block.header, block.frames[0]);
    const existing = bySignature.get(sig);
    if (existing) {
      existing.count += 1;
      existing.last_line = block.startLine;
    } else {
      const entry: AggregatedException = {
        error_index: aggregated.length,
        signature: sig,
        header: block.header,
        first_line: block.startLine,
        last_line: block.startLine,
        count: 1,
        frames: block.frames,
        raw_block: block.lines,
      };
      aggregated.push(entry);
      bySignature.set(sig, entry);
    }
  }

  return aggregated;
}

function extractEnvHeader(lines: readonly string[]): {
  gameVersions: string[];
  engineAndOs: string[];
  modsAndPatches: string[];
} {
  const head = lines.slice(0, ENV_HEADER_SCAN_LINES);
  const gameVersions: string[] = [];
  const engineAndOs: string[] = [];
  const modsAndPatches: string[] = [];
  const seen = new Set<string>();

  const pushUnique = (target: string[], line: string, limit: number) => {
    const trimmed = line.trim();
    if (!trimmed || seen.has(trimmed) || target.length >= limit) return;
    seen.add(trimmed);
    target.push(trimmed);
  };

  for (const line of head) {
    if (/(?:Slay the Spire 2|STS2|Game\s*Version|Build\s*[:=]|v\d+\.\d+\.\d+)/iu.test(line)) {
      pushUnique(gameVersions, line, 6);
    }
    if (/(?:Godot Engine|Vulkan|OpenGL|Direct3D|Windows|Linux|macOS|OS:|CPU:|GPU:)/iu.test(line)) {
      pushUnique(engineAndOs, line, 8);
    }
    if (/(?:Loading mod|Loaded mod|ModLoader|Mod\s+['"\[]|Harmony|Patch(?:ing|ed)|RitsuLib|\.dll\b)/iu.test(line)) {
      pushUnique(modsAndPatches, line, 20);
    }
  }

  return { gameVersions, engineAndOs, modsAndPatches };
}

function isVanillaOrRuntimeNamespace(ns: string): boolean {
  if (!ns || ns === '(unknown)' || ns === 'Godot.Script') return true;
  return VANILLA_OR_RUNTIME_PREFIXES.some((prefix) => ns === prefix || ns.startsWith(`${prefix}.`));
}

function formatSummary(logId: string, lines: readonly string[]): string {
  const env = extractEnvHeader(lines);
  const exceptions = extractAggregatedExceptions(lines);
  const suspectMods = new Set<string>();

  for (const err of exceptions) {
    for (const frame of err.frames) {
      if (!frame.is_vanilla_sts2 && !isVanillaOrRuntimeNamespace(frame.assembly_or_namespace)) {
        suspectMods.add(frame.assembly_or_namespace);
      }
    }
  }

  const out: string[] = [];
  out.push(`【游戏日志概览】log_id=${logId}（总计 ${lines.length} 行）`);
  out.push('');
  out.push('一、环境头信息（前 120 行提取）：');
  out.push(`- 游戏版本：${env.gameVersions.length ? env.gameVersions.join(' | ') : '(未识别到明确版本号)'}`);
  out.push(`- 引擎与系统：${env.engineAndOs.length ? env.engineAndOs.join(' | ') : '(未识别到引擎/系统信息)'}`);
  out.push(`- 已加载 Mod / Harmony Patch 记录：`);
  if (env.modsAndPatches.length) {
    for (const m of env.modsAndPatches) out.push(`  * ${m}`);
  } else {
    out.push('  * (前 120 行未发现显式 Mod 加载或 Patch 记录)');
  }

  out.push('');
  out.push(`二、异常聚合（按时间正序，共识别 ${exceptions.length} 类异常）：`);
  if (!exceptions.length) {
    out.push('  (未匹配到标准 Exception / Error / SCRIPT ERROR 异常块，建议使用 grep 搜索关键词)');
  } else {
    for (const err of exceptions) {
      const prefix = err.error_index === 0 ? '★ 【首发异常 (First Exception)】' : `[异常 #${err.error_index}]`;
      const repeatNote = err.count > 1
        ? ` [重复出现 ${err.count} 次，首次 L${err.first_line}，末次 L${err.last_line}]`
        : ` [L${err.first_line}]`;
      out.push(`${prefix}${repeatNote}`);
      out.push(`  报错：${err.header}`);
      if (err.frames.length) {
        const previewFrames = err.frames.slice(0, 3).map((f) =>
          `${f.is_vanilla_sts2 ? '[原版]' : '[外部/Mod]'} ${f.assembly_or_namespace}.${f.class_name}.${f.method_name}`,
        );
        out.push(`  首帧堆栈：${previewFrames.join(' <- ')}`);
      }
    }
  }

  out.push('');
  out.push('三、可疑归因初筛（非原版命名空间）：');
  out.push(suspectMods.size ? `  ${[...suspectMods].join('、')}` : '  (异常堆栈中未发现明显的第三方 Mod 命名空间)');

  const text = out.join('\n');
  return text.length > MAX_OUTPUT_CHARS ? `${text.slice(0, MAX_OUTPUT_CHARS)}\n...(已截断至 ${MAX_OUTPUT_CHARS} 字符)` : text;
}

function formatRead(logId: string, lines: readonly string[], startLine = 1, endLine?: number): string {
  const total = lines.length;
  const start = Math.max(1, Math.floor(startLine));
  if (start > total) {
    return `【读取游戏日志】log_id=${logId}（共 ${total} 行）：start_line=${start} 超出文件行数范围。`;
  }
  const requestedEnd = endLine !== undefined ? Math.floor(endLine) : start + DEFAULT_READ_LINES - 1;
  const cappedEnd = Math.min(total, Math.max(start, requestedEnd), start + MAX_READ_LINES - 1);

  const out: string[] = [];
  let charCount = 0;
  let finalEnd = cappedEnd;
  let charCapped = false;

  for (let ln = start; ln <= cappedEnd; ln++) {
    const row = `L${ln}: ${lines[ln - 1]}`;
    if (charCount + row.length + 1 > MAX_OUTPUT_CHARS - 200) {
      charCapped = true;
      finalEnd = ln - 1;
      break;
    }
    out.push(row);
    charCount += row.length + 1;
  }

  const header = `【读取游戏日志】log_id=${logId}（L${start}~L${finalEnd} / 共 ${total} 行）`;
  const footer = charCapped
    ? `\n提示：触发 ${MAX_OUTPUT_CHARS} 字符上限，截断至 L${finalEnd}。`
    : finalEnd < total
      ? `\n提示：如需继续读取后续内容，可传入 start_line=${finalEnd + 1}。`
      : '';
  return `${header}\n${out.join('\n')}${footer}`;
}

function formatGrep(
  logId: string,
  lines: readonly string[],
  pattern: string,
  isRegex = false,
  maxResults = DEFAULT_GREP_RESULTS,
): string {
  const limit = Math.min(Math.max(1, Math.floor(maxResults)), MAX_GREP_RESULTS);
  let matcher: (line: string) => boolean;
  if (isRegex) {
    let re: RegExp;
    try {
      re = new RegExp(pattern, 'iu');
    } catch (err) {
      throw new Error(`无效的正则表达式：${err instanceof Error ? err.message : String(err)}`);
    }
    matcher = (line) => re.test(line);
  } else {
    const lower = pattern.toLowerCase();
    matcher = (line) => line.toLowerCase().includes(lower);
  }

  const hitIndexes: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (matcher(lines[i]!)) {
      hitIndexes.push(i);
      if (hitIndexes.length >= limit) break;
    }
  }

  if (!hitIndexes.length) {
    return `【检索游戏日志】log_id=${logId}｜关键词："${pattern}"｜未匹配到任何行。`;
  }

  const chunks: string[] = [];
  let totalChars = 0;
  let truncated = false;

  for (const idx of hitIndexes) {
    const ctxStart = Math.max(0, idx - 2);
    const ctxEnd = Math.min(lines.length - 1, idx + 2);
    const block: string[] = [];
    for (let j = ctxStart; j <= ctxEnd; j++) {
      const prefix = j === idx ? '>' : ' ';
      block.push(`${prefix} L${j + 1}: ${lines[j]}`);
    }
    const rendered = block.join('\n');
    if (totalChars + rendered.length + 5 > MAX_OUTPUT_CHARS - 200) {
      truncated = true;
      break;
    }
    chunks.push(rendered);
    totalChars += rendered.length + 5;
  }

  const header = `【检索游戏日志】log_id=${logId}｜关键词："${pattern}"｜命中 ${hitIndexes.length} 处（展示 ${chunks.length} 处，含前后 2 行上下文）：`;
  const footer = truncated ? `\n提示：结果已达 ${MAX_OUTPUT_CHARS} 字符上限，请缩小关键词范围。` : '';
  return `${header}\n${chunks.join('\n---\n')}${footer}`;
}

function formatStackFrames(logId: string, lines: readonly string[], errorIndex = 0): string {
  const exceptions = extractAggregatedExceptions(lines);
  if (!exceptions.length) {
    return `【调用栈解析】log_id=${logId} 中未识别到可解析的异常块。`;
  }
  const idx = Math.floor(errorIndex);
  if (idx < 0 || idx >= exceptions.length) {
    return `【调用栈解析】error_index=${idx} 超出范围（当前共识别 ${exceptions.length} 类异常，有效范围 0~${exceptions.length - 1}）。`;
  }

  const target = exceptions[idx]!;
  const payload = {
    log_id: logId,
    error_index: target.error_index,
    is_first_exception: target.error_index === 0,
    first_line: target.first_line,
    last_line: target.last_line,
    repeat_count: target.count,
    header: target.header,
    frames: target.frames,
  };
  const json = JSON.stringify(payload, null, 2);
  return json.length > MAX_OUTPUT_CHARS ? `${json.slice(0, MAX_OUTPUT_CHARS)}\n...` : json;
}

/** 创建 game_log_inspect 只读取证工具。 */
export function createGameLogInspectTool(options: GameLogInspectOptions): ToolDef {
  return {
    ...GAME_LOG_INSPECT_DECL,
    handler: async (args, context) => {
      if (!Number.isSafeInteger(options.characterId) || (options.characterId ?? 0) <= 0
        || (context.scope && context.scope.characterId !== String(options.characterId))) {
        return { text: '当前角色没有日志排查工具权限。', failed: true };
      }
      if (context.scope && context.scope.conversationId !== 'sts2:solo'
        && !/^qq_(?:group|private):[1-9]\d{0,19}$/u.test(context.scope.conversationId)) {
        return { text: '当前会话不支持日志排查工具。', failed: true };
      }

      const action = String(args.action ?? '');
      const logId = String(args.log_id ?? '').trim();
      if (!LOG_ID_REGEX.test(logId) || logId.includes('..')) {
        return { text: `非法的 log_id 格式：${logId}`, failed: true };
      }

      const filePath = resolveGameLogPath(logId, options);
      if (!filePath) {
        return { text: `未找到 log_id=${logId} 对应的缓存日志文件（可能已过期被清理或尚未接收）。`, failed: true };
      }

      const raw = readTextFile(filePath);
      const lines = raw.split(/\r?\n/u);

      try {
        switch (action) {
          case 'summary':
            return { text: formatSummary(logId, lines) };
          case 'read':
            return {
              text: formatRead(
                logId,
                lines,
                typeof args.start_line === 'number' ? args.start_line : 1,
                typeof args.end_line === 'number' ? args.end_line : undefined,
              ),
            };
          case 'grep': {
            const pattern = String(args.pattern ?? '');
            if (pattern.trim().length < 2 || pattern.trim().length > 200) {
              return { text: 'grep 操作必须提供长度在 2~200 之间的 pattern。', failed: true };
            }
            return {
              text: formatGrep(
                logId,
                lines,
                pattern,
                Boolean(args.is_regex),
                typeof args.max_results === 'number' ? args.max_results : DEFAULT_GREP_RESULTS,
              ),
            };
          }
          case 'stack_frames':
            return {
              text: formatStackFrames(
                logId,
                lines,
                typeof args.error_index === 'number' ? args.error_index : 0,
              ),
            };
          default:
            return { text: `不支持的操作 action: ${action}`, failed: true };
        }
      } catch (err) {
        return {
          text: `日志分析失败：${err instanceof Error ? err.message : String(err)}`,
          failed: true,
        };
      }
    },
  };
}
