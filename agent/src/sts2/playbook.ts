/**
 * STS2 活手册（Playbook）与实体备忘：
 * - `scene` 守则按决策场景全量直注提示词，单场景严格封顶（默认 8 条），保持高信噪比。
 * - `entity` 备忘挂在具体卡牌/遗物/事件名称下，仅当当前候选出现该实体时才精确注入。
 */

export const STS2_PLAYBOOK_SCENES = [
  'card_reward',
  'card_enchant',
  'enchant_upgrade',
  'event_route',
  'shop_removal',
  'relic',
  'general',
] as const;

export type Sts2PlaybookScene = (typeof STS2_PLAYBOOK_SCENES)[number];
export type Sts2PlaybookScopeKind = 'scene' | 'entity';
export type Sts2PlaybookSourceKind = 'audience' | 'self' | 'operator';
export type Sts2PlaybookStatus = 'active' | 'retired';

/** 单场景同一职业下最多保留的生效守则条数，避免提示词无限膨胀。 */
export const STS2_PLAYBOOK_SCENE_CAP = 8;

/** 单实体同一职业下最多保留的生效备忘条数，超出按采纳数与更新时间淘汰。 */
export const STS2_PLAYBOOK_ENTITY_CAP = 3;

const SCENE_SET = new Set<string>(STS2_PLAYBOOK_SCENES);

export interface Sts2PlaybookRule {
  rule_id: string;
  scope_kind: Sts2PlaybookScopeKind;
  scope_key: string;
  game_character: string;
  run_mode: string;
  rule_text: string;
  rationale: string;
  source_kind: Sts2PlaybookSourceKind;
  source_issue_id: string | null;
  source_run_id: number | null;
  /** 若可定位到提出建议的具体群友，附带其展示昵称供播报点名。 */
  speaker?: string;
  status: Sts2PlaybookStatus;
  injected_count: number;
  applied_count: number;
  confirmed_count: number;
  challenged_count: number;
  last_challenge_reason: string;
  last_verified_run_id: number | null;
  last_applied_at: string | null;
  created_at: string;
  updated_at: string;
}

export type Sts2PlaybookVerdictKind = 'confirmed' | 'narrow' | 'overturn';

export interface Sts2PlaybookVerdict {
  ruleId: string;
  verdict: Sts2PlaybookVerdictKind;
  reason: string;
  updatedRuleText?: string;
  dropNow?: boolean;
}

/** 活手册守则自动熔断阈值：累计反驳至少 2 次且反驳次数严格大于证实次数时自动停用。 */
export function shouldAutoRetirePlaybookRule(confirmedCount: number, challengedCount: number): boolean {
  return challengedCount >= 2 && challengedCount > confirmedCount;
}

/** 非人工规则累计注入达到该阈值仍零采纳零证实，视为长期无效僵尸规则并自动退役。 */
export const STS2_ZOMBIE_PLAYBOOK_MIN_INJECTIONS = 50;

export function shouldRetireZombiePlaybookRule(rule: {
  injected_count: number;
  applied_count: number;
  confirmed_count: number;
  source_kind: Sts2PlaybookSourceKind | 'manual' | string;
  scope_kind?: Sts2PlaybookScopeKind;
}): boolean {
  // 实体备忘（通常经源码核验）及人工/操作者规则不参与零采纳自动退役，避免误杀客观机制。
  if (rule.scope_kind === 'entity' || rule.source_kind === 'operator' || rule.source_kind === 'manual') {
    return false;
  }
  return rule.injected_count >= STS2_ZOMBIE_PLAYBOOK_MIN_INJECTIONS
    && rule.applied_count === 0
    && rule.confirmed_count === 0;
}

export type Sts2PlaybookEditOp =
  | {
      op: 'add';
      scopeKind: Sts2PlaybookScopeKind;
      scopeKey: string;
      gameCharacter?: string;
      runMode?: string;
      ruleText: string;
      rationale?: string;
      sourceKind?: Sts2PlaybookSourceKind;
      sourceIssueId?: string;
    }
  | {
      op: 'update';
      ruleId: string;
      ruleText: string;
      rationale?: string;
    }
  | {
      op: 'drop';
      ruleId: string;
      reason?: string;
    };

/** 将对局决策类型映射到 6 个固定活手册场景之一。 */
export function mapDecisionTypeToPlaybookScene(decisionType: string): Sts2PlaybookScene {
  switch (String(decisionType ?? '').trim()) {
    case 'card_reward':
    case 'bundle_select':
      return 'card_reward';
    case 'card_enchant':
      return 'card_enchant';
    case 'card_upgrade':
    case 'rest_site':
    case 'card_transform':
      return 'enchant_upgrade';
    case 'event':
    case 'map_route':
    case 'map_route_plan':
    case 'crystal_sphere':
      return 'event_route';
    case 'shop':
    case 'card_removal':
      return 'shop_removal';
    case 'boss_relic':
    case 'treasure_relic':
    case 'potion_reward':
      return 'relic';
    default:
      return 'general';
  }
}

/** 归一化活手册键：`scene` 收敛到合法场景；`entity` 去掉书名号与末尾 `+`。 */
export function normalizePlaybookScopeKey(scopeKind: Sts2PlaybookScopeKind, rawKey: string): string {
  const cleaned = String(rawKey ?? '').trim();
  if (scopeKind === 'scene') {
    if (SCENE_SET.has(cleaned)) return cleaned;
    return cleaned ? mapDecisionTypeToPlaybookScene(cleaned) : 'general';
  }
  const stripped = cleaned
    .replace(/^[《「『"']+|[》」』"']+$/gu, '')
    .replace(/\++$/u, '')
    .trim();
  return Array.from(stripped).slice(0, 40).join('');
}

function clipChars(value: unknown, max: number): string {
  const s = typeof value === 'string' ? value.replace(/\s+/gu, ' ').trim() : '';
  return Array.from(s).slice(0, max).join('');
}

const VALID_SOURCES = new Set<Sts2PlaybookSourceKind>(['audience', 'self', 'operator']);

/** 解析并校验模型或工具产出的 `playbook_ops` 编辑指令。 */
export function parsePlaybookOps(
  raw: unknown,
  defaults: { sourceKind?: Sts2PlaybookSourceKind; validRuleIds?: ReadonlySet<string> } = {},
): Sts2PlaybookEditOp[] {
  if (!Array.isArray(raw)) return [];
  const defaultSource: Sts2PlaybookSourceKind = defaults.sourceKind ?? 'self';
  const out: Sts2PlaybookEditOp[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const row = item as Record<string, unknown>;
    const op = String(row.op ?? '').trim().toLowerCase();
    if (op === 'add') {
      const scopeKindRaw = String(row.scopeKind ?? row.scope_kind ?? 'scene').trim();
      const scopeKind: Sts2PlaybookScopeKind = scopeKindRaw === 'entity' ? 'entity' : 'scene';
      const scopeKey = normalizePlaybookScopeKey(scopeKind, String(row.scopeKey ?? row.scope_key ?? ''));
      const ruleText = clipChars(row.ruleText ?? row.rule_text, 120);
      if (!scopeKey || Array.from(ruleText).length < 4) continue;
      const rationale = clipChars(row.rationale, 200);
      const sourceRaw = String(row.sourceKind ?? row.source_kind ?? '').trim() as Sts2PlaybookSourceKind;
      const sourceKind = VALID_SOURCES.has(sourceRaw) ? sourceRaw : defaultSource;
      const gameCharacter = clipChars(row.gameCharacter ?? row.game_character, 24);
      const runMode = clipChars(row.runMode ?? row.run_mode, 24);
      const sourceIssueId = clipChars(row.sourceIssueId ?? row.source_issue_id, 80);
      out.push({
        op: 'add',
        scopeKind,
        scopeKey,
        ...(gameCharacter ? { gameCharacter } : {}),
        ...(runMode ? { runMode } : {}),
        ruleText,
        ...(rationale ? { rationale } : {}),
        sourceKind,
        ...(sourceIssueId ? { sourceIssueId } : {}),
      });
    } else if (op === 'update') {
      const ruleId = clipChars(row.ruleId ?? row.rule_id, 64);
      const ruleText = clipChars(row.ruleText ?? row.rule_text, 120);
      if (!ruleId || Array.from(ruleText).length < 4) continue;
      if (defaults.validRuleIds && !defaults.validRuleIds.has(ruleId)) continue;
      const rationale = clipChars(row.rationale, 200);
      out.push({
        op: 'update',
        ruleId,
        ruleText,
        ...(rationale ? { rationale } : {}),
      });
    } else if (op === 'drop') {
      const ruleId = clipChars(row.ruleId ?? row.rule_id, 64);
      if (!ruleId) continue;
      if (defaults.validRuleIds && !defaults.validRuleIds.has(ruleId)) continue;
      const reason = clipChars(row.reason, 160);
      out.push({
        op: 'drop',
        ruleId,
        ...(reason ? { reason } : {}),
      });
    }
    if (out.length >= 6) break;
  }
  return out;
}

const VALID_VERDICTS = new Set<Sts2PlaybookVerdictKind>(['confirmed', 'narrow', 'overturn']);

/** 解析并校验复盘模型产出的 `playbook_verdicts` 核验结论，同局同一 ruleId 仅保留一条。 */
export function parsePlaybookVerdicts(
  raw: unknown,
  validRuleIds: ReadonlySet<string>,
): Sts2PlaybookVerdict[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: Sts2PlaybookVerdict[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const row = item as Record<string, unknown>;
    const ruleId = clipChars(row.ruleId ?? row.rule_id, 64);
    if (!ruleId || !validRuleIds.has(ruleId) || seen.has(ruleId)) continue;
    const verdict = String(row.verdict ?? '').trim().toLowerCase() as Sts2PlaybookVerdictKind;
    if (!VALID_VERDICTS.has(verdict)) continue;
    const reason = clipChars(row.reason, 200) || '本局复盘已核验';
    const updatedRaw = clipChars(row.updatedRuleText ?? row.updated_rule_text, 120);
    const dropNow = Boolean(row.dropNow ?? row.drop_now);
    seen.add(ruleId);
    out.push({
      ruleId,
      verdict,
      reason,
      ...(verdict === 'narrow' && Array.from(updatedRaw).length >= 4 ? { updatedRuleText: updatedRaw } : {}),
      ...(verdict === 'overturn' && dropNow ? { dropNow: true } : {}),
    });
    if (out.length >= 12) break;
  }
  return out;
}

/** 拦截基础常识与占位套话，避免高血不睡、没钱不逛店等浅层经验反复占坑。 */
export function isShallowSts2Lesson(text: string): boolean {
  const s = String(text ?? '').replace(/\s+/gu, ' ').trim();
  if (!s) return true;
  if (/作为适配印象|结合已有组件和费用重新比较|待验证的实战印象|【杀戮尖塔2策略观察｜/u.test(s)) return true;
  if (/(?:满血|高血|高于.*四分之三|高于\s*7[05]%|血量健康|血线健康|血量足以|生命值足以|入战回血遗物).*(?:放弃.*休息|不休息|别.*睡觉|无意义.*睡觉|优先.*锻造|选择锻造|营地.*(?:锻造|增益))/u.test(s)) {
    return true;
  }
  if (/(?:跌破半血|血量严重偏低|残血|仅剩\d+血|生命值跌入).*(?:优先.*休息|首选回血|避开精英|避战保命)/u.test(s)) {
    return true;
  }
  if (/(?:金币较少|金币不足|没钱).*(?:避开.*商店|不去商店)/u.test(s)) return true;
  if (/^我会把.{1,24}视为/u.test(s)) return true;
  if (/(?:血量健康|满血).*(?:多走精英|挑战精英|优先.*精英)/u.test(s)) return true;
  // 未提及具体卡牌/遗物/事件（无书名号或引号）的泛用抓牌套话同样视为浅层常识
  if (!/[《》「」]/u.test(s) && /(?:少拿|减少|避免).*?(?:杂牌|混牌|无用牌|多余的牌)|(?:保持|维持).*?(?:卡组|牌组)精简|抓牌.*(?:构筑|体系)集中/u.test(s)) {
    return true;
  }
  return false;
}

/** 拦截仅属于单局一次性的楼层坐标、流水账与三选一对照快照，禁止沉淀为跨局 Playbook 守则。 */
export function isRunSnapshotSts2Rule(text: string): boolean {
  const s = String(text ?? '').replace(/\s+/gu, ' ').trim();
  if (!s) return true;
  if (/(?:^|[，,。\s(（“"《])第\s*\d+\s*层/u.test(s)) return true;
  if (/^我在第?\s*\d+\s*层/u.test(s)) return true;
  if (/\d+\s*场(?:战斗)?中.*?(?:打出|出手)\s*\d+\s*次/u.test(s)) return true;
  if (/(?:通关|止步)\s*(?:第?\s*\d+\s*幕)?\s*(?:第?\s*)?\d+\s*层/u.test(s)) return true;
  if (/\d+\s*金(?:币)?.*?(?:购买|买|删)/u.test(s)) return true;
  if (/本局|剩余\s*\d+\s*血|打了\s*\d+\s*次/u.test(s)) return true;
  if (/(?:放弃|不抓|不选)[^，。]{1,16}[（(]?(?:改选|换成)[^，。]{1,30}(?:或直接跳过|或跳过|、)/u.test(s)) return true;
  if (/(?:改选|同选项)[^，。]{1,30}(?:或直接跳过|或跳过)/u.test(s)) return true;
  return false;
}

/** 按规则文本与上下文（模式、当前幕数）过滤明显跨模式或跨幕的错注规则。 */
export function isPlaybookRuleApplicableToState(
  rule: { rule_text: string; run_mode?: string },
  context: { act?: number; runMode?: string },
): boolean {
  const text = String(rule.rule_text ?? '').trim();
  if (!text) return false;
  const runMode = String(context.runMode ?? '').trim().toLowerCase() || 'standard';
  const isDreadRun = runMode === 'dread';
  const mentionsDread = /恐惧模式|\bdread\b/iu.test(text);
  const mentionsStandard = /标准模式/iu.test(text);
  if (mentionsDread && !mentionsStandard && !isDreadRun) return false;
  if (mentionsStandard && !mentionsDread && isDreadRun) return false;

  const act = context.act;
  if (act === 1 || act === 2 || act === 3) {
    // 若规则同时提及多个幕或跨幕，则不做单幕拦截
    if (!/跨幕|第\s*[123一二三]\s*[/、与和]\s*[23二三]\s*幕/iu.test(text)) {
      const m1 = /第\s*[1一]\s*幕|\bact\s*1\b/iu.test(text);
      const m2 = /第\s*[2二]\s*幕|\bact\s*2\b/iu.test(text);
      const m3 = /第\s*[3三]\s*幕|\bact\s*3\b/iu.test(text);
      const mentioned = [m1 ? 1 : 0, m2 ? 2 : 0, m3 ? 3 : 0].filter(Boolean);
      if (mentioned.length === 1 && mentioned[0] !== act) return false;
    }
  }
  return true;
}
