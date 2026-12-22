import { existsSync, mkdirSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { readTextFile } from '../compat/util.ts';
import { isSts2UsageBattle, type Sts2UsageBattle, type Sts2UsageReceipt } from './card-usage-types.ts';

interface Attempt { generation: number; identities: Record<string, number>; acknowledgedRevision: number; }
interface Pending { runId: number; battle: Sts2UsageBattle; }
interface Stored { version: 1; partial: boolean; attempts: Record<string, Attempt>; queue: Pending[]; }
const key = (runId: number, room: string) => JSON.stringify([runId, room]);
const identity = (epoch: string, attempt: string) => JSON.stringify([epoch, attempt]);
export class Sts2CardUsageStore {
  private readonly file: string;
  private state: Stored = { version: 1, partial: false, attempts: {}, queue: [] };
  constructor({ dataDir }: { dataDir: string }) {
    mkdirSync(dataDir, { recursive: true }); this.file = join(dataDir, 'sts2_card_usage_sync.json');
    if (existsSync(this.file)) try {
      const s = JSON.parse(readTextFile(this.file)) as Stored;
      if (s.version !== 1 || typeof s.partial !== 'boolean' || !s.attempts || typeof s.attempts !== 'object'
        || !Array.isArray(s.queue) || !s.queue.every(p => Number.isSafeInteger(p.runId) && p.runId > 0 && isSts2UsageBattle(p.battle))
        || !Object.values(s.attempts).every(a => Number.isSafeInteger(a.generation) && a.generation > 0 && Number.isSafeInteger(a.acknowledgedRevision)
          && a.identities && Object.values(a.identities).every(g => Number.isSafeInteger(g) && g > 0 && g <= a.generation))) throw new Error('invalid usage store');
      this.state = s;
    } catch { this.state.partial = true; }
  }
  private save(next: Stored): void {
    const temp = this.file + '.' + randomUUID() + '.tmp'; writeFileSync(temp, JSON.stringify(next), 'utf8'); renameSync(temp, this.file); this.state = next;
  }
  private bounded(battle: Sts2UsageBattle): Sts2UsageBattle {
    if (battle.impacts?.evidence && Buffer.byteLength(JSON.stringify(battle)) <= 1900 * 1024) return structuredClone(battle);
    if (Buffer.byteLength(JSON.stringify(battle)) <= 240 * 1024) return structuredClone(battle);
    return { ...structuredClone(battle), coverage: 'partial', syncIssue: 'payload_too_large', cards: [],
      ...(battle.impacts ? { impacts: { source: 'unavailable' as const, collectorVersion: battle.impacts.collectorVersion, cards: [] } } : {}),
      context: { ...battle.context, deck: [], enemyIds: [], relicIds: [] } };
  }
  observeAttempt(runId: number, roomKey: string, epoch: string, attemptId: string): number {
    const k = key(runId, roomKey); const id = identity(epoch, attemptId); const old = this.state.attempts[k];
    if (old?.identities[id]) return old.identities[id];
    const next = structuredClone(this.state); const generation = (old?.generation ?? 0) + 1;
    next.attempts[k] = { generation, identities: { ...old?.identities, [id]: generation }, acknowledgedRevision: -1 };
    next.queue = next.queue.filter(p => key(p.runId, p.battle.roomKey) !== k); this.save(next); return generation;
  }
  enqueue(runId: number, battle: Sts2UsageBattle): boolean {
    const k = key(runId, battle.roomKey); const attempt = this.state.attempts[k];
    if (!attempt || battle.attemptGeneration !== attempt.generation || attempt.identities[identity(battle.collectorEpoch, battle.attemptId)] !== battle.attemptGeneration
      || battle.revision <= attempt.acknowledgedRevision) return false;
    const old = this.state.queue.find(p => key(p.runId, p.battle.roomKey) === k);
    if (old && old.battle.revision >= battle.revision) return false;
    if (!old && this.state.queue.length >= 2000) throw new Error('usage sync queue full');
    const next = structuredClone(this.state); next.queue = next.queue.filter(p => key(p.runId, p.battle.roomKey) !== k);
    next.queue.push({ runId, battle: this.bounded({ ...battle, coverage: next.partial ? 'partial' : battle.coverage }) }); this.save(next); return true;
  }
  pending(): Pending[] { return structuredClone(this.state.queue); }
  acknowledge(runId: number, receipts: Sts2UsageReceipt[]): void {
    const next = structuredClone(this.state);
    if (next.partial) for (const r of receipts) {
      if (r.accepted || !['old_generation', 'identity_conflict'].includes(r.reason) || !r.currentAttempt) continue;
      const pending = next.queue.find(p => p.runId === runId && p.battle.roomKey === r.roomKey && p.battle.attemptGeneration === r.attemptGeneration
        && p.battle.collectorEpoch === r.collectorEpoch && p.battle.attemptId === r.attemptId && p.battle.revision === r.revision);
      if (!pending) continue;
      const current = r.currentAttempt;
      if (!Number.isSafeInteger(current.attemptGeneration) || current.attemptGeneration < 1 || typeof current.collectorEpoch !== 'string' || typeof current.attemptId !== 'string') continue;
      const attempt = next.attempts[key(runId, r.roomKey)];
      const serverId = identity(current.collectorEpoch, current.attemptId);
      // If the journal still contains the server's old identity, align its position in the durable local ordering.
      const base = attempt.identities[serverId] ?? (serverId === identity(r.collectorEpoch, r.attemptId) ? r.attemptGeneration : r.attemptGeneration - 1);
      const delta = current.attemptGeneration - base;
      if (delta <= 0 || !Number.isSafeInteger(attempt.generation + delta)) continue;
      attempt.generation += delta;
      for (const id of Object.keys(attempt.identities)) attempt.identities[id] += delta;
      attempt.acknowledgedRevision = -1; pending.battle.attemptGeneration += delta;
    }
    next.queue = next.queue.filter(p => {
      const ack = receipts.find(r => r.accepted && runId === p.runId && r.roomKey === p.battle.roomKey && r.attemptGeneration === p.battle.attemptGeneration
        && r.collectorEpoch === p.battle.collectorEpoch && r.attemptId === p.battle.attemptId && r.revision === p.battle.revision);
      if (!ack) return true;
      next.attempts[key(runId, ack.roomKey)].acknowledgedRevision = ack.revision; return false;
    }); this.save(next);
  }
}
