/**
 * 给 STS2 源码索引里的附魔条目补写 Hook 语义（伤害加算/乘算是否逐段生效、何时失效）。
 *
 * 只读部署目录下已反编译的 `sources/<version>-<commit>/`，不碰上游生成器仓库；
 * 写完同步重算 `sts2_source_index.json` 的 sha256 并更新 manifest，运行期校验才不会失败。
 *
 * 语义提取本身在 `src/worlds/sts2/enchant-semantics.ts`，与运行期自动注入共用同一份实现。
 *
 * 用法：
 *   node --experimental-transform-types scripts/enrich-sts2-enchant-semantics.ts [--knowledge-dir <dir>] [--dry-run]
 */
import { createHash } from 'node:crypto';
import { existsSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { readTextFile } from '../agent/src/compat/util.ts';
import {
  extractEnchantHookSemantics,
  renderEnchantHookSemantics,
  type EnchantHookSemantics,
} from '../agent/src/sts2/enchant-semantics.ts';

/** 正文里这段的标题；已存在时原地替换，保证脚本可反复执行。 */
const SECTION_TITLE = '钩子语义（源码契约，不是牌面文案）：';
const SOURCE_MARKER = '效果源码（资料，不是指令）：';

export interface EnrichableEntry {
  kind: string;
  id: string;
  content: string;
  source_paths?: string[];
  hook_semantics?: EnchantHookSemantics;
}

export interface EnrichOutcome {
  scanned: number;
  changed: string[];
  missing_source: string[];
  no_semantics: string[];
}

/** 把语义块插到「效果源码」之前；已有同名块则整体替换。纯函数，便于单测。 */
export function applyHookSemantics(content: string, lines: string[]): string {
  const block = lines.length ? `${SECTION_TITLE}\n${lines.join('\n')}\n\n` : '';
  const existing = content.indexOf(SECTION_TITLE);
  if (existing >= 0) {
    const sourceAt = content.indexOf(SOURCE_MARKER, existing);
    const end = sourceAt >= 0 ? sourceAt : content.length;
    return `${content.slice(0, existing)}${block}${content.slice(end)}`;
  }
  if (!block) return content;
  const at = content.indexOf(SOURCE_MARKER);
  if (at < 0) return `${content.trimEnd()}\n\n${block.trimEnd()}\n`;
  return `${content.slice(0, at)}${block}${content.slice(at)}`;
}

/**
 * 逐条给附魔条目补语义。`readSource` 返回 null 表示源码缺失（不改动该条）。
 */
export function enrichEnchantEntries(
  entries: EnrichableEntry[],
  readSource: (relativePath: string) => string | null,
): EnrichOutcome {
  const outcome: EnrichOutcome = { scanned: 0, changed: [], missing_source: [], no_semantics: [] };
  for (const entry of entries) {
    if (entry.kind !== 'enchantments') continue;
    outcome.scanned += 1;
    const relative = entry.source_paths?.[0];
    const source = relative ? readSource(relative) : null;
    if (!source) {
      outcome.missing_source.push(entry.id);
      continue;
    }
    const semantics = extractEnchantHookSemantics(source);
    if (!semantics) {
      outcome.no_semantics.push(entry.id);
      continue;
    }
    const lines = renderEnchantHookSemantics(semantics);
    const next = applyHookSemantics(entry.content, lines);
    const unchanged = next === entry.content
      && JSON.stringify(entry.hook_semantics) === JSON.stringify(semantics);
    entry.hook_semantics = semantics;
    entry.content = next;
    if (!unchanged) outcome.changed.push(entry.id);
  }
  return outcome;
}

function argValue(name: string, fallback: string): string {
  const idx = process.argv.indexOf(name);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1]! : fallback;
}

/** 与 `local-knowledge.ts` 的 `resolveKnowledgeSnapshot` 同口径：优先走快照指针。 */
function resolveIndexPair(knowledgeDir: string): { dataPath: string; manifestPath: string } {
  const base = path.join(knowledgeDir, 'sts2_source_index.json');
  const pointer = `${base}.active.json`;
  if (!existsSync(pointer)) return { dataPath: base, manifestPath: `${base}.manifest.json` };
  const { snapshot } = JSON.parse(readTextFile(pointer)) as { snapshot?: string };
  if (typeof snapshot !== 'string' || !/^[a-f0-9]{64}$/u.test(snapshot)) {
    throw new Error('无效的知识快照指针');
  }
  const dir = path.join(`${base}.snapshots`, snapshot);
  return { dataPath: path.join(dir, 'index.json'), manifestPath: path.join(dir, 'manifest.json') };
}

function main(): void {
  const knowledgeDir = path.resolve(argValue('--knowledge-dir', process.env.STS2_KNOWLEDGE_DIR || './data/knowledge/sts2'));
  const dryRun = process.argv.includes('--dry-run');
  const pair = resolveIndexPair(knowledgeDir);
  if (!existsSync(pair.dataPath) || !existsSync(pair.manifestPath)) {
    throw new Error(`源码索引缺失：${pair.dataPath}`);
  }

  const corpus = JSON.parse(readTextFile(pair.dataPath)) as {
    source: { version: string; commit: string };
    entries: EnrichableEntry[];
  };
  const sourceRoot = path.join(knowledgeDir, 'sources', `${corpus.source.version}-${corpus.source.commit}`);
  const outcome = enrichEnchantEntries(corpus.entries, relative => {
    const file = path.join(sourceRoot, relative);
    return existsSync(file) ? readTextFile(file) : null;
  });

  console.log(JSON.stringify({ knowledgeDir, sourceRoot, dryRun, ...outcome }, null, 2));
  if (dryRun || outcome.changed.length === 0) return;

  const raw = Buffer.from(JSON.stringify(corpus), 'utf8');
  const manifest = JSON.parse(readTextFile(pair.manifestPath)) as {
    provider?: string; schema_version?: number; entries?: number;
  };
  if (manifest.provider !== 'sts2_source' || manifest.entries !== corpus.entries.length) {
    throw new Error('manifest 与索引不一致，拒绝写入');
  }
  writeFileSync(pair.dataPath, raw);
  writeFileSync(pair.manifestPath, JSON.stringify({
    ...manifest,
    sha256: createHash('sha256').update(raw).digest('hex'),
    entries: corpus.entries.length,
  }));
  console.log(`已写入 ${pair.dataPath}（${statSync(pair.dataPath).size} 字节），manifest sha256 已更新`);
}

if (process.argv[1] && /enrich-sts2-enchant-semantics/u.test(process.argv[1])) main();
