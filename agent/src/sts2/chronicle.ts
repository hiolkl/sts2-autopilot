/**
 * STS2 战局流水记事本：基于 JSONL 顺序持久化对局关键里程碑，支持按局号或最新列表拉取。
 */
import { existsSync, appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readSync, renameSync, statSync, type BigIntStats } from 'node:fs';
import { join } from 'node:path';
import { isSts2StoredDecisionSource } from './decision-source.ts';

export interface ChronicleEvent {
  runId: number;
  timestamp: number;
  floor?: number;
  act?: number;
  type:
    | 'combat_start'
    | 'combat_end'
    | 'card_usage'
    | 'card_pick'
    | 'card_skip'
    | 'card_remove'
    | 'card_upgrade'
    | 'relic_gain'
    | 'potion_use'
    | 'decision'
    | 'decision_sync'
    | 'rest_option'
    | 'event_choice'
    | 'shop_purchase'
    | 'route_plan'
    | 'route_replan'
    | 'route_review'
    | 'run_end';
  summary: string;
  details?: Record<string, unknown>;
}

interface ChronicleEntry {
  runId: number;
  type: ChronicleEvent['type'];
  decisionId?: string;
  executed?: boolean;
  decisionSource?: string;
  offset: number;
  length: number;
}

const DEFAULT_MAX_CHRONICLE_BYTES = 8 * 1024 * 1024;

export class Sts2Chronicle {
  private readonly filePath: string;
  private readonly maxFileBytes: number;
  private events: ChronicleEntry[] = [];
  private readonly runs = new Map<number, ChronicleEntry[]>();
  private readonly cache = new Map<ChronicleEntry, ChronicleEvent>();
  private cacheBytes = 0;
  private fileStat: BigIntStats | null = null;
  private offset = 0;
  private unfinishedLine: Buffer = Buffer.alloc(0);
  private provisionalEvent: ChronicleEntry | null = null;

  constructor(readonly dataDir: string, options: { maxFileBytes?: number } = {}) {
    if (!existsSync(dataDir)) {
      mkdirSync(dataDir, { recursive: true });
    }
    this.filePath = join(dataDir, 'sts2_chronicle.jsonl');
    this.maxFileBytes = Math.max(1024, options.maxFileBytes ?? DEFAULT_MAX_CHRONICLE_BYTES);
  }

  /** 追加一条战局事件记录；超过体积上限时轮转旧文件，防止日志无限膨胀。 */
  recordEvent(event: ChronicleEvent): void {
    const line = JSON.stringify(event) + '\n';
    try {
      if (existsSync(this.filePath) && statSync(this.filePath).size >= this.maxFileBytes) {
        renameSync(this.filePath, `${this.filePath}.1`);
        this.reset();
      }
      appendFileSync(this.filePath, line, 'utf-8');
    } catch {
      // 容错：写日志异常不阻断游戏主干
    }
  }

  /** 获取指定局号的所有流水。 */
  getRunEvents(runId: number): ChronicleEvent[] {
    this.refresh();
    return this.readEvents(this.runs.get(runId) ?? []);
  }

  /** 获取最近的 N 条流水事件。 */
  getRecentEvents(limit: number = 20): ChronicleEvent[] {
    this.refresh();
    return this.readEvents(this.events.slice(-Math.max(1, limit)));
  }

  /** 先用索引排除已同步记录，只读取待补传的一批完整快照。 */
  getPendingDecisionEvents(limit = 16, decisionId?: string): ChronicleEvent[] {
    const pending: ChronicleEvent[] = [];
    for (const event of this.pendingDecisionEvents(decisionId)) {
      pending.push(event);
      if (pending.length >= limit) break;
    }
    return pending;
  }

  *pendingDecisionEvents(decisionId?: string): Generator<ChronicleEvent> {
    this.refresh();
    const synced = new Set(this.events.filter(event => event.type === 'decision_sync').map(event => event.decisionId));
    for (const event of this.events) {
      if (event.type !== 'decision' || !event.executed || !event.decisionId || synced.has(event.decisionId)
        || decisionId !== undefined && event.decisionId !== decisionId
        || !isSts2StoredDecisionSource(event.decisionSource)) continue;
      yield this.readEvents([event])[0];
    }
  }

  private remember(entry: ChronicleEntry, event: ChronicleEvent): void {
    if (this.cache.delete(entry)) this.cacheBytes -= entry.length;
    if (entry.length > 8 * 1024 * 1024) return;
    while (this.cacheBytes + entry.length > 8 * 1024 * 1024) {
      const oldest = this.cache.keys().next().value!;
      this.cache.delete(oldest);
      this.cacheBytes -= oldest.length;
    }
    this.cache.set(entry, event);
    this.cacheBytes += entry.length;
  }

  private readEvents(entries: ChronicleEntry[]): ChronicleEvent[] {
    let fd: number | undefined;
    try {
      return entries.map(entry => {
        let event = this.cache.get(entry);
        if (!event) {
          fd ??= openSync(this.filePath, 'r');
          const bytes = Buffer.alloc(entry.length);
          let read = 0;
          while (read < bytes.length) {
            const count = readSync(fd, bytes, read, bytes.length - read, entry.offset + read);
            if (!count) throw new Error('Chronicle changed while reading');
            read += count;
          }
          event = JSON.parse(bytes.toString('utf-8')) as ChronicleEvent;
        }
        this.remember(entry, event);
        return structuredClone(event);
      });
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  private reset(): void {
    this.events = [];
    this.runs.clear();
    this.cache.clear();
    this.cacheBytes = 0;
    this.fileStat = null;
    this.offset = 0;
    this.unfinishedLine = Buffer.alloc(0);
    this.provisionalEvent = null;
  }

  private sameFile(stat: BigIntStats): boolean {
    return this.fileStat !== null && stat.dev === this.fileStat.dev && stat.ino === this.fileStat.ino;
  }

  private addLine(line: Buffer, offset: number): ChronicleEntry | null {
    const trimmed = line.toString('utf-8').trim();
    if (!trimmed) return null;
    try {
      const event = JSON.parse(trimmed) as ChronicleEvent;
      const entry: ChronicleEntry = { runId: event.runId, type: event.type, offset, length: line.length,
        decisionId: typeof event.details?.decisionId === 'string' ? event.details.decisionId : undefined,
        executed: event.details?.executed === true,
        decisionSource: typeof event.details?.decisionSource === 'string' ? event.details.decisionSource : undefined };
      this.events.push(entry);
      const run = this.runs.get(event.runId);
      if (run) run.push(entry);
      else this.runs.set(event.runId, [entry]);
      this.remember(entry, event);
      return entry;
    } catch {
      return null;
    }
  }

  private refresh(): void {
    try {
      const stat = statSync(this.filePath, { bigint: true });
      if (this.sameFile(stat) && stat.size === BigInt(this.offset)
        && stat.mtimeNs === this.fileStat!.mtimeNs && stat.ctimeNs === this.fileStat!.ctimeNs) return;

      const fd = openSync(this.filePath, 'r');
      try {
        const current = fstatSync(fd, { bigint: true });
        if (!this.sameFile(current) || current.size < BigInt(this.offset)
          || (current.size === BigInt(this.offset)
            && (current.mtimeNs !== this.fileStat!.mtimeNs || current.ctimeNs !== this.fileStat!.ctimeNs))) this.reset();
        if (this.provisionalEvent) {
          this.events.pop();
          const run = this.runs.get(this.provisionalEvent.runId)!;
          run.pop();
          if (run.length === 0) this.runs.delete(this.provisionalEvent.runId);
          if (this.cache.delete(this.provisionalEvent)) this.cacheBytes -= this.provisionalEvent.length;
          this.provisionalEvent = null;
        }
        const chunk = Buffer.alloc(Math.min(256 * 1024, Number(current.size) - this.offset));
        while (this.offset < Number(current.size)) {
          const count = readSync(fd, chunk, 0, Math.min(chunk.length, Number(current.size) - this.offset), this.offset);
          if (!count) break;
          const lineOffset = this.offset - this.unfinishedLine.length;
          const bytes = this.unfinishedLine.length
            ? Buffer.concat([this.unfinishedLine, chunk.subarray(0, count)]) : chunk.subarray(0, count);
          let start = 0;
          for (let end = bytes.indexOf(10); end >= 0; end = bytes.indexOf(10, start)) {
            this.addLine(bytes.subarray(start, end), lineOffset + start);
            start = end + 1;
          }
          this.unfinishedLine = Buffer.from(bytes.subarray(start));
          this.offset += count;
        }
        // 无换行的完整 JSON 与原读取语义一致；追加时撤销后重新解析末行。
        this.provisionalEvent = this.addLine(this.unfinishedLine, this.offset - this.unfinishedLine.length);
        this.fileStat = current;
      } finally {
        closeSync(fd);
      }
    } catch {
      this.reset();
    }
  }
}
