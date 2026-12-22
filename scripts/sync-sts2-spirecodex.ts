/**
 * 从 Spire Codex（`https://spire-codex.com`）离线同步 STS2 分职业/分模式遗物统计与事件分选项统计，
 * 生成 `sts2_spirecodex_relics.json`、`sts2_spirecodex_events.json` 及对应 `.manifest.json` 到部署知识目录。
 *
 * 用法：
 *   node --experimental-transform-types scripts/sync-sts2-spirecodex.ts [--out-dir <dir>]
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { readTextFile } from '../agent/src/compat/util.ts';

const BASE_URL = 'https://spire-codex.com';
const CHARACTERS = ['IRONCLAD', 'SILENT', 'DEFECT', 'NECROBINDER', 'REGENT', 'FOOL'] as const;
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';

interface ApiRelicRow {
  id: string;
  win_rate?: number | null;
  picks?: number | null;
  lift?: number | null;
}

interface ApiRelicsResponse {
  baseline_win_rate?: number;
  total_runs?: number;
  character_runs?: number | null;
  data_through?: string;
  rows?: ApiRelicRow[];
}

interface ApiEventRow {
  event: string;
  option: string;
  chosen?: number | null;
  share?: number | null;
  win_rate?: number | null;
  lift?: number | null;
}

interface ApiEventsResponse {
  total_runs?: number;
  data_through?: string;
  rows?: ApiEventRow[];
}

function resolveDefaultOutDir(): string {
  const envDir = process.env.CORTICO_STS2_KNOWLEDGE_DIR?.trim();
  if (envDir) return path.resolve(envDir);

  let corticoHome = process.env.CORTICO_HOME?.trim();
  if (!corticoHome && existsSync('.env')) {
    const envText = readTextFile('.env');
    const m = envText.match(/^CORTICO_HOME=(.+)$/m);
    if (m) corticoHome = m[1].trim().replace(/^["']|["']$/g, '');
  }
  return path.resolve(process.env.STS2_KNOWLEDGE_DIR || './data/knowledge/sts2');
}

function parseOutDirArg(): string {
  const idx = process.argv.indexOf('--out-dir');
  if (idx >= 0 && process.argv[idx + 1]) {
    return path.resolve(process.argv[idx + 1]);
  }
  return resolveDefaultOutDir();
}

async function fetchJsonWithRetry<T>(url: string, retries = 3): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} for ${url}`);
      }
      return (await res.json()) as T;
    } catch (err) {
      lastErr = err;
      if (attempt < retries) {
        const delayMs = 400 * Math.pow(2, attempt) + Math.floor(Math.random() * 200);
        await new Promise(r => setTimeout(r, delayMs));
      }
    }
  }
  throw lastErr;
}

function writeSnapshotWithManifest(outDir: string, fileName: string, payload: Record<string, unknown>, dataThrough: string, syncedAt: string): void {
  const dataPath = path.join(outDir, fileName);
  const manifestPath = path.join(outDir, `${fileName}.manifest.json`);
  const raw = JSON.stringify(payload, null, 2);
  const sha256 = createHash('sha256').update(raw, 'utf8').digest('hex');
  writeFileSync(dataPath, raw, 'utf8');
  writeFileSync(
    manifestPath,
    JSON.stringify({
      provider: payload.provider,
      schema_version: payload.schema_version,
      source: BASE_URL,
      data_through: dataThrough,
      synced_at: syncedAt,
      sha256,
    }, null, 2),
    'utf8',
  );
}

function pickValidRelicSlice(row: ApiRelicRow): { win_rate: number; picks: number; lift?: number } | null {
  if (typeof row.win_rate !== 'number' || typeof row.picks !== 'number' || row.picks <= 0) return null;
  return {
    win_rate: row.win_rate,
    picks: row.picks,
    ...(typeof row.lift === 'number' ? { lift: row.lift } : {}),
  };
}

function pickValidEventSlice(row: ApiEventRow): { share: number; win_rate: number; samples: number; lift?: number } | null {
  if (typeof row.win_rate !== 'number' || typeof row.share !== 'number' || typeof row.chosen !== 'number' || row.chosen <= 0) {
    return null;
  }
  return {
    share: row.share,
    win_rate: row.win_rate,
    samples: row.chosen,
    ...(typeof row.lift === 'number' ? { lift: row.lift } : {}),
  };
}

async function main(): Promise<void> {
  const outDir = parseOutDirArg();
  mkdirSync(outDir, { recursive: true });
  const syncedAt = new Date().toISOString();

  // 1. 拉取遗物统计（solo:a10 全局 + 6 职业 + solo:dread）
  const [relicsA10, relicsDread, ...relicsByChar] = await Promise.all([
    fetchJsonWithRetry<ApiRelicsResponse>(`${BASE_URL}/api/runs/metrics/relics?bracket=solo:a10`),
    fetchJsonWithRetry<ApiRelicsResponse>(`${BASE_URL}/api/runs/metrics/relics?bracket=solo:dread`),
    ...CHARACTERS.map(ch =>
      fetchJsonWithRetry<ApiRelicsResponse>(`${BASE_URL}/api/runs/metrics/relics?bracket=solo:a10&character=${ch}`),
    ),
  ]);

  const relicsMap: Record<string, {
    solo_a10?: { win_rate: number; picks: number; lift?: number };
    solo_dread?: { win_rate: number; picks: number; lift?: number };
    by_character_a10?: Record<string, { win_rate: number; picks: number; lift?: number }>;
  }> = {};
  const ensureRelic = (id: string) => {
    const key = id.trim().toUpperCase();
    return (relicsMap[key] ??= {});
  };

  for (const row of relicsA10.rows ?? []) {
    const s = pickValidRelicSlice(row);
    if (s && row.id) ensureRelic(row.id).solo_a10 = s;
  }
  for (const row of relicsDread.rows ?? []) {
    const s = pickValidRelicSlice(row);
    if (s && row.id) ensureRelic(row.id).solo_dread = s;
  }
  const charactersA10Baselines: Record<string, { win_rate: number; total_runs: number }> = {};
  CHARACTERS.forEach((ch, idx) => {
    const res = relicsByChar[idx];
    if (typeof res.baseline_win_rate === 'number') {
      charactersA10Baselines[ch] = {
        win_rate: res.baseline_win_rate,
        total_runs: Number(res.character_runs ?? res.total_runs ?? 0),
      };
    }
    for (const row of res.rows ?? []) {
      const s = pickValidRelicSlice(row);
      if (!s || !row.id) continue;
      const entry = ensureRelic(row.id);
      (entry.by_character_a10 ??= {})[ch] = s;
    }
  });

  const dataThroughRelics = relicsA10.data_through ?? syncedAt;
  writeSnapshotWithManifest(outDir, 'sts2_spirecodex_relics.json', {
    provider: 'sts2_spirecodex_relics',
    schema_version: 1,
    source: BASE_URL,
    data_through: dataThroughRelics,
    synced_at: syncedAt,
    baselines: {
      solo_a10: {
        win_rate: Number(relicsA10.baseline_win_rate ?? 0),
        total_runs: Number(relicsA10.total_runs ?? 0),
      },
      solo_dread: {
        win_rate: Number(relicsDread.baseline_win_rate ?? 0),
        total_runs: Number(relicsDread.total_runs ?? 0),
      },
      characters_a10: charactersA10Baselines,
    },
    relics: relicsMap,
  }, dataThroughRelics, syncedAt);

  // 2. 拉取事件分选项统计（solo:a10 + solo:dread）
  const [eventsA10, eventsDread] = await Promise.all([
    fetchJsonWithRetry<ApiEventsResponse>(`${BASE_URL}/api/runs/metrics/events?bracket=solo:a10`),
    fetchJsonWithRetry<ApiEventsResponse>(`${BASE_URL}/api/runs/metrics/events?bracket=solo:dread`),
  ]);

  const eventsMap: Record<string, Record<string, {
    solo_a10?: { share: number; win_rate: number; samples: number; lift?: number };
    solo_dread?: { share: number; win_rate: number; samples: number; lift?: number };
  }>> = {};

  const ensureEventOpt = (eventId: string, optionId: string) => {
    const eKey = eventId.trim().toUpperCase();
    const oKey = optionId.trim().toUpperCase();
    const ev = (eventsMap[eKey] ??= {});
    return (ev[oKey] ??= {});
  };

  for (const row of eventsA10.rows ?? []) {
    if (!row.event || !row.option || row.option === 'NO_OPTIONS') continue;
    const s = pickValidEventSlice(row);
    if (s) ensureEventOpt(row.event, row.option).solo_a10 = s;
  }
  for (const row of eventsDread.rows ?? []) {
    if (!row.event || !row.option || row.option === 'NO_OPTIONS') continue;
    const s = pickValidEventSlice(row);
    if (s) ensureEventOpt(row.event, row.option).solo_dread = s;
  }

  const dataThroughEvents = eventsA10.data_through ?? syncedAt;
  writeSnapshotWithManifest(outDir, 'sts2_spirecodex_events.json', {
    provider: 'sts2_spirecodex_events',
    schema_version: 1,
    source: BASE_URL,
    data_through: dataThroughEvents,
    synced_at: syncedAt,
    events: eventsMap,
  }, dataThroughEvents, syncedAt);

  console.log(JSON.stringify({
    outDir,
    relicCount: Object.keys(relicsMap).length,
    eventCount: Object.keys(eventsMap).length,
    dataThroughRelics,
    dataThroughEvents,
  }, null, 2));
}

void main();
