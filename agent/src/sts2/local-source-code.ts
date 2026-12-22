/**
 * STS2 本地反编译 C# 源码检索引擎。
 * 提供 list / locate / grep / outline / read_method / read 六种只读动作，含路径穿越防护与纯 Node 回退。
 */
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { readTextFile } from '../compat/util.ts';

const IGNORED_DIRS = new Set(['.git', 'bin', 'obj', 'node_modules', '.vs', '.vscode']);
const CONTROL_KEYWORDS = new Set([
  'if', 'for', 'foreach', 'while', 'switch', 'catch', 'lock', 'using', 'fixed',
  'sizeof', 'typeof', 'nameof', 'return', 'new', 'throw', 'await', 'when',
]);

const SYSTEM_CONCEPT_ALIASES = [
  { zh: ['极速', '极速模式', '快节奏'], en: ['Blitz'] },
  { zh: ['恐惧', '恐惧模式'], en: ['Dread'] },
  { zh: ['商店', '商人', '买牌', '删牌'], en: ['Merchant', 'MerchantInventory', 'Shop'] },
  { zh: ['宝箱', '宝箱房'], en: ['Treasure', 'TreasureRoom', 'TreasureRelicPicking'] },
  { zh: ['奖励', '掉落', '战斗奖励'], en: ['Rewards', 'RewardsSet', 'CombatRoom'] },
  { zh: ['抓袋', '遗物池', '遗物袋'], en: ['RelicGrabBag', 'SharedRelicGrabBag', 'RelicFactory'] },
  { zh: ['随机', '随机流', '随机数', 'rng'], en: ['RunRngType', 'PlayerRng', 'Rng'] },
  { zh: ['钩子', '时序', '触发顺序', '优先级'], en: ['Hook'] },
  { zh: ['进阶', '难度'], en: ['Ascension'] },
  { zh: ['修饰器', '自定义模式', '词条'], en: ['Modifier', 'Modifiers', 'GameMode'] },
  { zh: ['游戏模式', '模式'], en: ['GameMode'] },
  { zh: ['药水'], en: ['Potion', 'PotionFactory'] },
  { zh: ['遗物'], en: ['Relic', 'RelicFactory'] },
  { zh: ['卡牌', '卡池'], en: ['Card', 'CardFactory', 'CardPool'] },
  { zh: ['事件', '问号'], en: ['Event', 'Events'] },
  { zh: ['怪物', '遭遇', '精英', 'boss'], en: ['Monster', 'Encounter'] },
];

const CORE_NAMESPACE_GUIDE = [
  {
    group: '局内运行与游戏模式',
    dirs: [
      ['MegaCrit.Sts2.Core.Runs', '局内状态 RunState、GameMode、抓袋'],
      ['MegaCrit.Sts2.Core.Entities.Rngs', 'RNG 随机流枚举 RunRngType 与 PlayerRng'],
      ['MegaCrit.Sts2.Core.Odds', '稀有度与掉落概率计算'],
    ],
  },
  {
    group: '房间、商店与奖励生成',
    dirs: [
      ['MegaCrit.Sts2.Core.Entities.Merchant', '商店货架、价格与商品生成'],
      ['MegaCrit.Sts2.Core.Rooms', '战斗/宝箱/商店/事件房间入口'],
      ['MegaCrit.Sts2.Core.Rewards', '战后奖励集合与遗物/卡牌/药水奖励'],
      ['MegaCrit.Sts2.Core.Factories', '卡牌/遗物/药水工厂'],
      ['MegaCrit.Sts2.Core.Entities.TreasureRelicPicking', '宝箱遗物挑选与多人同步'],
    ],
  },
  {
    group: '钩子调度与具体实体实现',
    dirs: [
      ['MegaCrit.Sts2.Core.Hooks', '全局钩子派发顺序与可拦截钩子'],
      ['MegaCrit.Sts2.Core.Models.Relics', '全部遗物实现类'],
      ['MegaCrit.Sts2.Core.Models.Events', '全部事件实现类'],
      ['MegaCrit.Sts2.Core.Models.Powers', '全部能力/状态实现类'],
      ['MegaCrit.Sts2.Core.Models.Cards', '全部卡牌实现类'],
      ['MegaCrit.Sts2.Core.Models.Modifiers', '自定义/特殊修饰器实现类'],
    ],
  },
];

export interface Sts2SourceCorpusEntryRef {
  id: string;
  title: string;
  source_paths?: string[];
}

export interface Sts2SourceCodeActionArgs {
  action: 'list' | 'locate' | 'grep' | 'outline' | 'read_method' | 'read';
  query?: string;
  dir?: string;
  name_filter?: string;
  pattern?: string;
  is_regex?: boolean;
  case_sensitive?: boolean;
  max_results?: number;
  path?: string;
  method_name?: string;
  occurrence?: number;
  start_line?: number;
  end_line?: number;
}

export interface Sts2SourceCodeResult {
  action: Sts2SourceCodeActionArgs['action'];
  found?: boolean;
  files?: string[];
  [key: string]: unknown;
}

function resolveSafePath(
  rootDir: string,
  userPath = '',
  { mustBeCs = false, allowDir = false }: { mustBeCs?: boolean; allowDir?: boolean } = {},
) {
  if (!existsSync(rootDir)) {
    throw new Error(`STS2 源码根目录不存在：${rootDir}，请检查配置 worlds.sts2.sourceCodeDir 或 STS2_SOURCE_ROOT。`);
  }
  const normalized = String(userPath || '').replace(/^[\\/]+/u, '');
  const resolved = path.resolve(rootDir, normalized);
  const rel = path.relative(rootDir, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`路径越界非法：${userPath}`);
  }
  if (!existsSync(resolved)) {
    throw new Error(`路径不存在：${normalized || '/'}`);
  }
  const stat = statSync(resolved);
  if (stat.isDirectory()) {
    if (!allowDir) throw new Error(`目标是目录，预期为 .cs 文件：${normalized}`);
  } else if (stat.isFile() && mustBeCs && !resolved.toLowerCase().endsWith('.cs')) {
    throw new Error(`仅允许访问 C# 源码文件 (.cs)：${normalized}`);
  }
  return { resolved, rel: rel.replace(/\\/gu, '/') };
}

function compressSourceLine(line: string): string {
  return line.replace(/^[ \t]+/u, indent => {
    const spaces = indent.replace(/\t/gu, '    ').length;
    return ' '.repeat(Math.floor(spaces / 4) + (spaces % 4));
  });
}

function formatSourceLinesSlice(lines: string[], start: number, end: number, maxChars = 5500) {
  const formattedLines: string[] = [];
  let totalChars = 0;
  let charTruncated = false;
  let finalEnd = Math.min(end, lines.length);

  for (let i = start; i <= finalEnd; i++) {
    const lineText = lines[i - 1];
    if (lineText.trim() === '') continue;
    const formatted = `L${i}: ${compressSourceLine(lineText)}`;
    if (totalChars + formatted.length + 1 > maxChars) {
      charTruncated = true;
      finalEnd = i - 1;
      break;
    }
    formattedLines.push(formatted);
    totalChars += formatted.length + 1;
  }

  return { content: formattedLines.join('\n'), finalEnd, charTruncated, lineCount: formattedLines.length };
}

/** 剥离注释与字符串字面量，保留括号与预处理标记用于安全扫描 C# 方法边界。 */
function maskCSharpSource(raw: string): { masked: string; lineHasConditional: Set<number> } {
  const out: string[] = [];
  const lineHasConditional = new Set<number>();
  const n = raw.length;
  let i = 0;
  let line = 1;

  const pushMask = (ch: string) => {
    if (ch === '\n') { line++; out.push('\n'); }
    else if (ch === '\r') { out.push('\r'); }
    else { out.push(' '); }
  };

  while (i < n) {
    const ch = raw[i];
    const next = raw[i + 1];
    if (ch === '#') {
      let j = i - 1;
      while (j >= 0 && (raw[j] === ' ' || raw[j] === '\t')) j--;
      if (j < 0 || raw[j] === '\n') {
        if (/^#\s*(?:if|elif|else|endif)\b/u.test(raw.slice(i))) lineHasConditional.add(line);
        while (i < n && raw[i] !== '\n') pushMask(raw[i++]);
        continue;
      }
    }
    if (ch === '/' && next === '/') {
      while (i < n && raw[i] !== '\n') pushMask(raw[i++]);
      continue;
    }
    if (ch === '/' && next === '*') {
      pushMask(raw[i++]); pushMask(raw[i++]);
      while (i < n && !(raw[i] === '*' && raw[i + 1] === '/')) pushMask(raw[i++]);
      if (i < n) { pushMask(raw[i++]); pushMask(raw[i++]); }
      continue;
    }
    if (ch === '$' || ch === '@' || ch === '"') {
      let dollarCount = 0;
      let scan = i;
      while (scan < n && raw[scan] === '$') { dollarCount++; scan++; }
      let quoteCount = 0;
      while (scan + quoteCount < n && raw[scan + quoteCount] === '"') quoteCount++;
      if (quoteCount >= 3 && (dollarCount > 0 || scan === i)) {
        for (let k = 0; k < dollarCount + quoteCount; k++) pushMask(raw[i++]);
        while (i < n) {
          if (raw[i] === '"') {
            let closeQuotes = 0;
            while (i + closeQuotes < n && raw[i + closeQuotes] === '"') closeQuotes++;
            for (let k = 0; k < closeQuotes; k++) pushMask(raw[i++]);
            if (closeQuotes >= quoteCount) break;
            continue;
          }
          pushMask(raw[i++]);
        }
        continue;
      }
      if ((raw[i] === '@' && raw[i + 1] === '"') || (raw[i] === '$' && raw[i + 1] === '@' && raw[i + 2] === '"')) {
        if (raw[i] === '$') pushMask(raw[i++]);
        pushMask(raw[i++]); pushMask(raw[i++]);
        while (i < n) {
          if (raw[i] === '"') {
            pushMask(raw[i++]);
            if (i < n && raw[i] === '"') { pushMask(raw[i++]); continue; }
            break;
          }
          pushMask(raw[i++]);
        }
        continue;
      }
      if (raw[i] === '$' && raw[i + 1] === '"') pushMask(raw[i++]);
      if (raw[i] === '"') {
        pushMask(raw[i++]);
        while (i < n) {
          if (raw[i] === '\\') { pushMask(raw[i++]); if (i < n) pushMask(raw[i++]); continue; }
          if (raw[i] === '"') { pushMask(raw[i++]); break; }
          pushMask(raw[i++]);
        }
        continue;
      }
    }
    if (ch === '\'') {
      pushMask(raw[i++]);
      while (i < n) {
        if (raw[i] === '\\') { pushMask(raw[i++]); if (i < n) pushMask(raw[i++]); continue; }
        if (raw[i] === '\'') { pushMask(raw[i++]); break; }
        if (raw[i] === '\n') break;
        pushMask(raw[i++]);
      }
      continue;
    }
    if (ch === '\n') line++;
    out.push(ch);
    i++;
  }

  return { masked: out.join(''), lineHasConditional };
}

function extractFileOutline(raw: string) {
  const rawLines = raw.split(/\r?\n/u);
  const { masked, lineHasConditional } = maskCSharpSource(raw);
  const maskedLines = masked.split(/\r?\n/u);

  const items: Array<{ line: number; kind: string; text: string }> = [];
  let depth = 0;
  const typeDepths = new Set<number>();
  const ifDepthStack: number[] = [];
  let pendingTypeDecl = false;

  for (let idx = 0; idx < rawLines.length; idx++) {
    const lineNum = idx + 1;
    if (lineHasConditional.has(lineNum)) {
      const condText = rawLines[idx].trim();
      if (/^#\s*if\b/u.test(condText)) ifDepthStack.push(depth);
      else if (/^#\s*(?:else|elif)\b/u.test(condText) && ifDepthStack.length) depth = ifDepthStack.at(-1)!;
      else if (/^#\s*endif\b/u.test(condText) && ifDepthStack.length) ifDepthStack.pop();
    }
    const mLine = maskedLines[idx];
    const trimmed = mLine.trim();
    const rawTrimmed = compressSourceLine(rawLines[idx]).trim();

    if (trimmed && !trimmed.startsWith('using ') && !trimmed.startsWith('namespace ') && !trimmed.startsWith('[')) {
      const inTypeBody = typeDepths.has(depth);
      const isTopOrNs = depth === 0 || (depth === 1 && typeDepths.size === 0);
      const typeMatch = trimmed.match(/^(?:(?:public|private|protected|internal|static|sealed|abstract|partial|readonly|ref|unsafe|new)\s+)*(?:class|struct|interface|enum|record(?:\s+class|\s+struct)?)\s+[A-Za-z_]\w*/u);
      if (typeMatch && (isTopOrNs || inTypeBody)) {
        items.push({ line: lineNum, kind: 'type', text: `L${lineNum}: ${rawTrimmed.replace(/\s*\{.*$/u, '').trim()}` });
        pendingTypeDecl = true;
      } else if (inTypeBody && !pendingTypeDecl) {
        const hasParens = /\(/u.test(trimmed) && !/^\s*(?:get|set|init|add|remove)\b/u.test(trimmed);
        const firstWord = trimmed.match(/^([A-Za-z_]\w*)\s*\(/u)?.[1];
        if (!firstWord || !CONTROL_KEYWORDS.has(firstWord)) {
          if (hasParens && !trimmed.includes('=') && !trimmed.endsWith(',')) {
            items.push({ line: lineNum, kind: 'method', text: `L${lineNum}: ${rawTrimmed.replace(/\s*(?:\{.*|=>.*)$/u, '').trim()}` });
          } else if (hasParens && trimmed.includes('=>')) {
            items.push({ line: lineNum, kind: 'method', text: `L${lineNum}: ${rawTrimmed.replace(/\s*=>.*$/u, '').trim()}` });
          } else if (/^(?:public|protected|internal|private|const|static|readonly|override|virtual|abstract|required)\b/u.test(trimmed)
            && !trimmed.startsWith('return ') && !trimmed.startsWith('throw ')) {
            items.push({ line: lineNum, kind: 'member', text: `L${lineNum}: ${rawTrimmed.replace(/\s*(?:\{.*|=>.*)$/u, '').trim()}` });
          }
        }
      }
    }

    for (const ch of mLine) {
      if (ch === '{') {
        depth++;
        if (pendingTypeDecl) { typeDepths.add(depth); pendingTypeDecl = false; }
      } else if (ch === '}') {
        typeDepths.delete(depth);
        depth = Math.max(0, depth - 1);
      }
    }
  }

  return { items, totalLines: rawLines.length, rawLines, maskedLines, lineHasConditional };
}

function collectCsFiles(dirPath: string, rootDir: string, out: Array<{ full: string; rel: string; name: string }> = []) {
  for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      collectCsFiles(full, rootDir, out);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.cs')) {
      const rel = path.relative(rootDir, full).replace(/\\/gu, '/');
      out.push({ full, rel, name: entry.name.slice(0, -3) });
    }
  }
  return out;
}

function listSourceDir(rootDir: string, dir = '', nameFilter = ''): Sts2SourceCodeResult {
  const { resolved, rel } = resolveSafePath(rootDir, dir, { allowDir: true });
  const items: string[] = [];
  for (const entry of readdirSync(resolved, { withFileTypes: true })) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    if (entry.isDirectory()) items.push(`${entry.name}/`);
    else if (entry.isFile() && entry.name.toLowerCase().endsWith('.cs')) items.push(entry.name);
  }
  items.sort((a, b) => a.localeCompare(b));
  const filtered = nameFilter ? items.filter(name => name.toLowerCase().includes(nameFilter.toLowerCase())) : items;
  const sliced = filtered.slice(0, 80);
  const truncated = filtered.length > 80;
  let navigation: string | undefined;
  if (!rel && !nameFilter && filtered.some(n => n.startsWith('MegaCrit.Sts2.Core.'))) {
    const sections = CORE_NAMESPACE_GUIDE.map(sec =>
      `【${sec.group}】\n` + sec.dirs.map(([d, desc]) => `  - ${d}/  (${desc})`).join('\n'),
    );
    navigation = `【杀戮尖塔2 核心源码导航】\n${sections.join('\n\n')}`;
  }
  return {
    action: 'list',
    dir: rel || '/',
    total: filtered.length,
    returned_count: sliced.length,
    truncated,
    items: sliced,
    navigation,
    message: truncated && !navigation ? `共匹配 ${filtered.length} 项，已截断返回前 80 项。` : undefined,
  };
}

function locateSourceCode(
  rootDir: string,
  query: string,
  corpusEntries: readonly Sts2SourceCorpusEntryRef[] = [],
): Sts2SourceCodeResult {
  const rawQuery = query.trim();
  if (!rawQuery) throw new Error('locate 操作必须提供 query 参数。');
  if (!existsSync(rootDir)) throw new Error(`STS2 源码根目录不存在：${rootDir}`);

  const files = collectCsFiles(rootDir, rootDir);
  const zhToEn = new Map<string, Set<string>>();
  const addPair = (zh: string, enList: string[]) => {
    const key = zh.replace(/[^\p{Script=Han}A-Za-z0-9]+/gu, '').toLowerCase();
    if (key.length < 2 || key.length > 16) return;
    let set = zhToEn.get(key);
    if (!set) { set = new Set(); zhToEn.set(key, set); }
    for (const en of enList) if (en.length >= 3) set.add(en);
  };
  for (const item of SYSTEM_CONCEPT_ALIASES) for (const zh of item.zh) addPair(zh, item.en);
  for (const entry of corpusEntries) {
    if (entry.title && entry.id) {
      const pascal = entry.id.split('_').filter(Boolean).map(s => s[0] + s.slice(1).toLowerCase()).join('');
      addPair(entry.title, [pascal, entry.id]);
    }
  }

  const compactZh = rawQuery.replace(/[^\p{Script=Han}A-Za-z0-9]+/gu, '').toLowerCase();
  const terms = new Set<string>(rawQuery.match(/[A-Za-z][A-Za-z0-9_]{1,}/gu) ?? []);
  for (const [zh, enSet] of zhToEn) {
    if (compactZh.includes(zh)) for (const en of enSet) terms.add(en);
  }
  const termList = [...terms];
  const scoreFiles = (candidates: string[], exactWeight: number, nameWeight: number, relWeight: number) =>
    files.map(file => {
      const lowerName = file.name.toLowerCase();
      const lowerRel = file.rel.toLowerCase();
      let score = 0;
      let hitCount = 0;
      for (const term of candidates) {
        const lt = term.toLowerCase();
        if (lowerName === lt) { score += exactWeight; hitCount++; }
        else if (lowerName.includes(lt)) { score += nameWeight; hitCount++; }
        else if (lowerRel.includes(lt)) { score += relWeight; hitCount++; }
      }
      return { ...file, score, hitCount };
    });

  let scored = scoreFiles(termList, 100, 45, 20)
    .filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score || a.rel.localeCompare(b.rel))
    .slice(0, 10);

  // 未直接命中时按驼峰/下划线拆词兜底（如 UnknownRoomOdds -> Unknown + Odds 命中 UnknownMapPointOdds.cs）。
  if (!scored.length) {
    const splitTerms = [...new Set(
      termList.flatMap(term => term
        .replace(/([a-z0-9])([A-Z])/gu, '$1 $2')
        .split(/[_\s-]+/u)
        .map(part => part.trim())
        .filter(part => part.length >= 3)),
    )];
    if (splitTerms.length >= 2) {
      scored = scoreFiles(splitTerms, 40, 25, 10)
        .filter(item => item.hitCount >= 2)
        .sort((a, b) => b.score - a.score || a.rel.localeCompare(b.rel))
        .slice(0, 10);
    }
  }

  const lines = scored.length
    ? scored.map(item => `- ${item.rel} (匹配分 ${item.score})`)
    : ['未直接定位到精确类名文件，请使用 list 或 grep 进一步检索。'];
  return {
    action: 'locate',
    query: rawQuery,
    files: scored.map(item => item.rel),
    content: lines.join('\n'),
  };
}

function outlineSourceFile(rootDir: string, userPath: string, maxChars = 4000): Sts2SourceCodeResult {
  const { resolved, rel } = resolveSafePath(rootDir, userPath, { mustBeCs: true });
  const raw = readTextFile(resolved);
  const { items, totalLines } = extractFileOutline(raw);
  const chosen: string[] = [];
  let totalChars = 0;
  let truncated = false;
  let lastLine = 0;
  for (const item of items) {
    if (totalChars + item.text.length + 1 > maxChars) { truncated = true; break; }
    chosen.push(item.text);
    totalChars += item.text.length + 1;
    lastLine = item.line;
  }
  return {
    action: 'outline',
    path: rel,
    total_lines: totalLines,
    item_count: chosen.length,
    truncated,
    content: chosen.length ? chosen.join('\n') : '(未提取到类型或成员签名)',
    message: truncated ? `[outline 已达 ${maxChars} 字符上限，已展示至第 L${lastLine} 行，可用 read(path, start_line=${lastLine + 1}) 查看后续]` : undefined,
  };
}

function readMethodFromFile(rootDir: string, userPath: string, methodName: string, occurrence = 1): Sts2SourceCodeResult {
  const targetName = methodName.trim();
  const occ = Math.max(1, Math.floor(occurrence) || 1);
  const { resolved, rel } = resolveSafePath(rootDir, userPath, { mustBeCs: true });
  const raw = readTextFile(resolved);
  const { rawLines, maskedLines, lineHasConditional } = extractFileOutline(raw);
  const escaped = targetName.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const methodDeclRe = new RegExp(`\\b${escaped}\\s*(?:<[^>()]*>)?\\s*\\(`, 'u');

  const overloads: number[] = [];
  let depth = 0;
  const typeDepths = new Set<number>();
  const ifDepthStack: number[] = [];
  let pendingTypeDecl = false;

  for (let idx = 0; idx < maskedLines.length; idx++) {
    const lineNum = idx + 1;
    if (lineHasConditional.has(lineNum)) {
      const condText = rawLines[idx].trim();
      if (/^#\s*if\b/u.test(condText)) ifDepthStack.push(depth);
      else if (/^#\s*(?:else|elif)\b/u.test(condText) && ifDepthStack.length) depth = ifDepthStack.at(-1)!;
      else if (/^#\s*endif\b/u.test(condText) && ifDepthStack.length) ifDepthStack.pop();
    }
    const trimmed = maskedLines[idx].trim();
    const inTypeBody = typeDepths.has(depth);
    if (trimmed) {
      if (/^(?:(?:public|private|protected|internal|static|sealed|abstract|partial|readonly|ref|unsafe|new)\s+)*(?:class|struct|interface|enum|record(?:\s+class|\s+struct)?)\s+[A-Za-z_]\w*/u.test(trimmed)) {
        pendingTypeDecl = true;
      } else if (inTypeBody && !pendingTypeDecl && methodDeclRe.test(trimmed)) {
        const firstWord = trimmed.match(/^([A-Za-z_]\w*)\s*\(/u)?.[1];
        if (!(firstWord && CONTROL_KEYWORDS.has(firstWord)) && !/^\s*(?:return|throw|new)\b/u.test(trimmed)) {
          overloads.push(lineNum);
        }
      }
    }
    for (const ch of maskedLines[idx]) {
      if (ch === '{') {
        depth++;
        if (pendingTypeDecl) { typeDepths.add(depth); pendingTypeDecl = false; }
      } else if (ch === '}') {
        typeDepths.delete(depth);
        depth = Math.max(0, depth - 1);
      }
    }
  }

  if (overloads.length === 0) {
    const outline = outlineSourceFile(rootDir, userPath, 3000);
    return {
      action: 'read_method',
      path: rel,
      method_name: targetName,
      found: false,
      total_lines: rawLines.length,
      content: `未在 ${rel} 中找到方法 "${targetName}"。\n\n【文件结构摘要 outline】\n${String(outline.content)}`,
      message: outline.message,
    };
  }
  if (occ > overloads.length) {
    return {
      action: 'read_method',
      path: rel,
      method_name: targetName,
      found: false,
      total_lines: rawLines.length,
      content: `在 ${rel} 中共找到 ${overloads.length} 个 "${targetName}" 重载（${overloads.map(l => `L${l}`).join(', ')}），请求的 occurrence=${occ} 超出范围。`,
    };
  }

  const startLine = overloads[occ - 1];
  let braceDepth = 0;
  let seenOpenBrace = false;
  let seenArrow = false;
  let parenDepth = 0;
  let endLine: number | null = null;
  let fallbackTriggered = false;

  for (let lineIdx = startLine - 1; lineIdx < maskedLines.length; lineIdx++) {
    const lineNum = lineIdx + 1;
    if (lineHasConditional.has(lineNum) && /^#\s*(?:else|elif)\b/u.test(rawLines[lineIdx].trim())) {
      fallbackTriggered = true;
      break;
    }
    const mLine = maskedLines[lineIdx];
    for (let k = 0; k < mLine.length; k++) {
      const ch = mLine[k];
      if (!seenOpenBrace) {
        if (ch === '(') parenDepth++;
        else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
        else if (ch === '=' && mLine[k + 1] === '>' && parenDepth === 0) { seenArrow = true; k++; }
        else if (ch === ';' && parenDepth === 0) { endLine = lineNum; break; }
        else if (ch === '{' && parenDepth === 0 && !seenArrow) { seenOpenBrace = true; braceDepth = 1; }
      } else {
        if (ch === '{') braceDepth++;
        else if (ch === '}') {
          braceDepth--;
          if (braceDepth === 0) { endLine = lineNum; break; }
          if (braceDepth < 0) { fallbackTriggered = true; break; }
        }
      }
    }
    if (endLine !== null || fallbackTriggered) break;
  }
  if (endLine === null || braceDepth !== 0 || endLine - startLine + 1 > 120) fallbackTriggered = true;

  const overloadNotice = overloads.length > 1
    ? `[共找到 ${overloads.length} 个重载：${overloads.map(l => `L${l}`).join(', ')}；当前展示第 ${occ} 个]`
    : undefined;

  if (!fallbackTriggered && endLine !== null) {
    const slice = formatSourceLinesSlice(rawLines, startLine, endLine, 5500);
    if (!slice.charTruncated && slice.lineCount <= 120) {
      return {
        action: 'read_method',
        path: rel,
        method_name: targetName,
        occurrence: occ,
        overload_count: overloads.length,
        found: true,
        fallback: false,
        start_line: startLine,
        end_line: endLine,
        total_lines: rawLines.length,
        content: slice.content,
        message: overloadNotice,
      };
    }
  }

  const slice = formatSourceLinesSlice(rawLines, startLine, Math.min(rawLines.length, startLine + 69), 5500);
  const notice = `[方法较长或含条件编译，已展示 L${startLine}-L${slice.finalEnd}，可用 read(path, start_line=${slice.finalEnd + 1}) 续读]`;
  return {
    action: 'read_method',
    path: rel,
    method_name: targetName,
    occurrence: occ,
    overload_count: overloads.length,
    found: true,
    fallback: true,
    start_line: startLine,
    end_line: slice.finalEnd,
    total_lines: rawLines.length,
    content: slice.content,
    message: [overloadNotice, notice].filter(Boolean).join('\n'),
  };
}

function readSourceFile(rootDir: string, userPath: string, startLine = 1, endLine?: number): Sts2SourceCodeResult {
  const { resolved, rel } = resolveSafePath(rootDir, userPath, { mustBeCs: true });
  const lines = readTextFile(resolved).split(/\r?\n/u);
  const totalLines = lines.length;
  const start = Math.max(1, Math.floor(startLine) || 1);
  if (start > totalLines) {
    return {
      action: 'read',
      path: rel,
      total_lines: totalLines,
      start_line: start,
      end_line: start,
      lines_read: 0,
      truncated: false,
      content: `[文件仅有 ${totalLines} 行，start_line ${start} 超出范围]`,
    };
  }
  const requestedEnd = endLine !== undefined && endLine >= start ? Math.floor(endLine) : start + 69;
  const maxAllowedEnd = start + 119;
  const autoCapped = requestedEnd > maxAllowedEnd;
  const formatted = formatSourceLinesSlice(lines, start, Math.min(autoCapped ? maxAllowedEnd : requestedEnd, totalLines), 5500);
  const truncated = autoCapped || formatted.charTruncated || formatted.finalEnd < totalLines;
  const message = truncated
    ? `当前已读取至第 ${formatted.finalEnd} 行（文件共 ${totalLines} 行），可传 start_line: ${formatted.finalEnd + 1} 续读。`
    : undefined;
  return {
    action: 'read',
    path: rel,
    total_lines: totalLines,
    start_line: start,
    end_line: formatted.finalEnd,
    lines_read: formatted.finalEnd - start + 1,
    truncated,
    content: formatted.content,
    message,
  };
}

function nodeGrep(
  targetDir: string,
  rootDir: string,
  pattern: string,
  isRegex: boolean,
  caseSensitive: boolean,
  maxResults: number,
) {
  const csFiles = collectCsFiles(targetDir, rootDir);
  let matcher: (line: string) => boolean;
  if (isRegex) {
    const regex = new RegExp(pattern, caseSensitive ? 'u' : 'iu');
    matcher = line => regex.test(line);
  } else {
    const q = caseSensitive ? pattern : pattern.toLowerCase();
    matcher = line => (caseSensitive ? line : line.toLowerCase()).includes(q);
  }
  const results: string[] = [];
  let totalChars = 0;
  let truncated = false;
  for (const file of csFiles) {
    if (results.length >= maxResults || totalChars >= 6000) { truncated = true; break; }
    let content = '';
    try { content = readTextFile(file.full); } catch { continue; }
    const lines = content.split(/\r?\n/u);
    for (let i = 0; i < lines.length; i++) {
      if (!matcher(lines[i])) continue;
      let trimmed = lines[i].trim();
      if (trimmed.length > 150) trimmed = `${trimmed.slice(0, 150)}...`;
      const row = `${file.rel}:${i + 1}: ${trimmed}`;
      if (totalChars + row.length + 1 > 6000 || results.length >= maxResults) { truncated = true; break; }
      results.push(row);
      totalChars += row.length + 1;
    }
  }
  return { results, truncated };
}

async function rgGrep(
  targetDir: string,
  rootDir: string,
  pattern: string,
  isRegex: boolean,
  caseSensitive: boolean,
  maxResults: number,
) {
  return await new Promise<{ results: string[]; truncated: boolean }>((resolve, reject) => {
    const args = ['--glob', '*.cs', '--no-heading', '--line-number', '--color', 'never', '--max-count', String(maxResults)];
    if (!isRegex) args.push('-F');
    if (!caseSensitive) args.push('-i');
    args.push('--', pattern, targetDir);
    const child = spawn('rg', args, { shell: false, timeout: 5000, windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += String(chunk); });
    child.stderr.on('data', chunk => { stderr += String(chunk); });
    child.on('error', reject);
    child.on('close', code => {
      if (code === 2) { reject(new Error(stderr || 'ripgrep failed')); return; }
      const results: string[] = [];
      let totalChars = 0;
      let truncated = false;
      for (const line of stdout.split(/\r?\n/u).filter(Boolean)) {
        const m = line.match(/^([^:]+):(\d+):(.*)$/u);
        if (!m) continue;
        const rel = path.relative(rootDir, path.resolve(targetDir, m[1])).replace(/\\/gu, '/');
        let trimmed = m[3].trim();
        if (trimmed.length > 150) trimmed = `${trimmed.slice(0, 150)}...`;
        const row = `${rel}:${m[2]}: ${trimmed}`;
        if (totalChars + row.length + 1 > 6000 || results.length >= maxResults) { truncated = true; break; }
        results.push(row);
        totalChars += row.length + 1;
      }
      resolve({ results, truncated });
    });
  });
}

const looksLikeRegexPattern = (pattern: string): boolean =>
  /(?:^|[^\\])\|/u.test(pattern) || /\\[.()[\]{}+*?^$dwsb]/u.test(pattern);

async function grepSourceFiles(rootDir: string, args: Sts2SourceCodeActionArgs): Promise<Sts2SourceCodeResult> {
  const pattern = String(args.pattern ?? '');
  if (pattern.trim().length < 2 || pattern.trim().length > 200) {
    throw new Error('grep 操作必须提供 2~200 字符的 pattern 参数。');
  }
  const { resolved: targetDir, rel: targetRel } = resolveSafePath(rootDir, args.dir ?? '', { allowDir: true });
  const max = Math.min(Math.max(1, Number(args.max_results) || 25), 40);
  const caseSensitive = Boolean(args.case_sensitive);
  const runGrep = async (isRegex: boolean): Promise<{ results: string[]; truncated: boolean }> => {
    try {
      return await rgGrep(targetDir, rootDir, pattern, isRegex, caseSensitive, max);
    } catch {
      return nodeGrep(targetDir, rootDir, pattern, isRegex, caseSensitive, max);
    }
  };

  let found = await runGrep(Boolean(args.is_regex));
  let autoRegexFallback = false;
  if (!found.results.length && args.is_regex === undefined && looksLikeRegexPattern(pattern)) {
    const regexFound = await runGrep(true);
    if (regexFound.results.length) {
      found = regexFound;
      autoRegexFallback = true;
    }
  }

  return {
    action: 'grep',
    pattern,
    dir: targetRel || '/',
    match_count: found.results.length,
    truncated: found.truncated,
    results: found.results,
    content: found.results.join('\n'),
    message: found.truncated
      ? `命中结果已达上限（返回 ${found.results.length} 条），已截断。`
      : autoRegexFallback ? '未显式传 is_regex，已自动按正则模式匹配。' : undefined,
  };
}

/** 格式化源码检索结果为 `sts2_source_code` 工具约定的文本块。 */
export function renderSourceCodeResult(result: Sts2SourceCodeResult): string {
  if (result.action === 'list') {
    if (typeof result.navigation === 'string' && result.navigation) return result.navigation;
    const items = Array.isArray(result.items) && result.items.length ? (result.items as string[]).join('\n') : '(空目录)';
    const tip = result.message ? `\n\n提示：${String(result.message)}` : '';
    return `【杀戮尖塔2 本地源码目录】\n目录：${String(result.dir)}（共 ${String(result.total)} 项，本次返回 ${String(result.returned_count)} 项）：\n${items}${tip}`;
  }
  if (result.action === 'locate') {
    return `【杀戮尖塔2 源码中英文定位】\n查询："${String(result.query)}"\n\n${String(result.content ?? '')}`;
  }
  if (result.action === 'grep') {
    const body = result.content ? String(result.content) : '在指定目录下未匹配到任何代码行。';
    const tip = result.message ? `\n\n提示：${String(result.message)}` : '';
    return `【杀戮尖塔2 本地源码检索结果】\n关键词："${String(result.pattern)}" ｜ 范围：${String(result.dir)} ｜ 命中：${String(result.match_count)} 条\n\n${body}${tip}`;
  }
  if (result.action === 'read') {
    const body = result.content ? String(result.content) : '(无内容)';
    const tip = result.message ? `\n\n提示：${String(result.message)}` : '';
    return `【杀戮尖塔2 源码片段】\n文件：${String(result.path)}（第 ${String(result.start_line)}~${String(result.end_line)} 行 / 共 ${String(result.total_lines)} 行）：\n\n${body}${tip}`;
  }
  if (result.action === 'outline') {
    const body = result.content ? String(result.content) : '(无内容)';
    const tip = result.message ? `\n\n提示：${String(result.message)}` : '';
    return `【杀戮尖塔2 源码文件结构 outline】\n文件：${String(result.path)}（共 ${String(result.total_lines)} 行，提取 ${String(result.item_count)} 项）：\n\n${body}${tip}`;
  }
  if (result.action === 'read_method') {
    const body = result.content ? String(result.content) : '(无内容)';
    const tip = result.message ? `\n\n${String(result.message)}` : '';
    if (result.found === false) {
      return `【杀戮尖塔2 方法源码查询未命中】\n文件：${String(result.path)} ｜ 方法：${String(result.method_name)}\n\n${body}${tip}`;
    }
    return `【杀戮尖塔2 方法源码】\n文件：${String(result.path)} ｜ 方法：${String(result.method_name)}（第 ${String(result.start_line)}~${String(result.end_line)} 行 / 共 ${String(result.total_lines)} 行）：\n\n${body}${tip}`;
  }
  return JSON.stringify(result, null, 2);
}

/** 统一分发执行本地 C# 源码检索动作。 */
export async function executeLocalSourceCodeAction(
  rootDir: string,
  args: Sts2SourceCodeActionArgs,
  corpusEntries: readonly Sts2SourceCorpusEntryRef[] = [],
): Promise<Sts2SourceCodeResult> {
  switch (args.action) {
    case 'list':
      return listSourceDir(rootDir, args.dir ?? '', args.name_filter ?? '');
    case 'locate':
      return locateSourceCode(rootDir, String(args.query ?? ''), corpusEntries);
    case 'read':
      return readSourceFile(rootDir, String(args.path ?? ''), args.start_line ?? 1, args.end_line);
    case 'outline':
      return outlineSourceFile(rootDir, String(args.path ?? ''));
    case 'read_method':
      return readMethodFromFile(rootDir, String(args.path ?? ''), String(args.method_name ?? ''), args.occurrence ?? 1);
    case 'grep':
      return await grepSourceFiles(rootDir, args);
    default:
      throw new Error(`不支持的操作 action: "${String((args as { action?: unknown }).action)}"`);
  }
}
