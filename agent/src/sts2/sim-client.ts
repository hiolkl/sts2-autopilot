import type { Sts2ChoiceCandidate } from './cognitive-choice.ts';
import type { Sts2CardState, Sts2GameState } from './types.ts';

export interface Sts2Simulation {
  status: 'ok';
  seeds: number;
  inner_samples: number;
  turns: number;
  elapsed_ms: number;
  baseline_dpt: number;
  options: Array<{
    index: number;
    dpt: number;
    dpt_delta: number | null;
    hand_clog_rate: number;
    dilution_risk: 'low' | 'medium' | 'high' | null;
  }>;
  limitations: string[];
  unsupported_relics: string[];
  metric_definitions: Record<string, unknown>;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonnegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function positiveInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

function stringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}

function parseSimulation(value: unknown, indices: Set<number>, seeds: number): Sts2Simulation | null {
  if (!record(value) || value.status !== 'ok' || value.seeds !== seeds
    || !positiveInteger(value.inner_samples) || !positiveInteger(value.turns)
    || !nonnegative(value.elapsed_ms) || !nonnegative(value.baseline_dpt)
    || !stringArray(value.limitations) || !stringArray(value.unsupported_relics)
    || !record(value.metric_definitions) || !Array.isArray(value.options)
    || value.options.length !== indices.size) return null;
  const seen = new Set<number>();
  for (const option of value.options) {
    if (!record(option) || !Number.isSafeInteger(option.index)
      || !indices.has(option.index as number) || seen.has(option.index as number)
      || !nonnegative(option.dpt)
      || !(option.dpt_delta === null || typeof option.dpt_delta === 'number' && Number.isFinite(option.dpt_delta))
      || !nonnegative(option.hand_clog_rate) || option.hand_clog_rate > 1
      || ![null, 'low', 'medium', 'high'].includes(option.dilution_risk as string | null)) return null;
    seen.add(option.index as number);
  }
  return value as unknown as Sts2Simulation;
}

function simulationCard(card: Sts2CardState): { id: string; upgrade: number } | null {
  const upgrade = card.upgrades ?? (card.is_upgraded ? 1 : 0);
  if (typeof card.id !== 'string' || !card.id.trim() || !Number.isSafeInteger(upgrade) || upgrade < 0) return null;
  return { id: card.id, upgrade };
}

/** Returns null when the state or HTTP response cannot support a reward comparison. */
export async function evaluateSts2Choices(input: {
  apiBase: string;
  timeoutMs: number;
  seeds: number;
  state: Sts2GameState;
  candidates: Sts2ChoiceCandidate[];
}, fetchFn: typeof fetch = fetch): Promise<Sts2Simulation | null> {
  const { state, candidates } = input;
  const character = state.player?.character_id
    ?? state.run?.character_id
    ?? state.run?.character
    ?? state.player?.character
    ?? state.player?.class;
  if (state.state_type !== 'card_reward' || !character?.trim() || !state.player?.deck
    || !Number.isSafeInteger(input.seeds) || input.seeds < 50 || input.seeds > 100
    || !positiveInteger(input.timeoutMs) || !candidates.length) return null;
  const deck = state.player.deck.map(simulationCard);
  if (deck.some(card => card === null)) return null;
  const cards = state.card_reward?.cards ?? [];
  const indices = new Set<number>();
  const options: Array<{ index: number; card: { id: string; upgrade: number } | null }> = [];
  for (const candidate of candidates) {
    if (!Number.isSafeInteger(candidate.index) || indices.has(candidate.index)) return null;
    indices.add(candidate.index);
    if (candidate.index === -1 && state.card_reward?.can_skip !== false) {
      options.push({ index: -1, card: null });
    } else {
      const card = cards.find((item, position) => (item.index ?? position) === candidate.index);
      const mapped = card && simulationCard(card);
      if (!mapped) return null;
      options.push({ index: candidate.index, card: mapped });
    }
  }
  try {
    const endpoint = new URL(input.apiBase);
    endpoint.pathname = `${endpoint.pathname.replace(/\/$/, '')}/api/sim/eval-choice`;
    const response = await fetchFn(endpoint, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ character, deck, relics: (state.player.relics ?? []).map(relic => relic.id), candidates: options, seeds: input.seeds }),
      signal: AbortSignal.timeout(input.timeoutMs),
    });
    if (!response.ok) return null;
    return parseSimulation(await response.json(), indices, input.seeds);
  } catch {
    return null;
  }
}
