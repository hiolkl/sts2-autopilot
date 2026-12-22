/**
 * 从《杀戮尖塔2》游戏包与反编译源码生成卡牌中文名/类型/稀有度补充表 `card-names-zh.json`。
 *
 * 总控台卡名词表原本只读 `advisor-data.json`（仅含 5 个旧职业）与知识库索引（灰机 Wiki 导入，
 * 早于愚者上线），愚者等卡牌查不到中文名会回退成 Untapped 快照的英文 slug。本表以游戏
 * `localization/zhs/cards.json` 为准补齐，类型/稀有度取自 `CardModel` 构造函数里的
 * `CardType.X` / `CardRarity.Y`。
 *
 * 用法：
 *   node --experimental-transform-types scripts/sync-sts2-card-names.ts [--pck <path>] [--sources <dir>] [--out <file>]
 */
import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

const DEFAULT_PCK = process.env.STS2_PCK_PATH || './SlayTheSpire2.pck';
const DEFAULT_SOURCES_ROOT = process.env.STS2_SOURCES_DIR || './data/knowledge/sts2/sources';
const DEFAULT_OUT = resolve('src/worlds/sts2/data/card-names-zh.json');

function parseArgs(argv: string[]) {
  const args = { pck: DEFAULT_PCK, sources: '', out: DEFAULT_OUT };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--pck' && argv[i + 1]) args.pck = argv[++i];
    else if (token === '--sources' && argv[i + 1]) args.sources = argv[++i];
    else if (token === '--out' && argv[i + 1]) args.out = argv[++i];
  }
  return args;
}

/** 从 Godot PCK 里取出单个文件的原始字节（游戏包数 GB，按需定位读取，不整包进内存）。 */
function readPckFile(pckPath: string, target: string): Buffer {
  const fd = openSync(pckPath, 'r');
  try {
    const size = fstatSync(fd).size;
    const header = Buffer.alloc(40);
    readSync(fd, header, 0, header.length, 0);
    const flags = header.readUInt32LE(20);
    const fileBase = Number(header.readBigUInt64LE(24));
    const dirBase = Number(header.readBigUInt64LE(32));
    if (dirBase <= 0 || dirBase >= size) throw new Error(`PCK 目录偏移异常: ${pckPath}`);
    const countBuf = Buffer.alloc(4);
    readSync(fd, countBuf, 0, 4, dirBase);
    const count = countBuf.readUInt32LE(0);
    // 目录区通常远小于包体，一次读完再顺序解析。
    const dirBuf = Buffer.alloc(Math.min(size - dirBase - 4, 64 * 1024 * 1024));
    readSync(fd, dirBuf, 0, dirBuf.length, dirBase + 4);
    let pos = 0;
    for (let i = 0; i < count; i += 1) {
      const pathLen = dirBuf.readUInt32LE(pos);
      pos += 4;
      const path = dirBuf.subarray(pos, pos + pathLen).toString('utf8').replace(/\0+$/u, '');
      pos += pathLen;
      const offset = Number(dirBuf.readBigUInt64LE(pos));
      const entrySize = Number(dirBuf.readBigUInt64LE(pos + 8));
      pos += 16 + 20;
      if (path === target) {
        const start = flags & 2 ? fileBase + offset : offset;
        const out = Buffer.alloc(entrySize);
        readSync(fd, out, 0, entrySize, start);
        return out;
      }
    }
    throw new Error(`PCK 中未找到 ${target}: ${pckPath}`);
  } finally {
    closeSync(fd);
  }
}

function cleanText(value: unknown): string {
  return String(value ?? '')
    .replace(/\[\/?[a-zA-Z0-9_=,#]+\]/gu, '')
    .trim();
}

/** `FOOLISH_SHOT` → `FoolishShot`，与源码 `MegaCrit.Sts2.Core.Models.Cards/*.cs` 文件名一致。 */
function pascalCase(id: string): string {
  return id
    .toLowerCase()
    .split('_')
    .filter(Boolean)
    .map(word => word[0]!.toUpperCase() + word.slice(1))
    .join('');
}

interface CardTypeAndRarity {
  type?: string;
  rarity?: string;
}

function parseSourceMeta(sourcesDir: string): Map<string, CardTypeAndRarity> {
  const meta = new Map<string, CardTypeAndRarity>();
  if (!existsSync(sourcesDir)) return meta;
  for (const file of readdirSync(sourcesDir)) {
    if (!file.endsWith('.cs')) continue;
    const text = readFileSync(join(sourcesDir, file), 'utf8');
    const ctor = text.match(/base\(\s*[^,]+,\s*CardType\.(\w+)\s*,\s*CardRarity\.(\w+)/u);
    const type = ctor?.[1] ?? text.match(/CardType\.(\w+)/u)?.[1];
    const rarity = ctor?.[2] ?? text.match(/CardRarity\.(\w+)/u)?.[1];
    if (type || rarity) {
      meta.set(basename(file, '.cs'), {
        ...(type && type !== 'None' ? { type } : {}),
        ...(rarity ? { rarity } : {}),
      });
    }
  }
  return meta;
}

function pickSourcesDir(explicit: string): string {
  if (explicit) return resolve(explicit);
  if (!existsSync(DEFAULT_SOURCES_ROOT)) return '';
  const dirs = readdirSync(DEFAULT_SOURCES_ROOT, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => join(DEFAULT_SOURCES_ROOT, entry.name))
    .sort();
  return dirs.at(-1) ?? '';
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const raw = readPckFile(args.pck, 'localization/zhs/cards.json');
  const localization = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;

  const sourcesDir = pickSourcesDir(args.sources);
  const cardSourcesDir = sourcesDir ? join(sourcesDir, 'MegaCrit.Sts2.Core.Models.Cards') : '';
  const sourceMeta = parseSourceMeta(cardSourcesDir);
  const sourceFolder = sourcesDir ? basename(sourcesDir) : null;

  const cards: Record<string, { name_zh: string; type?: string; rarity?: string }> = {};
  for (const key of Object.keys(localization).sort()) {
    if (!key.endsWith('.title')) continue;
    const id = key.slice(0, -'.title'.length);
    if (id.startsWith('DEPRECATED_') || id.startsWith('MOCK_')) continue;
    const nameZh = cleanText(localization[key]);
    if (!nameZh) continue;
    const meta = sourceMeta.get(pascalCase(id));
    cards[id] = {
      name_zh: nameZh,
      ...(meta?.type ? { type: meta.type } : {}),
      ...(meta?.rarity ? { rarity: meta.rarity } : {}),
    };
  }

  const output = {
    schema_version: 1,
    provider: 'sts2_game_localization',
    game_version: sourceFolder ? sourceFolder.split('-')[0] : null,
    source: 'localization/zhs/cards.json',
    source_commit: sourceFolder?.includes('-') ? sourceFolder.split('-').slice(1).join('-') : null,
    total_cards: Object.keys(cards).length,
    cards,
  };
  writeFileSync(args.out, `${JSON.stringify(output, null, 2)}\n`, 'utf8');

  const typed = Object.values(cards).filter(card => card.type && card.rarity).length;
  console.log(`写入 ${args.out}: ${output.total_cards} 张（含类型与稀有度 ${typed} 张）`);
  if (!cards.ARCHERY || !cards.FOOLISH_SHOT) {
    throw new Error('愚者卡牌缺失，生成结果不完整');
  }
}

main();
