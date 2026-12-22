/**
 * 从《杀戮尖塔2》Godot PCK 精准提取遗物图集并切片，结合简体中文词条生成 relic_manifest.json。
 *
 * 用法：
 *   node scripts/extract-sts2-relics.mjs [--skip-extract] [--pck <path>] [--out <dir>] [--gdre <exe>]
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import sharp from 'sharp';

/** 兼容 UTF-8 BOM 与 UTF-16 LE BOM 的纯 Node 文本读取辅助函数。 */
function readTextFile(file) {
  const bytes = readFileSync(file);
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return bytes.subarray(2).toString('utf16le');
  }
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return bytes.subarray(3).toString('utf8');
  }
  return bytes.toString('utf8');
}

function parseArgs(argv) {
  const args = {
    pck: process.env.STS2_PCK_PATH || './SlayTheSpire2.pck',
    gdre: resolve('scratch/gdre_tools/gdre_tools.exe'),
    extractDir: resolve('scratch/sts2-extract'),
    out: process.env.STS2_KNOWLEDGE_DIR ? `${process.env.STS2_KNOWLEDGE_DIR}/assets/relics` : './data/knowledge/sts2/assets/relics',
    skipExtract: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--skip-extract') {
      args.skipExtract = true;
    } else if (token.startsWith('--pck=')) {
      args.pck = token.slice(6);
    } else if (token === '--pck' && argv[i + 1]) {
      args.pck = argv[++i];
    } else if (token.startsWith('--gdre=')) {
      args.gdre = resolve(token.slice(7));
    } else if (token === '--gdre' && argv[i + 1]) {
      args.gdre = resolve(argv[++i]);
    } else if (token.startsWith('--extract-dir=')) {
      args.extractDir = resolve(token.slice(14));
    } else if (token === '--extract-dir' && argv[i + 1]) {
      args.extractDir = resolve(argv[++i]);
    } else if (token.startsWith('--out=')) {
      args.out = resolve(token.slice(6));
    } else if (token === '--out' && argv[i + 1]) {
      args.out = resolve(argv[++i]);
    }
  }
  return args;
}

function cleanRichTags(text) {
  return String(text ?? '')
    .replace(/\[\/?[a-zA-Z0-9_=#]+\]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.skipExtract) {
    if (!existsSync(opts.gdre)) {
      throw new Error(`未找到 gdre_tools.exe: ${opts.gdre}`);
    }
    if (!existsSync(opts.pck)) {
      throw new Error(`未找到游戏 PCK: ${opts.pck}`);
    }
    console.log(`[1/4] 使用 gdre_tools 精准导出遗物图集与汉化文本 -> ${opts.extractDir}`);
    execFileSync(
      opts.gdre,
      [
        '--headless',
        `--recover=${opts.pck}`,
        `--output=${opts.extractDir}`,
        '--include=*relic_atlas*',
        '--include=res://localization/zhs/**',
        '--skip-checksum-check',
      ],
      { stdio: 'pipe' },
    );
  } else {
    console.log(`[1/4] 跳过 PCK 解包，直接读取已导出目录: ${opts.extractDir}`);
  }

  const atlasPngPath = join(opts.extractDir, 'images', 'atlases', 'relic_atlas.png');
  const tpsheetPath = join(opts.extractDir, 'images', 'atlases', 'relic_atlas.tpsheet');
  const zhsRelicsPath = join(opts.extractDir, 'localization', 'zhs', 'relics.json');
  for (const required of [atlasPngPath, tpsheetPath, zhsRelicsPath]) {
    if (!existsSync(required)) {
      throw new Error(`缺少必需文件: ${required}`);
    }
  }

  const tpsheet = JSON.parse(readTextFile(tpsheetPath));
  const atlasEntry = tpsheet.textures?.[0];
  if (!atlasEntry || !Array.isArray(atlasEntry.sprites)) {
    throw new Error('relic_atlas.tpsheet 格式异常：缺少 textures[0].sprites');
  }

  const zhsRaw = JSON.parse(readTextFile(zhsRelicsPath));
  const zhsMap = new Map();
  for (const [k, v] of Object.entries(zhsRaw)) {
    const dot = k.indexOf('.');
    if (dot <= 0) continue;
    const rawKey = k.slice(0, dot).toLowerCase();
    const field = k.slice(dot + 1);
    if (!zhsMap.has(rawKey)) zhsMap.set(rawKey, { id: rawKey });
    const entry = zhsMap.get(rawKey);
    if (field === 'title') entry.title = String(v).trim();
    else if (field === 'description') entry.description = cleanRichTags(v);
  }

  const atlasMeta = await sharp(atlasPngPath).metadata();
  const atlasW = atlasMeta.width ?? 0;
  const atlasH = atlasMeta.height ?? 0;
  console.log(`[2/4] 图集尺寸: ${atlasW}x${atlasH}，切片数: ${atlasEntry.sprites.length}，汉化词条数: ${zhsMap.size}`);

  mkdirSync(opts.out, { recursive: true });

  const relics = [];
  const spritesWithoutZhs = [];
  const matchedZhsIds = new Set();
  const validationErrors = [];
  const seenSpriteIds = new Set();

  console.log(`[3/4] 开始裁切遗物 PNG 并执行像素级校验 -> ${opts.out}`);
  for (const sprite of atlasEntry.sprites) {
    const spriteFilename = String(sprite.filename ?? '').trim();
    const id = basename(spriteFilename, '.png').toLowerCase();
    if (!id) {
      validationErrors.push(`空切片文件名: ${JSON.stringify(sprite)}`);
      continue;
    }
    if (seenSpriteIds.has(id)) {
      validationErrors.push(`重复切片 ID: ${id}`);
      continue;
    }
    seenSpriteIds.add(id);

    const r = sprite.region ?? {};
    const m = sprite.margin ?? { x: 0, y: 0, w: 0, h: 0 };
    const rx = Number(r.x);
    const ry = Number(r.y);
    const rw = Number(r.w);
    const rh = Number(r.h);
    if (
      !Number.isInteger(rx) || !Number.isInteger(ry) || !Number.isInteger(rw) || !Number.isInteger(rh)
      || rx < 0 || ry < 0 || rw <= 0 || rh <= 0
      || rx + rw > atlasW || ry + rh > atlasH
    ) {
      validationErrors.push(`裁切越界 (${id}): region=${JSON.stringify(r)}, atlas=${atlasW}x${atlasH}`);
      continue;
    }

    const padLeft = Math.max(0, Number(m.x ?? 0));
    const padTop = Math.max(0, Number(m.y ?? 0));
    const padRight = Math.max(0, Number(m.w ?? 0) - padLeft);
    const padBottom = Math.max(0, Number(m.h ?? 0) - padTop);

    const outFile = join(opts.out, `${id}.png`);
    let pipeline = sharp(atlasPngPath)
      .extract({ left: rx, top: ry, width: rw, height: rh })
      .ensureAlpha();
    if (padLeft || padTop || padRight || padBottom) {
      pipeline = pipeline.extend({
        top: padTop,
        bottom: padBottom,
        left: padLeft,
        right: padRight,
        background: { r: 0, g: 0, b: 0, alpha: 0 },
      });
    }
    const { data, info } = await pipeline.png().toBuffer({ resolveWithObject: true });
    writeFileSync(outFile, data);

    const stat = statSync(outFile);
    if (stat.size <= 0) {
      validationErrors.push(`0 字节文件: ${outFile}`);
    }

    // 校验非全透明（检查 RGBA raw buffer 中是否存在 alpha > 0）
    const rawBuf = await sharp(data).ensureAlpha().raw().toBuffer();
    let hasOpaquePixel = false;
    for (let idx = 3; idx < rawBuf.length; idx += 4) {
      if (rawBuf[idx] > 0) {
        hasOpaquePixel = true;
        break;
      }
    }
    if (!hasOpaquePixel) {
      validationErrors.push(`全透明图片: ${outFile}`);
    }

    const zhs = zhsMap.get(id)
      ?? (id.startsWith('yummy_cookie_') ? zhsMap.get('yummy_cookie') : undefined);
    if (zhs?.title) {
      matchedZhsIds.add(id.startsWith('yummy_cookie_') && !zhsMap.has(id) ? 'yummy_cookie' : id);
      relics.push({
        id,
        name_zhs: zhs.title,
        description_zhs: zhs.description ?? '',
        png_path: outFile,
        width: info.width,
        height: info.height,
        sprite_filename: spriteFilename,
        region: { x: rx, y: ry, w: rw, h: rh },
        margin: { x: padLeft, y: padTop, w: padLeft + padRight, h: padTop + padBottom },
      });
    } else {
      spritesWithoutZhs.push({
        id,
        sprite_filename: spriteFilename,
        png_path: outFile,
        width: info.width,
        height: info.height,
      });
    }
  }

  const zhsWithoutSprites = [];
  for (const [id, entry] of zhsMap.entries()) {
    if (!matchedZhsIds.has(id) && entry.title) {
      zhsWithoutSprites.push({ id, name_zhs: entry.title });
    }
  }

  const manifest = {
    generated_at: new Date().toISOString(),
    atlas_size: { width: atlasW, height: atlasH },
    total_png_exported: seenSpriteIds.size,
    matched_count: relics.length,
    unmatched: {
      sprites_without_zhs: spritesWithoutZhs,
      zhs_without_sprites: zhsWithoutSprites,
    },
    validation_errors: validationErrors,
    relics: relics.sort((a, b) => a.id.localeCompare(b.id)),
  };

  const manifestPath = join(opts.out, 'relic_manifest.json');
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

  console.log(`[4/4] 完成！`);
  console.log(JSON.stringify({
    manifest_path: manifestPath,
    output_dir: opts.out,
    total_png_exported: manifest.total_png_exported,
    matched_count: manifest.matched_count,
    sprites_without_zhs_count: spritesWithoutZhs.length,
    zhs_without_sprites_count: zhsWithoutSprites.length,
    validation_error_count: validationErrors.length,
    sprites_without_zhs_top10: spritesWithoutZhs.slice(0, 10),
    zhs_without_sprites_top10: zhsWithoutSprites.slice(0, 10),
    samples: manifest.relics.slice(0, 5).map((r) => ({
      id: r.id,
      name_zhs: r.name_zhs,
      size: `${r.width}x${r.height}`,
      file: basename(r.png_path),
    })),
  }, null, 2));

  if (validationErrors.length > 0) {
    console.error('校验发现异常:', validationErrors);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
