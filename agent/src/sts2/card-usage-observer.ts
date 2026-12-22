import { fetchSts2UsagePage } from './card-usage-client.ts';
import { STS2_USAGE_BODY_LIMIT_BYTES } from './card-usage-types.ts';
import type { Sts2CardUsageStore } from './card-usage-store.ts';
import type { Sts2UsageBattle, Sts2UsageReceipt, Sts2UsageQueryContext } from './card-usage-types.ts';
import type { Sts2Chronicle } from './chronicle.ts';
import type { Sts2GameState } from './types.ts';

export class Sts2CardUsageObserver {
  private inFlight: Promise<void> | null = null;
  private syncInFlight: Promise<void> | null = null;
  private latest: { runId: number; session?: string } | null = null;
  private context: Sts2UsageQueryContext | null = null;
  private epoch: string | undefined;
  private battles: Sts2UsageBattle[] = [];
  constructor(private readonly options: { client: { apiBase: string }; store: Sts2CardUsageStore;
    publish: (runId: number, battles: Sts2UsageBattle[]) => Promise<Sts2UsageReceipt[] | null>; chronicle?: Sts2Chronicle }) {}
  getCurrentContext(): Sts2UsageQueryContext | null { return this.context ? { ...this.context } : null; }
  getCurrentBattles(runId: number, session?: string): Sts2UsageBattle[] {
    if (!session || this.latest?.runId !== runId || this.latest.session !== session || !this.context) return [];
    return structuredClone(this.battles.filter(battle => battle.collectorEpoch === this.epoch
      && ['characterId', 'gameVersion', 'solverVersion', 'ascension', 'act'].every(key =>
        battle.context[key as keyof Sts2UsageQueryContext] === this.context![key as keyof Sts2UsageQueryContext])));
  }
  observe({ runId, state }: { runId: number; state: Sts2GameState }): Promise<void> {
    const session = typeof state.run_session_id === 'string' ? state.run_session_id : this.latest?.runId === runId ? this.latest.session : undefined;
    if (this.latest?.runId !== runId || this.latest?.session !== session) { this.context = null; this.epoch = undefined; this.battles = []; }
    this.latest = { runId, session };
    if (!session) return this.flush();
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.collect(runId, session).catch(() => {}).finally(() => { this.inFlight = null; });
    return this.inFlight;
  }
  private async collect(runId: number, session: string): Promise<void> {
    const staged: Sts2UsageBattle[] = []; let cursor: string | undefined; let epoch: string | undefined; let revision: number | undefined; let truncated = false;
    const cursors = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const page = await fetchSts2UsagePage(this.options.client.apiBase, cursor, session);
      if (page?.status === 'ok' && this.latest?.runId === runId && this.latest.session === session && this.epoch !== page.collectorEpoch) {
        this.context = null; this.battles = [];
      }
      if (!page || page.status !== 'ok' || (epoch && epoch !== page.collectorEpoch) || (revision !== undefined && revision !== page.snapshotRevision)) return;
      epoch = page.collectorEpoch; revision = page.snapshotRevision; truncated ||= page.truncated; staged.push(...page.battles);
      cursor = page.nextCursor ?? undefined;
      if (!cursor) break;
      if (cursors.has(cursor) || i === 199 || staged.length > 200) return; cursors.add(cursor);
    }
    if (this.latest?.runId !== runId || this.latest.session !== session) return;
    this.epoch = epoch; this.context = null; this.battles = [];
    for (const b of staged) {
      const attemptGeneration = this.options.store.observeAttempt(runId, b.roomKey, b.collectorEpoch, b.attemptId);
      const accepted = this.options.store.enqueue(runId, { ...b, attemptGeneration, coverage: truncated ? 'partial' : b.coverage });
      if (accepted && b.status !== 'active') this.options.chronicle?.recordEvent({ runId, timestamp: Date.parse(b.observedAt), act: b.context.act, floor: b.context.floor,
        type: 'card_usage', summary: b.impacts?.source === 'ritsumetrics'
          ? `律析卡牌表现：${b.impacts.cards.length}个卡种，共${b.impacts.cards.reduce((sum,c)=>sum+c.plays,0)}次出手`
          : b.context.collectorVersion >= 2 ? (b.impacts ? '战斗已结束，律析数据未取得' : '战斗已结束，等待律析数据')
          : `历史自建使用记录：${b.cards.length}项`,
        details: { roomKey: b.roomKey, attemptId: b.attemptId, revision: b.revision,
          ...(b.outcome ? {outcome:b.outcome} : {}),
          ...(b.impacts || b.context.collectorVersion >= 2 ? { impacts: b.impacts ? {...b.impacts,
            ...(b.impacts.evidence ? {evidence:{...b.impacts.evidence,payload:undefined}} : {})} : null } : { cards: b.cards }) } });
    }
    const newest = staged.at(-1)?.context;
    if (newest?.gameVersion && newest.solverVersion) this.context = { characterId: newest.characterId, gameVersion: newest.gameVersion,
      solverVersion: newest.solverVersion, ascension: newest.ascension, act: newest.act };
    if (this.context) this.battles = staged.map(battle => ({ ...battle, coverage: truncated ? 'partial' : battle.coverage }));
    await this.flush();
  }
  flush(): Promise<void> {
    if (this.syncInFlight) return this.syncInFlight;
    this.syncInFlight = this.sync().catch(() => {}).finally(() => { this.syncInFlight = null; }); return this.syncInFlight;
  }
  private async sync(): Promise<void> {
    const pending = this.options.store.pending();
    for (const runId of new Set(pending.map(p => p.runId))) {
      const battles = pending.filter(p => p.runId === runId).map(p => p.battle);
      for (let offset = 0; offset < battles.length; offset += 20) {
        let batch = battles.slice(offset, offset + 20);
        if (Buffer.byteLength(JSON.stringify({ character_id: 2, runId, battles: batch })) > STS2_USAGE_BODY_LIMIT_BYTES) {
          for (const b of batch) { const receipts = await this.options.publish(runId, [b]); if (receipts) this.options.store.acknowledge(runId, receipts); }
        } else { const receipts = await this.options.publish(runId, batch); if (receipts) this.options.store.acknowledge(runId, receipts); }
      }
    }
  }
}
