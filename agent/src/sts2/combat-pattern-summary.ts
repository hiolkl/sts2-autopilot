/**
 * STS2 局内战斗节奏摘要提取器：
 * 从 `impacts.evidence.payload`（gzip-base64）用纯确定性规则提炼单场战斗的回合节奏、
 * 爆发/稳防特征与主力非基础牌，输出 <= 80 字中文摘要供 `deck_combat_health.recent_win_patterns` 使用。
 */
import { gunzipSync } from 'node:zlib';
import type { Sts2CombatEvidence } from './card-usage-types.ts';

export interface Sts2DecompressedEvidenceHandCard {
  modelId?: string;
  name?: string;
  cost?: number | string | null;
  starCost?: number | string | null;
  type?: string | null;
  rarity?: string | null;
  can_play?: boolean;
  unplayable?: boolean;
}

export interface Sts2DecompressedEvidence {
  roundCount?: number;
  stateSamples?: Array<{
    moment?: string;
    phase?: string;
    round?: number;
    side?: string;
    energy?: number;
    stars?: number;
    hand?: Sts2DecompressedEvidenceHandCard[];
  }>;
  events?: Array<{
    round?: number;
    metricId?: string;
    value?: number;
    subject?: { kind?: string };
    target?: { kind?: string };
    source?: { kind?: string; modelId?: string; displayName?: string };
  }>;
}

export interface Sts2CombatPatternInput {
  combatType: string;
  enemyIds?: readonly string[];
  turnsTaken?: number;
  hpLost?: number;
  evidence: Sts2CombatEvidence | Sts2DecompressedEvidence | null | undefined;
}

interface RoundBucket {
  damage: number;
  block: number;
  energySpent: number;
  maxEnergyAvailable: number;
  plays: number;
  cards: Map<string, { name: string; count: number }>;
}

const MAX_SUMMARY_CHARS = 80;

function isBasicStrikeOrDefend(cardId: string, displayName: string): boolean {
  const baseName = displayName.replace(/\++$/u, '').trim();
  const baseId = cardId
    .replace(/^CARD\./iu, '')
    .trim()
    .toUpperCase()
    .replace(/_(IRONCLAD|SILENT|DEFECT|NECROBINDER|REGENT|FOOL|DEPRIVED|WATCHER)$/u, '');
  return baseId === 'STRIKE' || baseId === 'DEFEND' || baseName === '打击' || baseName === '防御';
}

function clampSummary(text: string): string {
  const chars = Array.from(text.replace(/\s+/gu, ' ').trim());
  if (chars.length <= MAX_SUMMARY_CHARS) return chars.join('');
  return `${chars.slice(0, MAX_SUMMARY_CHARS - 1).join('')}…`;
}

function combatTypeLabel(combatType: string): string {
  const lower = combatType.trim().toLowerCase();
  if (lower === 'elite') return '精英';
  if (lower === 'boss') return 'Boss';
  return '普通';
}

/** 安全解压 `impacts.evidence` 的 gzip-base64 载荷；状态非 complete 或损坏时返回 null。 */
export function decompressSts2CombatEvidence(
  evidence: Sts2CombatEvidence | Sts2DecompressedEvidence | null | undefined,
): Sts2DecompressedEvidence | null {
  if (!evidence || typeof evidence !== 'object') return null;
  if ('events' in evidence && Array.isArray(evidence.events)) {
    return evidence as Sts2DecompressedEvidence;
  }
  const raw = evidence as Sts2CombatEvidence;
  if (raw.status !== 'complete' || raw.encoding !== 'gzip-base64' || typeof raw.payload !== 'string' || !raw.payload) {
    return null;
  }
  try {
    const jsonText = gunzipSync(Buffer.from(raw.payload, 'base64')).toString('utf8');
    const parsed = JSON.parse(jsonText) as Sts2DecompressedEvidence | null;
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.events)) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** 从单场战斗 evidence 中提取 1 行高信息密度打法摘要（<= 80 字）；异常或数据不足时返回 null。 */
export function extractSts2CombatPatternSummary(input: Sts2CombatPatternInput): string | null {
  try {
    const ev = decompressSts2CombatEvidence(input.evidence);
    if (!ev || !Array.isArray(ev.events) || ev.events.length === 0) return null;

    const rounds = new Map<number, RoundBucket>();
    const getRound = (r: number): RoundBucket => {
      let bucket = rounds.get(r);
      if (!bucket) {
        bucket = { damage: 0, block: 0, energySpent: 0, maxEnergyAvailable: 0, plays: 0, cards: new Map() };
        rounds.set(r, bucket);
      }
      return bucket;
    };

    for (const s of ev.stateSamples ?? []) {
      const r = s?.round;
      if (typeof r !== 'number' || !Number.isFinite(r) || r < 1) continue;
      if (s.side === 'Player' && typeof s.energy === 'number' && Number.isFinite(s.energy)) {
        const b = getRound(r);
        if (s.energy > b.maxEnergyAvailable) b.maxEnergyAvailable = s.energy;
      }
    }

    const totalCards = new Map<string, { name: string; count: number }>();
    for (const e of ev.events) {
      const r = e?.round;
      if (typeof r !== 'number' || !Number.isFinite(r) || r < 1) continue;
      if (e.subject?.kind !== 'Player') continue;
      const metric = e.metricId;
      const val = typeof e.value === 'number' && Number.isFinite(e.value) ? e.value : 0;

      if (metric === 'core.damage.dealt' && e.target?.kind === 'Monster' && val > 0) {
        getRound(r).damage += val;
      } else if (metric === 'core.block.gained' && val > 0) {
        getRound(r).block += val;
      } else if (metric === 'core.energy.spent' && val > 0) {
        getRound(r).energySpent += val;
      } else if (metric === 'core.card.played') {
        const b = getRound(r);
        b.plays += 1;
        if (e.source?.kind === 'Card') {
          const cid = String(e.source.modelId ?? '').trim();
          const cname = String(e.source.displayName ?? cid).trim();
          if (cid && cname && !isBasicStrikeOrDefend(cid, cname)) {
            const key = cname.replace(/\++$/u, '').trim();
            const rCard = b.cards.get(key) ?? { name: key, count: 0 };
            rCard.count += 1;
            b.cards.set(key, rCard);

            const tCard = totalCards.get(key) ?? { name: key, count: 0 };
            tCard.count += 1;
            totalCards.set(key, tCard);
          }
        }
      }
    }

    if (rounds.size === 0) return null;
    const sortedRounds = [...rounds.entries()].sort((a, b) => a[0] - b[0]);
    const totalRounds = Math.max(
      typeof input.turnsTaken === 'number' && input.turnsTaken > 0 ? input.turnsTaken : 0,
      typeof ev.roundCount === 'number' && ev.roundCount > 0 ? ev.roundCount : 0,
      sortedRounds[sortedRounds.length - 1][0],
    );

    let totalDamage = 0;
    let totalBlock = 0;
    let totalPlays = 0;
    let peakRound = sortedRounds[0][0];
    let peakDamage = -1;
    let maxTurnPlays = 0;
    let maxTurnEnergy = 0;

    for (const [rNum, b] of sortedRounds) {
      totalDamage += b.damage;
      totalBlock += b.block;
      totalPlays += b.plays;
      if (b.damage > peakDamage) {
        peakDamage = b.damage;
        peakRound = rNum;
      }
      if (b.plays > maxTurnPlays) maxTurnPlays = b.plays;
      const turnEnergy = Math.max(b.energySpent, b.maxEnergyAvailable);
      if (turnEnergy > maxTurnEnergy) maxTurnEnergy = turnEnergy;
    }

    if (totalPlays === 0 && totalDamage === 0 && totalBlock === 0) return null;

    const peakSharePct = totalDamage > 0 ? Math.round((peakDamage / totalDamage) * 100) : 0;
    const prePeakRounds = sortedRounds.filter(([rNum]) => rNum < peakRound);
    const prePeakAvgBlock = prePeakRounds.length > 0
      ? Math.round(prePeakRounds.reduce((sum, [, b]) => sum + b.block, 0) / prePeakRounds.length)
      : Math.round(totalBlock / sortedRounds.length);
    const avgPlays = totalPlays / sortedRounds.length;

    let styleTag = '均衡推进';
    if (totalRounds <= 3 && (peakSharePct >= 50 || totalDamage >= 60)) {
      styleTag = '前期抢杀';
    } else if (totalRounds >= 4 && peakRound >= 3 && peakSharePct >= 45) {
      styleTag = prePeakAvgBlock >= 10 ? '稳防蓄势爆发' : '蓄势爆发';
    } else if (maxTurnPlays >= 7 || avgPlays >= 5.5) {
      styleTag = '高频循环';
    } else if (totalRounds >= 6 && peakSharePct < 45) {
      styleTag = '长线成长';
    }

    // 优先取爆发回合打出的高频非基础牌，不足时用整场主力牌补足最多 3 张
    const peakBucket = rounds.get(peakRound);
    const keyCardsPool = peakBucket && peakBucket.cards.size > 0 && styleTag.includes('爆发')
      ? [...peakBucket.cards.values()]
      : [...totalCards.values()];
    const topCards = keyCardsPool
      .sort((a, b) => b.count - a.count)
      .slice(0, 3)
      .map(c => c.name);
    if (topCards.length < 2 && totalCards.size > topCards.length) {
      for (const c of [...totalCards.values()].sort((a, b) => b.count - a.count)) {
        if (!topCards.includes(c.name)) topCards.push(c.name);
        if (topCards.length >= 2) break;
      }
    }

    const hpPart = typeof input.hpLost === 'number' && Number.isFinite(input.hpLost)
      ? `(${input.hpLost}伤)`
      : '';
    const header = `${combatTypeLabel(input.combatType)}${totalRounds}T${hpPart}`;

    let metricPart = '';
    if (styleTag === '高频循环') {
      metricPart = `单回最高${maxTurnPlays}牌/${maxTurnEnergy}费`;
      if (peakDamage > 0) metricPart += `，T${peakRound}峰伤${Math.round(peakDamage)}`;
    } else if (styleTag.includes('爆发')) {
      metricPart = `T${peakRound}打${peakSharePct}%(峰${Math.round(peakDamage)})`;
      if (prePeakAvgBlock > 0) metricPart += `/前均盾${prePeakAvgBlock}`;
    } else {
      metricPart = `T${peakRound}峰伤${Math.round(peakDamage)}(${peakSharePct}%)`;
      if (prePeakAvgBlock > 0) metricPart += `/均盾${Math.round(totalBlock / sortedRounds.length)}`;
    }

    const cardsPart = topCards.length > 0 ? `，主力:${topCards.join('·')}` : '';
    return clampSummary(`${header}:${styleTag}，${metricPart}${cardsPart}`);
  } catch {
    return null;
  }
}

/**
 * 从近期战斗的 `impacts.evidence` 中聚合玩家非斩杀回合结束时的能量余量。
 * 无有效回合结束采样点或解压失败时静默返回 undefined。
 */
export function summarizeSts2CombatEnergyHealth(
  battles: ReadonlyArray<{
    impacts?: { evidence?: Sts2CombatEvidence | Sts2DecompressedEvidence | null };
  }>,
): {
  avgEndTurnEnergy: number;
  zeroEnergyEndTurnPct: number;
} | undefined {
  let validEndTurns = 0;
  let energySum = 0;
  let zeroEnergyTurns = 0;

  for (const battle of battles) {
    const ev = decompressSts2CombatEvidence(battle.impacts?.evidence);
    if (!ev || !Array.isArray(ev.stateSamples)) continue;

    for (const sample of ev.stateSamples) {
      if (!sample || sample.side !== 'Player' || sample.phase !== 'End' || sample.moment !== 'phase') continue;
      if (typeof sample.energy !== 'number' || !Number.isFinite(sample.energy)) continue;

      const energy = sample.energy;
      validEndTurns += 1;
      energySum += energy;
      if (energy === 0) zeroEnergyTurns += 1;
    }
  }

  if (validEndTurns === 0) return undefined;
  return {
    avgEndTurnEnergy: Math.round((energySum / validEndTurns) * 100) / 100,
    zeroEnergyEndTurnPct: Math.round((zeroEnergyTurns / validEndTurns) * 100),
  };
}

/** 回合末手牌余量 ≥8 时，下回合默认抽 5 张极易触发手牌上限溢出。 */
const HIGH_END_TURN_HAND_THRESHOLD = 8;

/**
 * 从近期战斗的 `impacts.evidence` 中聚合玩家回合结束时的剩余手牌数。
 * 仅在平均余牌偏高（>=5）或高余牌回合占比偏高（>=20%）时附带高频滞留卡名，避免平时冗余占用上下文。
 */
export function summarizeSts2CombatHandHealth(
  battles: ReadonlyArray<{
    impacts?: { evidence?: Sts2CombatEvidence | Sts2DecompressedEvidence | null };
  }>,
): {
  avgEndTurnHand: number;
  highHandEndTurnPct: number;
  topEndTurnHandCards?: string[];
} | undefined {
  let validEndTurns = 0;
  let handSum = 0;
  let highHandTurns = 0;
  const cardCounts = new Map<string, number>();

  for (const battle of battles) {
    const ev = decompressSts2CombatEvidence(battle.impacts?.evidence);
    if (!ev || !Array.isArray(ev.stateSamples)) continue;

    for (const sample of ev.stateSamples) {
      if (!sample || sample.side !== 'Player' || sample.phase !== 'End' || sample.moment !== 'phase') continue;
      if (!Array.isArray(sample.hand)) continue;

      const handSize = sample.hand.length;
      validEndTurns += 1;
      handSum += handSize;
      if (handSize >= HIGH_END_TURN_HAND_THRESHOLD) highHandTurns += 1;

      for (const card of sample.hand) {
        const name = (card?.name || card?.modelId || '').trim();
        if (!name) continue;
        cardCounts.set(name, (cardCounts.get(name) ?? 0) + 1);
      }
    }
  }

  if (validEndTurns === 0) return undefined;
  const avgEndTurnHand = Math.round((handSum / validEndTurns) * 10) / 10;
  const highHandEndTurnPct = Math.round((highHandTurns / validEndTurns) * 100);
  const topEndTurnHandCards = (avgEndTurnHand >= 5 || highHandEndTurnPct >= 20)
    ? [...cardCounts.entries()]
        .filter(([, count]) => count >= 2)
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-CN'))
        .slice(0, 4)
        .map(([name, count]) => `${name}×${count}`)
    : [];

  return {
    avgEndTurnHand,
    highHandEndTurnPct,
    ...(topEndTurnHandCards.length > 0 ? { topEndTurnHandCards } : {}),
  };
}
