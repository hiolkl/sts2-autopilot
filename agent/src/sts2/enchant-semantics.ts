/**
 * 附魔钩子语义：按 Hook 契约读机制，不匹配整段方法体，也不认卡名。
 *
 * 判定只依赖稳定源码事实：
 * 1. 是否覆写 `EnchantDamageAdditive` / `EnchantDamageMultiplicative`（伤害加算 / 乘算）；
 * 2. 是否覆写 `EnchantBlockAdditive` / `EnchantBlockMultiplicative`（格挡加算 / 乘算）；
 * 3. 是否覆写 `EnchantPlayCount`（额外打出次数）；
 * 4. 是否有稳定的开局/抽牌/保留/打出触发钩子；
 * 5. `AfterCardPlayed` 里是否把状态置为 `EnchantmentStatus.Disabled`（失效时机）。
 *
 * 伤害与格挡钩子在每次伤害/格挡计算时各调一次，多段或分回合生效均逐段触发——这是引擎契约。
 */

export type EnchantDamageHook = 'additive' | 'multiplicative';
export type EnchantBlockHook = 'additive' | 'multiplicative';
export type EnchantTimingHook =
  | 'auto_play_turn_1_from_bottom'
  | 'shuffle_to_top'
  | 'randomize_cost_on_draw'
  | 'reduce_cost_when_flushed'
  | 'on_play_gain_block'
  | 'on_play_apply_weak'
  | 'rest_site_clone_all'
  | 'add_exhaust_and_grow_permanently'
  | 'add_keyword_innate'
  | 'add_keyword_retain'
  | 'remove_keyword_exhaust';

export interface EnchantHookSemantics {
  damage_hook: EnchantDamageHook | null;
  /** 加算来源 / 非字面量乘算的源码表达式，如 `base.Amount`；可解析成数字倍率时为 null。 */
  damage_value: string | null;
  /** 乘算倍率；只在字面量可解析时给出，动态倍率保持 null 并落到 `damage_value`。 */
  multiplier: number | null;
  requires_powered_attack: boolean;
  requires_normal_status: boolean;
  expires_after_card_play: boolean;
  block_hook?: EnchantBlockHook | null;
  block_value?: string | null;
  block_multiplier?: number | null;
  play_count_hook?: 'additive' | null;
  play_count_value?: string | null;
  timing_hooks?: EnchantTimingHook[];
}

const DAMAGE_HOOKS: ReadonlyArray<{ method: string; hook: EnchantDamageHook }> = [
  { method: 'EnchantDamageAdditive', hook: 'additive' },
  { method: 'EnchantDamageMultiplicative', hook: 'multiplicative' },
];

const BLOCK_HOOKS: ReadonlyArray<{ method: string; hook: EnchantBlockHook }> = [
  { method: 'EnchantBlockAdditive', hook: 'additive' },
  { method: 'EnchantBlockMultiplicative', hook: 'multiplicative' },
];

/** 取方法体（大括号配对），签名不参与匹配，避免被参数写法或修饰符顺序绑死。 */
function methodBody(source: string, method: string): string {
  const match = new RegExp(`\\b${method}\\s*\\([^)]*\\)\\s*\\{`, 'u').exec(source);
  if (!match) return '';
  const start = source.indexOf('{', match.index);
  if (start < 0) return '';
  let depth = 0;
  for (let i = start; i < source.length; i++) {
    const ch = source[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return source.slice(start + 1, i);
    }
  }
  return '';
}

/** 方法体里最后一个 return 的表达式；前面的 return 是守卫分支的恒等值（0m / 1m）。 */
function finalReturn(body: string): string {
  const returns = [...body.matchAll(/\breturn\s+([^;]+);/gu)].map(m => m[1].trim());
  return returns.length ? returns[returns.length - 1]! : '';
}

const TIMING_HOOK_LABELS: Readonly<Record<EnchantTimingHook, string>> = {
  auto_play_turn_1_from_bottom: '开局沉底并在第 1 回合自动打出，自动打出按 0 能量 0 星结算、不占起手（ShouldStartAtBottomOfDrawPile + CardCmd.AutoPlay 置 EnergySpent=0 / StarsSpent=0）。',
  shuffle_to_top: '洗牌时置入抽牌堆顶（首次开局洗牌除外，ModifyShuffleOrder）。',
  randomize_cost_on_draw: '抽入手牌时在本场战斗内把费用随机重置为 0~3 费（AfterCardDrawn → EnergyCost.SetThisCombat(Rng.CombatEnergyCosts.NextInt(4))）。',
  reduce_cost_when_flushed: '回合结束时若仍在手牌中则费用减 1 直至打出（BeforeFlush）。',
  on_play_gain_block: '打出该牌时额外获得自身层数对应的格挡（OnPlay -> GainBlock）。',
  on_play_apply_weak: '打出该牌时对目标施加虚弱（OnPlay -> WeakPower）。',
  rest_site_clone_all: '可在营地执行「克隆」行动（占用当次营地行动）：会复制牌组中所有带「克隆」附魔的牌，且复制品仍带「克隆」附魔，每次克隆会使该牌数量整体翻倍（1→2→4→8 指数倍增），并非每次只加 1 张。',
  add_exhaust_and_grow_permanently: '获得「消耗」，且每次打出都会跨战斗永久提升该牌的附魔层数（DeckVersion.Enchantment.Amount++）。',
  add_keyword_innate: '为该牌永久添加「固有」（OnEnchant -> AddKeyword(Innate)），每场战斗必定在首回合起手抽到。',
  add_keyword_retain: '为该牌永久添加「保留」（OnEnchant -> AddKeyword(Retain)），回合结束未被打出时留在手牌不弃置。',
  remove_keyword_exhaust: '永久移除该牌的「消耗」（OnEnchant -> RemoveKeyword(Exhaust)），使其打出后进入弃牌堆可循环复用。',
};

/**
 * 解析一份附魔源码。没有任何可识别钩子且无失效标记时返回 null——宁可不出语义，也不猜。
 */
export function extractEnchantHookSemantics(source: string): EnchantHookSemantics | null {
  let damageHook: EnchantDamageHook | null = null;
  let damageValue: string | null = null;
  let multiplier: number | null = null;
  let requiresPoweredAttack = false;
  let requiresNormalStatus = false;

  for (const { method, hook } of DAMAGE_HOOKS) {
    const body = methodBody(source, method);
    if (!body) continue;
    const value = finalReturn(body);
    if (!value) continue;
    damageHook = hook;
    requiresPoweredAttack = /IsPoweredAttack\s*\(\s*\)/u.test(body);
    requiresNormalStatus = /EnchantmentStatus\.(?:Normal|Disabled)/u.test(body);
    if (hook === 'additive') {
      damageValue = value;
    } else {
      // 倍率只认字面量；动态倍率（含变量或运算）留表达式，绝不给它套一个固定数字。
      const literal = /^(\d+(?:\.\d+)?)m$/u.exec(value);
      multiplier = literal ? Number(literal[1]) : null;
      damageValue = literal ? null : value;
    }
    break;
  }

  let blockHook: EnchantBlockHook | null = null;
  let blockValue: string | null = null;
  let blockMultiplier: number | null = null;
  for (const { method, hook } of BLOCK_HOOKS) {
    const body = methodBody(source, method);
    if (!body) continue;
    const value = finalReturn(body);
    if (!value) continue;
    blockHook = hook;
    if (/EnchantmentStatus\.(?:Normal|Disabled)/u.test(body)) {
      requiresNormalStatus = true;
    }
    if (hook === 'additive') {
      blockValue = value;
    } else {
      const literal = /^(\d+(?:\.\d+)?)m$/u.exec(value);
      blockMultiplier = literal ? Number(literal[1]) : null;
      blockValue = literal ? null : value;
    }
    break;
  }

  let playCountHook: 'additive' | null = null;
  let playCountValue: string | null = null;
  const playCountBody = methodBody(source, 'EnchantPlayCount');
  if (playCountBody) {
    const value = finalReturn(playCountBody);
    const plusMatch = /^originalPlayCount\s*\+\s*(.+)$/u.exec(value);
    if (plusMatch) {
      playCountHook = 'additive';
      playCountValue = plusMatch[1]!.trim();
      if (/EnchantmentStatus\.(?:Normal|Disabled)/u.test(playCountBody)) {
        requiresNormalStatus = true;
      }
    }
  }

  const timingHooks: EnchantTimingHook[] = [];
  if (
    /ShouldStartAtBottomOfDrawPile\s*=>\s*true/u.test(source)
    && /CardCmd\.AutoPlay\b/u.test(methodBody(source, 'AfterAutoPrePlayPhaseEntered'))
  ) {
    timingHooks.push('auto_play_turn_1_from_bottom');
  }
  const shuffleBody = methodBody(source, 'ModifyShuffleOrder');
  if (shuffleBody && /Insert\s*\(\s*0\s*,\s*base\.Card\s*\)/u.test(shuffleBody)) {
    timingHooks.push('shuffle_to_top');
  }
  const drawnBody = methodBody(source, 'AfterCardDrawn');
  if (drawnBody && /EnergyCost\.SetThisCombat\b/u.test(drawnBody)) {
    timingHooks.push('randomize_cost_on_draw');
  }
  const flushBody = methodBody(source, 'BeforeFlush');
  if (flushBody && /EnergyCost\.AddUntilPlayed\s*\(\s*-1\s*\)/u.test(flushBody)) {
    timingHooks.push('reduce_cost_when_flushed');
  }
  const onPlayBody = methodBody(source, 'OnPlay');
  if (onPlayBody) {
    if (/GainsBlock\s*=>\s*true/u.test(source) && /CreatureCmd\.GainBlock\b/u.test(onPlayBody)) {
      timingHooks.push('on_play_gain_block');
    }
    if (/PowerCmd\.Apply\s*<\s*WeakPower\s*>/u.test(onPlayBody)) {
      timingHooks.push('on_play_apply_weak');
    }
  }
  const restSiteBody = methodBody(source, 'TryModifyRestSiteOptions');
  if (restSiteBody && /\bCloneRestSiteOption\b/u.test(restSiteBody)) {
    timingHooks.push('rest_site_clone_all');
  }
  const onEnchantBody = methodBody(source, 'OnEnchant');
  const afterPlayedBody = methodBody(source, 'AfterCardPlayed');
  if (
    onEnchantBody && /CardKeyword\.Exhaust\b/u.test(onEnchantBody)
    && afterPlayedBody && /DeckVersion\.Enchantment\.Amount\s*\+\+/u.test(afterPlayedBody)
  ) {
    timingHooks.push('add_exhaust_and_grow_permanently');
  }
  if (onEnchantBody) {
    if (/AddKeyword\s*\(\s*(?:[^,)]*,\s*)?CardKeyword\.Innate\s*\)/u.test(onEnchantBody)) {
      timingHooks.push('add_keyword_innate');
    }
    if (/AddKeyword\s*\(\s*(?:[^,)]*,\s*)?CardKeyword\.Retain\s*\)/u.test(onEnchantBody)) {
      timingHooks.push('add_keyword_retain');
    }
    if (/RemoveKeyword\s*\(\s*(?:[^,)]*,\s*)?CardKeyword\.Exhaust\s*\)/u.test(onEnchantBody)) {
      timingHooks.push('remove_keyword_exhaust');
    }
  }

  const expiresAfterCardPlay = /EnchantmentStatus\.Disabled/u.test(methodBody(source, 'AfterCardPlayed'));
  if (!damageHook && !blockHook && !playCountHook && !timingHooks.length && !expiresAfterCardPlay) {
    return null;
  }

  return {
    damage_hook: damageHook,
    damage_value: damageValue,
    multiplier,
    requires_powered_attack: requiresPoweredAttack,
    requires_normal_status: requiresNormalStatus,
    expires_after_card_play: expiresAfterCardPlay,
    ...(blockHook ? { block_hook: blockHook, block_value: blockValue, block_multiplier: blockMultiplier } : {}),
    ...(playCountHook ? { play_count_hook: playCountHook, play_count_value: playCountValue } : {}),
    ...(timingHooks.length ? { timing_hooks: timingHooks } : {}),
  };
}

/** 渲染成提示词可读的短句；措辞固定，避免同一机制在不同条目里说成两套话。 */
export function renderEnchantHookSemantics(semantics: EnchantHookSemantics | null): string[] {
  if (!semantics) return [];
  const lines: string[] = [];
  if (semantics.damage_hook === 'additive') {
    const from = semantics.damage_value ? `，加算值取自 \`${semantics.damage_value}\`` : '';
    lines.push(`伤害加算发生在每一次伤害计算（多段攻击逐段生效）${from}。`);
  } else if (semantics.damage_hook === 'multiplicative') {
    const rate = semantics.multiplier !== null
      ? `，倍率 ×${semantics.multiplier}`
      : semantics.damage_value
        ? `，倍率取自 \`${semantics.damage_value}\`（动态值，不套固定数字）`
        : '';
    lines.push(`伤害乘算发生在每一次伤害计算（多段攻击逐段生效）${rate}。`);
  }
  if (semantics.block_hook === 'additive') {
    const from = semantics.block_value ? `，加算值取自 \`${semantics.block_value}\`` : '';
    lines.push(`格挡加算发生在每一次格挡计算（含单牌多段格挡及本回合+下回合格挡等多次 Hook.ModifyBlock 逐段生效）${from}。`);
  } else if (semantics.block_hook === 'multiplicative') {
    const rate = semantics.block_multiplier !== null
      ? `，倍率 ×${semantics.block_multiplier}`
      : semantics.block_value
        ? `，倍率取自 \`${semantics.block_value}\`（动态值，不套固定数字）`
        : '';
    lines.push(`格挡乘算发生在每一次格挡计算（多段/分回合格挡逐段生效）${rate}。`);
  }
  if (semantics.play_count_hook === 'additive') {
    const extra = semantics.play_count_value ? `（增量取自 \`${semantics.play_count_value}\`）` : '';
    lines.push(`修改打出次数（EnchantPlayCount），打出该牌时额外结算${extra}。`);
  }
  for (const hook of semantics.timing_hooks ?? []) {
    const label = TIMING_HOOK_LABELS[hook];
    if (label) lines.push(label);
  }
  const guards: string[] = [];
  if (semantics.requires_powered_attack) guards.push('仅对由卡牌驱动的攻击伤害生效');
  if (semantics.requires_normal_status) guards.push('仅在附魔状态为 Normal 时生效');
  if (guards.length) lines.push(`${guards.join('；')}。`);
  if (semantics.expires_after_card_play) {
    lines.push('在整张牌结算完毕后才失效（AfterCardPlayed 置 Disabled），不是首段之后。');
  }
  return lines;
}
