import { gunzipSync } from 'node:zlib';

export interface Sts2UsageCard {
  cardId: string; name: string; masterDeckInstanceId?: string | null; upgrades: number; enchantments: string[]; type: string; description: string;
  drawCount: number; handEntries: number; resolvedEntries: number; playedEntries: number; unusedDiscardEntries: number;
  unplayedExhaustEntries: number; effectPlayCount: number; replayCount: number; unresolvedEntries: number; specialUse: 'none' | 'observed' | 'uncertain';
}
export interface Sts2UsageContext {
  characterId: string; ascension: number; act: number; floor: number; combatType: string; enemyIds: string[];
  gameVersion?: string | null; solverVersion?: string | null; collectorVersion: number;
  deck: Array<{ id: string; copies: number; rarity?: string | null; name?: string | null; type?: string | null }>; relicIds: string[];
}
export interface Sts2CardImpact {
  cardId: string; plays: number; occurrences: number;
  draws?: number; discards?: number; exhausts?: number;
  damageContribution: number; hpContribution: number; overkill: number; damageAmplified: number; damagePrevented: number;
  defenseContribution: number; blockGained: number; healingContribution: number; energySpent: number;
}
export interface Sts2BattleImpacts {
  source: 'ritsumetrics' | 'unavailable'; collectorVersion: number; cards: Sts2CardImpact[];
  evidence?: Sts2CombatEvidence;
}
export const STS2_USAGE_BODY_LIMIT_BYTES = 2 * 1024 * 1024;
export interface Sts2CombatEvidence {
  version: 1; source: 'ritsumetrics'; encoding: 'gzip-base64'; status: 'complete' | 'partial' | 'unavailable';
  reason?: string | null; sha256?: string | null; rawBytes: number; payload?: string | null;
}
function isCombatEvidence(e: Sts2CombatEvidence): boolean {
  if (!e || e.version !== 1 || e.source !== 'ritsumetrics' || e.encoding !== 'gzip-base64'
    || !['complete','partial','unavailable'].includes(e.status) || !integer(e.rawBytes) || e.rawBytes > 32*1024*1024
    || e.reason != null && !text(e.reason)) return false;
  if (e.status === 'unavailable') return e.rawBytes === 0 && e.payload == null && e.sha256 == null;
  return typeof e.payload === 'string' && e.payload.length > 0 && e.payload.length <= Math.ceil(1024*1024/3)*4
    && typeof e.sha256 === 'string' && /^[a-f0-9]{64}$/u.test(e.sha256);
}
export interface Sts2UsageBattle {
  roomKey: string; attemptGeneration: number; collectorEpoch: string; attemptId: string; revision: number; observedAt: string;
  status: 'active' | 'complete' | 'abandoned'; coverage: 'complete' | 'partial'; controlSource: 'solver_observed' | 'manual' | 'heuristic' | 'mixed' | 'unknown';
  context: Sts2UsageContext; cards: Sts2UsageCard[];
  impacts?: Sts2BattleImpacts;
  outcome?: { source:'game_combat_state'; sample:'before_player_cleanup' | 'before_defeat_reset'; turnsTaken:number; finalExhaustPileCount:number };
  syncIssue?: 'payload_too_large';
}
export interface Sts2UsagePage {
  status: 'ok' | 'cursor_expired'; run_session_id: string; collectorEpoch: string; snapshotRevision: number;
  nextCursor?: string | null; truncated: boolean; battles: Sts2UsageBattle[];
}
export interface Sts2UsageReceipt {
  roomKey: string; attemptGeneration: number; collectorEpoch: string; attemptId: string; revision: number; accepted: boolean; reason: string;
  currentAttempt?: { attemptGeneration: number; collectorEpoch: string; attemptId: string };
}
export interface Sts2UsageQueryContext { characterId: string; gameVersion: string; solverVersion: string; ascension: number; act: number; floor?: number; }

function integer(v: unknown): v is number { return Number.isSafeInteger(v) && (v as number) >= 0; }
function text(v: unknown): v is string { return typeof v === 'string' && v.length > 0 && v.length <= 160; }
function strings(v: unknown, max = 100): boolean { return Array.isArray(v) && v.length <= max && v.every(text); }
function isSts2BattleImpacts(value: Sts2BattleImpacts): boolean {
  if (!value || !['ritsumetrics', 'unavailable'].includes(value.source) || !integer(value.collectorVersion) || value.collectorVersion < 1
    || !Array.isArray(value.cards) || value.cards.length > 100 || (value.source === 'unavailable' && value.cards.length > 0)) return false;
  if (value.evidence !== undefined && !isCombatEvidence(value.evidence)) return false;
  const ids = new Set<string>();
  return value.cards.every(card => {
    if (!card || !text(card.cardId) || ids.has(card.cardId) || !integer(card.plays) || !integer(card.occurrences)
      || ['draws','discards','exhausts'].some(key => {
        const amount=card[key as 'draws' | 'discards' | 'exhausts'];
        return (value.collectorVersion >= 2 || amount !== undefined) && !integer(amount);
      })
      || ![card.damageContribution, card.hpContribution, card.overkill, card.damageAmplified, card.damagePrevented,
        card.defenseContribution, card.blockGained, card.healingContribution, card.energySpent]
        .every(amount => typeof amount === 'number' && Number.isFinite(amount) && amount >= 0)) return false;
    ids.add(card.cardId); return true;
  });
}
export function isSts2UsageBattle(value: unknown): value is Sts2UsageBattle {
  if (!value || typeof value !== 'object') return false;
  const b = value as Sts2UsageBattle; const c = b.context;
  if (b.outcome !== undefined && (!b.outcome || b.outcome.source !== 'game_combat_state'
    || !['before_player_cleanup','before_defeat_reset'].includes(b.outcome.sample)
    || !integer(b.outcome.turnsTaken) || !integer(b.outcome.finalExhaustPileCount))) return false;
  if (b.impacts !== undefined && !isSts2BattleImpacts(b.impacts)) return false;
  if (!text(b.roomKey) || !text(b.collectorEpoch) || !text(b.attemptId) || !integer(b.revision) || !integer(b.attemptGeneration)
    || (b.syncIssue !== undefined && (b.syncIssue !== 'payload_too_large' || b.coverage !== 'partial'))
    || !['active', 'complete', 'abandoned'].includes(b.status) || !['complete', 'partial'].includes(b.coverage)
    || !['solver_observed', 'manual', 'heuristic', 'mixed', 'unknown'].includes(b.controlSource)
    || typeof b.observedAt !== 'string' || !Number.isFinite(Date.parse(b.observedAt)) || !c
    || !text(c.characterId) || !integer(c.ascension) || !integer(c.act) || c.act < 1 || !integer(c.floor)
    || !text(c.combatType) || !strings(c.enemyIds) || !strings(c.relicIds) || !integer(c.collectorVersion)
    || (c.gameVersion != null && !text(c.gameVersion)) || (c.solverVersion != null && !text(c.solverVersion))
    || !Array.isArray(c.deck) || c.deck.length > 200 || c.deck.some(d => !d || !text(d.id) || !integer(d.copies) || d.copies < 1 || (d.rarity != null && !text(d.rarity)))
    || c.deck.some(d => (d.name != null && !text(d.name)) || (d.type != null && !text(d.type)))
    || !Array.isArray(b.cards) || b.cards.length > 100) return false;
  return b.cards.every(r => r && text(r.cardId) && text(r.name) && (r.masterDeckInstanceId == null || text(r.masterDeckInstanceId))
    && integer(r.upgrades) && strings(r.enchantments, 10) && text(r.type) && typeof r.description === 'string' && r.description.length <= 4000
    && ['none', 'observed', 'uncertain'].includes(r.specialUse)
    && [r.drawCount, r.handEntries, r.resolvedEntries, r.playedEntries, r.unusedDiscardEntries, r.unplayedExhaustEntries, r.effectPlayCount, r.replayCount, r.unresolvedEntries].every(integer)
    && r.playedEntries <= r.resolvedEntries && r.resolvedEntries <= r.handEntries && r.resolvedEntries === r.playedEntries + r.unusedDiscardEntries
    && r.resolvedEntries + r.unplayedExhaustEntries + r.unresolvedEntries <= r.handEntries);
}

interface EvidenceEvent {
  metricId?: string;
  value?: number;
  source?: { key?: string };
  tags?: Record<string, string>;
}

/**
 * 修正能力牌触发效果的归因归属。
 *
 * ritsumetrics 将能力牌在后续出牌/回合结算时触发的伤害或格挡（如《群蛇形态》《余像》《幻影利刃》）
 * 记在触发它的卡牌 `source.key = card:...` 上，而在 `tags['view.effect.key']` 保留了真实能力 `power:...`。
 * 这里在存在 `evidence.payload` 时将对应贡献从触发牌转回同场打出的对应能力牌，保持单场总和守恒。
 */
export function resolveBattleCardImpacts(battle: Sts2UsageBattle): Sts2CardImpact[] {
  const rawCards = battle.impacts?.cards;
  if (!rawCards?.length) return [];
  const evidence = battle.impacts?.evidence;
  if (!evidence?.payload || evidence.encoding !== 'gzip-base64') return rawCards;

  let events: EvidenceEvent[] | undefined;
  try {
    const parsed = JSON.parse(gunzipSync(Buffer.from(evidence.payload, 'base64')).toString('utf8')) as {
      events?: EvidenceEvent[];
    };
    if (Array.isArray(parsed?.events)) events = parsed.events;
  } catch {
    return rawCards;
  }
  if (!events?.length) return rawCards;

  const cloned = rawCards.map(card => ({ ...card }));
  const byCardId = new Map<string, Sts2CardImpact>();
  const byNormalized = new Map<string, Sts2CardImpact>();
  for (const card of cloned) {
    const id = card.cardId.toUpperCase();
    byCardId.set(id, card);
    byNormalized.set(id.replace(/_/g, ''), card);
  }

  for (const event of events) {
    const metric = event.metricId;
    if (
      metric !== 'core.damage.contribution'
      && metric !== 'core.damage.amplified'
      && metric !== 'core.defense.contribution'
      && metric !== 'core.block.gained'
    ) {
      continue;
    }
    const value = Number(event.value ?? 0);
    if (!(value > 0)) continue;

    const srcKey = String(event.source?.key ?? '');
    const effKey = String(event.tags?.['view.effect.key'] ?? '');
    const powerToken = effKey.startsWith('power:')
      ? effKey.slice(6)
      : srcKey.startsWith('power:')
        ? srcKey.slice(6)
        : '';
    if (!powerToken) continue;

    const powerId = powerToken.split('\x1f')[0].toUpperCase();
    const base = powerId.endsWith('_POWER') ? powerId.slice(0, -6) : powerId;
    const targetCard = byNormalized.get(base.replace(/_/g, ''));
    if (!targetCard) continue;

    const triggerCard = srcKey.startsWith('card:') ? byCardId.get(srcKey.slice(5).toUpperCase()) : undefined;
    if (triggerCard === targetCard) continue;

    if (metric === 'core.damage.contribution') {
      if (triggerCard) triggerCard.damageContribution = Math.max(0, triggerCard.damageContribution - value);
      targetCard.damageContribution += value;
    } else if (metric === 'core.damage.amplified') {
      if (triggerCard) triggerCard.damageAmplified = Math.max(0, triggerCard.damageAmplified - value);
      targetCard.damageAmplified += value;
    } else if (metric === 'core.defense.contribution') {
      if (triggerCard) triggerCard.defenseContribution = Math.max(0, triggerCard.defenseContribution - value);
      targetCard.defenseContribution += value;
    } else {
      if (triggerCard) triggerCard.blockGained = Math.max(0, triggerCard.blockGained - value);
      targetCard.blockGained += value;
    }
  }
  return cloned;
}
