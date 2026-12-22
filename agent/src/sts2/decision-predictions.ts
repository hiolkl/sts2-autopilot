/**
 * 从已落库的 STS2 决策状态（`state_json`）提取各选项的预测信息，
 * 供群聊回查（`sts2_learning` context）、实时决策事件流与群友纠错器共用。
 */

export interface Sts2OptionPredictionSummary {
  /** 选项序号（若存在）。 */
  index?: number;
  /** 选项名称或预测来源分组名。 */
  option: string;
  /** 清洗去重后的预测结果列表。 */
  predicted: string[];
}

export interface ExtractSts2PredictionsOptions {
  /** 紧凑模式（用于摘要与群友纠错），默认 false。 */
  compact?: boolean;
  /** 最多返回多少组选项预测。 */
  maxItems?: number;
  /** 单条预测文本最大字符数。 */
  maxTextChars?: number;
}

function cleanText(raw: unknown, maxChars: number): string {
  const cleaned = String(raw ?? '')
    .replace(/\[\/?[a-z_]+\]/giu, '')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!cleaned) return '';
  return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars - 1)}…` : cleaned;
}

/** 文本去重并剔除被更长带冒号描述前缀覆盖的纯名称冗余项（如 `"违逆：..."` 后的 `"违逆"`）。 */
function dedupePredictions(items: string[], maxPerOption: number): string[] {
  const unique: string[] = [];
  for (const item of items) {
    if (!item || unique.includes(item)) continue;
    unique.push(item);
  }
  const filtered = unique.filter(item => {
    if (item.includes('：') || item.includes(':')) return true;
    return !unique.some(other => other !== item && (other.startsWith(`${item}：`) || other.startsWith(`${item}:`)));
  });
  return filtered.slice(0, maxPerOption);
}

function collectStructuredPredictionTexts(
  entries: unknown,
  maxChars: number,
): string[] {
  if (!Array.isArray(entries)) return [];
  const out: string[] = [];
  for (const raw of entries) {
    if (!raw || typeof raw !== 'object') continue;
    const entry = raw as Record<string, unknown>;
    const card = entry.Card && typeof entry.Card === 'object' ? (entry.Card as Record<string, unknown>) : null;
    if (card) {
      const name = cleanText(card.name ?? card.id, maxChars);
      const desc = cleanText(card.description, maxChars);
      if (name) out.push(desc ? `${name}：${desc}` : name);
      continue;
    }
    const name = cleanText(entry.Name ?? entry.display_name ?? entry.relic_name, maxChars);
    const text = cleanText(entry.Text ?? entry.description, maxChars);
    if (name && text) {
      out.push(`${name}：${text}`);
      continue;
    }
    if (name) out.push(name);
    if (text) out.push(text);
    if (Array.isArray(entry.CardNames)) {
      const cardNames = entry.CardNames.map(c => cleanText(c, maxChars)).filter(Boolean);
      if (cardNames.length) out.push(`卡牌：${cardNames.join('、')}`);
    }
  }
  return out;
}

function collectFollowUpPredictions(entries: unknown, maxChars: number): string[] {
  if (!Array.isArray(entries)) return [];
  const out: string[] = [];
  for (const raw of entries) {
    if (typeof raw === 'string') {
      const t = cleanText(raw, maxChars);
      if (t) out.push(t);
      continue;
    }
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    if (Array.isArray(item.cards) || Array.isArray(item.Cards)) {
      const cards = (item.cards ?? item.Cards) as Array<Record<string, unknown> | string>;
      const names = cards
        .map(c => (typeof c === 'string' ? cleanText(c, maxChars) : cleanText(c?.name ?? c?.id, maxChars)))
        .filter(Boolean);
      if (names.length) out.push(names.join('、'));
      continue;
    }
    const label = cleanText(item.label ?? item.name ?? item.text ?? item.title, maxChars);
    if (label) out.push(label);
  }
  return out;
}

function extractEventPredictions(
  stateObj: Record<string, unknown>,
  maxChars: number,
  maxPerOption: number,
): Sts2OptionPredictionSummary[] {
  const summaries: Sts2OptionPredictionSummary[] = [];
  const eventObj = stateObj.event && typeof stateObj.event === 'object'
    ? (stateObj.event as Record<string, unknown>)
    : null;

  if (eventObj && Array.isArray(eventObj.options)) {
    for (const rawOpt of eventObj.options) {
      if (!rawOpt || typeof rawOpt !== 'object') continue;
      const opt = rawOpt as Record<string, unknown>;
      const rawPredicted: string[] = [];
      if (Array.isArray(opt.predicted)) {
        for (const p of opt.predicted) {
          const t = cleanText(p, maxChars);
          if (t) rawPredicted.push(t);
        }
      } else if (typeof opt.predicted === 'string') {
        const t = cleanText(opt.predicted, maxChars);
        if (t) rawPredicted.push(t);
      }
      rawPredicted.push(...collectStructuredPredictionTexts(opt.predicted_structured, maxChars));
      rawPredicted.push(...collectFollowUpPredictions(opt.follow_up_predictions, maxChars));

      if (opt.ancient_prediction && typeof opt.ancient_prediction === 'object') {
        const apList = Array.isArray(opt.ancient_prediction) ? opt.ancient_prediction : [opt.ancient_prediction];
        for (const ap of apList) {
          if (!ap || typeof ap !== 'object') continue;
          const rec = ap as Record<string, unknown>;
          if (rec.OutcomeStatus === 'EXPLICIT_UNRESOLVED' && !rec.display_name && !rec.relic_name) continue;
          const apName = cleanText(rec.display_name ?? rec.relic_name ?? rec.name, maxChars);
          const apDesc = cleanText(rec.description, maxChars);
          if (apName) rawPredicted.push(apDesc ? `${apName}：${apDesc}` : apName);
        }
      }

      const predicted = dedupePredictions(rawPredicted, maxPerOption);
      if (!predicted.length) continue;
      const optionName = cleanText(opt.title ?? opt.text ?? opt.label, 48)
        || `选项${typeof opt.index === 'number' ? opt.index + 1 : summaries.length + 1}`;
      summaries.push({
        ...(typeof opt.index === 'number' ? { index: opt.index } : {}),
        option: optionName,
        predicted,
      });
    }
  }

  // 顶层先古之民预测补充（跳过 EXPLICIT_UNRESOLVED 且已在 options 出现过的项）
  if (eventObj && Array.isArray(eventObj.ancient_prediction)) {
    const existingNames = new Set(summaries.map(s => s.option));
    for (const rawAp of eventObj.ancient_prediction) {
      if (!rawAp || typeof rawAp !== 'object') continue;
      const ap = rawAp as Record<string, unknown>;
      if (ap.OutcomeStatus === 'EXPLICIT_UNRESOLVED') continue;
      const apName = cleanText(ap.display_name ?? ap.relic_name ?? ap.name, 48);
      const apDesc = cleanText(ap.description, maxChars);
      if (!apName || existingNames.has(apName)) continue;
      if (apDesc) {
        summaries.push({ option: apName, predicted: [apDesc] });
      }
    }
  }

  // 跨页事件预测上下文（如「分享知识」点击后进入 5 选 1）
  const epc = stateObj.event_prediction_context && typeof stateObj.event_prediction_context === 'object'
    ? (stateObj.event_prediction_context as Record<string, unknown>)
    : null;
  if (epc && Array.isArray(epc.predictions) && epc.predictions.length > 0) {
    const rawList = epc.predictions.map(p => cleanText(p, maxChars)).filter(Boolean);
    const predicted = dedupePredictions(rawList, maxPerOption);
    if (predicted.length > 0) {
      const optName = cleanText(epc.option_text ?? epc.event_name, 48) || '事件结果';
      if (!summaries.some(s => s.option === optName)) {
        summaries.push({ option: optName, predicted });
      }
    }
  }

  return summaries;
}

function extractRestSitePredictions(
  stateObj: Record<string, unknown>,
  maxChars: number,
): Sts2OptionPredictionSummary[] {
  const restObj = stateObj.rest_site && typeof stateObj.rest_site === 'object'
    ? (stateObj.rest_site as Record<string, unknown>)
    : null;
  if (!restObj || !Array.isArray(restObj.options)) return [];

  const summaries: Sts2OptionPredictionSummary[] = [];
  for (const rawOpt of restObj.options) {
    if (!rawOpt || typeof rawOpt !== 'object') continue;
    const opt = rawOpt as Record<string, unknown>;
    const relic = opt.predicted_relic && typeof opt.predicted_relic === 'object'
      ? (opt.predicted_relic as Record<string, unknown>)
      : null;
    if (!relic) continue;
    const relicName = cleanText(relic.name ?? relic.id, maxChars);
    if (!relicName) continue;
    const relicDesc = cleanText(relic.description, maxChars);
    const optionName = cleanText(opt.name ?? opt.id, 48) || '挖掘';
    summaries.push({
      ...(typeof opt.index === 'number' ? { index: opt.index } : {}),
      option: optionName,
      predicted: [relicDesc ? `${relicName}：${relicDesc}` : relicName],
    });
  }
  return summaries;
}

function extractShopPredictions(
  stateObj: Record<string, unknown>,
  maxChars: number,
  maxPerOption: number,
): Sts2OptionPredictionSummary[] {
  const shopCandidates: Array<Record<string, unknown>> = [];
  if (stateObj.shop && typeof stateObj.shop === 'object') {
    shopCandidates.push(stateObj.shop as Record<string, unknown>);
  }
  const fakeMerchant = stateObj.fake_merchant && typeof stateObj.fake_merchant === 'object'
    ? (stateObj.fake_merchant as Record<string, unknown>)
    : null;
  if (fakeMerchant?.shop && typeof fakeMerchant.shop === 'object') {
    shopCandidates.push(fakeMerchant.shop as Record<string, unknown>);
  }

  const summaries: Sts2OptionPredictionSummary[] = [];
  for (const shop of shopCandidates) {
    if (Array.isArray(shop.items)) {
      for (const rawItem of shop.items) {
        if (!rawItem || typeof rawItem !== 'object') continue;
        const item = rawItem as Record<string, unknown>;
        const rawPred: string[] = [];
        if (Array.isArray(item.predicted)) {
          for (const p of item.predicted) {
            const t = cleanText(p, maxChars);
            if (t) rawPred.push(t);
          }
        } else if (typeof item.predicted === 'string') {
          const t = cleanText(item.predicted, maxChars);
          if (t) rawPred.push(t);
        }
        const predicted = dedupePredictions(rawPred, maxPerOption);
        if (!predicted.length) continue;
        summaries.push({
          ...(typeof item.index === 'number' ? { index: item.index } : {}),
          option: cleanText(item.name ?? item.title, 48) || '商品',
          predicted,
        });
      }
    }

    const seq = shop.sequence_prediction && typeof shop.sequence_prediction === 'object'
      ? (shop.sequence_prediction as Record<string, unknown>)
      : null;
    if (seq?.status === 'ready' && seq.items && typeof seq.items === 'object' && !Array.isArray(seq.items)) {
      const restockTexts: string[] = [];
      for (const rawEntry of Object.values(seq.items as Record<string, unknown>)) {
        if (!rawEntry || typeof rawEntry !== 'object') continue;
        const entry = rawEntry as Record<string, unknown>;
        if (entry.is_stocked !== false) continue;
        const name = cleanText(entry.card_name ?? entry.relic_name ?? entry.potion_name ?? entry.name ?? entry.card_id, 48);
        if (!name) continue;
        const price = typeof entry.price === 'number' ? `${entry.price}金` : '';
        const desc = cleanText(entry.card_description ?? entry.description, maxChars);
        const head = price ? `${name}(${price})` : name;
        restockTexts.push(desc ? `${head}：${desc}` : head);
      }
      const predicted = dedupePredictions(restockTexts, maxPerOption);
      if (predicted.length) {
        summaries.push({ option: '预测补货', predicted });
      }
    }
  }
  return summaries;
}

function extractTransformPredictions(
  stateObj: Record<string, unknown>,
  maxChars: number,
  maxPerOption: number,
): Sts2OptionPredictionSummary[] {
  const selectObj = stateObj.card_select && typeof stateObj.card_select === 'object'
    ? (stateObj.card_select as Record<string, unknown>)
    : null;
  const seq = selectObj?.transform_sequence_prediction && typeof selectObj.transform_sequence_prediction === 'object'
    ? (selectObj.transform_sequence_prediction as Record<string, unknown>)
    : null;
  if (!seq || seq.status !== 'ready') return [];

  const resultCards = Array.isArray(seq.result_cards)
    ? (seq.result_cards as Array<Record<string, unknown>>)
    : [];
  const byRef = new Map<unknown, Record<string, unknown>>();
  for (const card of resultCards) {
    if (card && typeof card === 'object' && card.prediction_ref !== undefined) {
      byRef.set(card.prediction_ref, card);
    }
  }
  const formatResultCard = (card: Record<string, unknown>): string => {
    const name = cleanText(card.name ?? card.id, 40);
    const desc = cleanText(card.description, maxChars);
    return name ? (desc ? `${name}：${desc}` : name) : '';
  };

  const selectCards = Array.isArray(selectObj?.cards)
    ? (selectObj.cards as Array<Record<string, unknown>>)
    : [];
  const outcomeGroups = Array.isArray(seq.outcome_groups)
    ? (seq.outcome_groups as Array<Record<string, unknown>>)
    : [];

  if (outcomeGroups.length > 0) {
    const summaries: Sts2OptionPredictionSummary[] = [];
    for (const group of outcomeGroups) {
      if (!group || typeof group !== 'object') continue;
      const refs = Array.isArray(group.result_refs) ? group.result_refs : [];
      const texts = refs
        .map(ref => byRef.get(ref))
        .filter((c): c is Record<string, unknown> => Boolean(c))
        .map(formatResultCard)
        .filter(Boolean);
      const predicted = dedupePredictions(texts, maxPerOption);
      if (!predicted.length) continue;

      const orders = Array.isArray(group.orders) ? group.orders : [];
      const firstOrder = Array.isArray(orders[0]) ? (orders[0] as unknown[]) : [];
      const sourceNames = firstOrder
        .map(idx => (typeof idx === 'number' ? cleanText(selectCards[idx]?.name, 24) : ''))
        .filter(Boolean);
      const optionLabel = sourceNames.length
        ? `变化 ${sourceNames.join('+')}`
        : `变化方案${summaries.length + 1}`;
      summaries.push({ option: optionLabel, predicted });
    }
    if (summaries.length) return summaries;
  }

  const fallback = dedupePredictions(resultCards.map(formatResultCard).filter(Boolean), maxPerOption);
  return fallback.length ? [{ option: '变化预测结果', predicted: fallback }] : [];
}

function extractCrystalSpherePredictions(
  stateObj: Record<string, unknown>,
  maxChars: number,
  maxPerOption: number,
): Sts2OptionPredictionSummary[] {
  const sphere = stateObj.crystal_sphere && typeof stateObj.crystal_sphere === 'object'
    ? (stateObj.crystal_sphere as Record<string, unknown>)
    : null;
  const seq = sphere?.sequence_prediction && typeof sphere.sequence_prediction === 'object'
    ? (sphere.sequence_prediction as Record<string, unknown>)
    : null;
  if (!seq || seq.status !== 'ready') return [];

  const plans = Array.isArray(seq.plans) ? (seq.plans as Array<Record<string, unknown>>) : [];
  const rewardSets = seq.reward_sets && typeof seq.reward_sets === 'object'
    ? (seq.reward_sets as Record<string, Record<string, unknown>>)
    : {};
  const summaries: Sts2OptionPredictionSummary[] = [];
  for (const plan of plans) {
    if (!plan || typeof plan !== 'object') continue;
    const refs = Array.isArray(plan.rewards) ? plan.rewards : [];
    const labels = refs
      .map(ref => {
        const key = String(ref ?? '');
        const reward = rewardSets[key];
        return cleanText(reward?.label ?? key, maxChars);
      })
      .filter(Boolean);
    const predicted = dedupePredictions(labels, maxPerOption);
    if (!predicted.length) continue;
    const planIdx = typeof plan.index === 'number' ? plan.index : summaries.length;
    summaries.push({
      index: planIdx,
      option: `占卜方案${planIdx + 1}`,
      predicted,
    });
  }
  return summaries;
}

/**
 * 从历史或实时 `state_json` 对象提取当前页面各选项的预测信息，无预测时返回空数组。
 */
export function extractSts2OptionPredictions(
  state: unknown,
  options?: ExtractSts2PredictionsOptions,
): Sts2OptionPredictionSummary[] {
  if (!state || typeof state !== 'object') return [];
  const compact = options?.compact === true;
  const maxItems = Math.max(1, options?.maxItems ?? (compact ? 6 : 16));
  const maxTextChars = Math.max(24, options?.maxTextChars ?? (compact ? 100 : 240));
  const maxPerOption = compact ? 4 : 10;

  const stateObj = state as Record<string, unknown>;
  const all = [
    ...extractEventPredictions(stateObj, maxTextChars, maxPerOption),
    ...extractRestSitePredictions(stateObj, maxTextChars),
    ...extractShopPredictions(stateObj, maxTextChars, maxPerOption),
    ...extractTransformPredictions(stateObj, maxTextChars, maxPerOption),
    ...extractCrystalSpherePredictions(stateObj, maxTextChars, maxPerOption),
  ];

  return all.slice(0, maxItems);
}
