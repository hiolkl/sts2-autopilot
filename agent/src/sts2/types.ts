/**
 * Slay the Spire 2 (STS2) MCP 协议接口与游戏状态严格类型定义。
 */

export type Sts2StateType =
  | 'menu'
  | 'monster'
  | 'elite'
  | 'boss'
  | 'combat'
  | 'hand_select'
  | 'card_select'
  | 'bundle_select'
  | 'relic_select'
  | 'crystal_sphere'
  | 'card_reward'
  | 'rewards'
  | 'game_over'
  | 'victory'
  | 'win'
  | 'overlay'
  | 'map'
  | 'fake_merchant'
  | 'event'
  | 'shop'
  | 'rest_site'
  | 'treasure'
  | 'unknown';

export interface Sts2CardState {
  id: string;
  name: string;
  index?: number;
  card_instance_id?: string;
  run_session_id?: string;
  state_revision?: number;
  is_selected?: boolean;
  selected?: boolean;
  is_upgraded?: boolean;
  is_upgradable?: boolean;
  is_removable?: boolean;
  is_transformable?: boolean;
  /** 游戏下发恒为纯数字字符串（实测 "0"/"1"/"2"），旧接口可能是数字。 */
  cost?: number | string;
  star_cost?: number | string | null;
  type?: 'Attack' | 'Skill' | 'Power' | 'Curse' | 'Status' | string;
  rarity?: 'Common' | 'Uncommon' | 'Rare' | 'Basic' | 'Special' | string;
  /** 游戏给出的实际牌池（万花筒/跨职业奖励会引入其他角色牌或无色牌）。 */
  card_pool?: string;
  upgrades?: number;
  enchantments?: Array<{ id?: string; localized_name?: string; amount?: number }>;
  can_play?: boolean;
  keywords?: string[];
  description?: string;
  upgrade_name?: string;
  upgrade_description?: string;
  upgrade_cost?: number | string;
  upgrade_keywords?: Array<string | { title?: string; description?: string }>;
  target?: string;
}

export interface Sts2CardSelectionAction {
  ActionId?: string | null;
  TargetIndex?: number;
  CardInstanceId?: string;
  RunSessionId?: string;
  StateRevision?: number;
  Legal?: boolean;
  PredictionResolved?: boolean;
  PredictionSource?: string;
  PredictedReplacementCardId?: string;
  PredictedReplacementCardName?: string;
  TransformSequenceIndex?: number;
  TransformSelectionOrder?: Array<{ SequenceIndex?: number; SourceCardId?: string; SourceCardName?: string; SourceCardInstanceId?: string; IsCurrentCandidate?: boolean }>;
  PredictedReplacementSequence?: Array<{ SequenceIndex?: number; ResultCardId?: string; ResultCardName?: string; ResultDescription?: string;
    ResultCost?: number | string; ResultType?: string; ResultIsUpgraded?: boolean; ResultUpgrades?: number; SourceBindingStatus?: string }>;
  ProcessMeaning?: string;
  EnchantId?: string;
  EnchantTruthSource?: string;
}

export interface Sts2RelicState {
  id: string;
  name: string;
  index?: number;
  description?: string;
  counter?: number;
  /** 游戏侧遗物状态（如 Normal / Active / Disabled）。 */
  status?: 'Normal' | 'Active' | 'Disabled' | string;
  /** 蜡制等一次性遗物熔化标记。 */
  is_melted?: boolean;
  tier?: 'Starter' | 'Common' | 'Uncommon' | 'Rare' | 'Boss' | 'Shop' | 'Event' | string;
}

export interface Sts2PotionState {
  id: string;
  name: string;
  slot?: number;
  can_use_in_combat?: boolean;
  can_use_outside_combat?: boolean;
  can_discard?: boolean;
  description?: string;
  out_of_combat_use?: {
    action: 'use_polluted_potion_on_merchant'; slot: number;
    kind: 'merchant_exchange' | 'merchant_combat'; gold_gain?: number | null;
    combat_follows?: boolean; reward_scope?: string | null;
    victory_relic?: Sts2RelicState | null;
  } | null;
}

export interface Sts2PowerState {
  id?: string;
  name: string;
  amount?: number;
  type?: string;
  description?: string;
}

export interface Sts2EnemyIntent {
  name?: string;
  title?: string;
  type?: string;
  label?: string;
  description?: string;
  damage?: number;
  hits?: number;
  intent_type?: string;
}

export interface Sts2EnemyState {
  id: string;
  name: string;
  hp: number;
  max_hp: number;
  block?: number;
  powers?: Sts2PowerState[];
  intents?: Sts2EnemyIntent[];
  is_dead?: boolean;
}

export interface Sts2BattleState {
  round: number;
  turn: string;
  is_play_phase: boolean;
  enemies: Sts2EnemyState[];
}

export interface Sts2PlayerState {
  name?: string;
  class?: string;
  character?: string;
  character_id?: string;
  current_hp?: number;
  hp?: number;
  max_hp: number;
  gold: number;
  energy?: number;
  max_energy?: number;
  available_arrow_count?: number;
  arrows?: Array<{ index: number; status: string; is_available: boolean; destroy_after_impaled: boolean }>;
  fool_mechanic_note?: string;
  deck_composition?: {
    total_cards: number;
    attack_count: number;
    defense_count: number;
    draw_count: number;
    energy_producers?: number;
    low_cost_energy_producers?: number;
    x_cost_count?: number;
    energy_relic_count?: number;
    base_energy_per_turn?: number;
    zero_cost_token_sources?: number;
    costed_token_sources?: number;
    permanent_energy_powers?: number;
    quality_attack_count?: number;
    drafted_attack_count?: number;
    quality_defense_count?: number;
    aoe_count?: number;
    scaling_count?: number;
    offense_scaling_count?: number;
    defense_scaling_count?: number;
    starter_ratio_pct?: number;
    curse_status_count?: number;
    exhaust_thinning_count?: number;
    power_count?: number;
    high_cost_count?: number;
    unremoved_basic_cards: number;
    arrow_shooters?: number;
    arrow_supports?: number;
    has_quiver?: boolean;
    melody_counts?: {
      wah: number;
      cho: number;
      ki: number;
    };
    star_producers?: number;
    star_consumers?: number;
    orb_producers?: number;
    focus_sources?: number;
    soul_producers?: number;
    doom_producers?: number;
    discard_payoffs?: number;
    cost_curve?: {
      cost0: number;
      cost1: number;
      cost2_plus: number;
      avg_cost: number;
    };
  };
  deck_structure?: {
    total_cards: number;
    curse_or_status_count: number;
    basic_cards_count: number;
    cheap_functional_count: number;
    high_cost_and_x_count: number;
    high_cost_functional_share_pct: number;
    high_cost_cards: string[];
    power_cards: string[];
    low_cost_energy_cards: string[];
    enchanted_cards?: string[];
    upgraded_attack_count?: number;
  };
  hand?: Sts2CardState[];
  deck?: Sts2CardState[];
  draw_pile?: Sts2CardState[];
  discard_pile?: Sts2CardState[];
  exhaust_pile?: Sts2CardState[];
  status?: Sts2PowerState[];
  powers?: Sts2PowerState[];
  relics?: Sts2RelicState[];
  potions?: Sts2PotionState[];
  max_potion_slots?: number;
}

export interface Sts2MapNode {
  x?: number;
  y?: number;
  col?: number;
  row?: number;
  symbol?: string;
  type?: string;
  index?: number;
  is_current?: boolean;
  is_available?: boolean;
  children?: Array<{ x: number; y: number }> | Array<[number, number]>;
  parents?: Array<{ x: number; y: number }>;
  leads_to?: Sts2MapNode[];
}

export interface Sts2MapState {
  act_num?: number;
  act?: number;
  current_x?: number;
  current_y?: number;
  current_position?: { col: number; row: number; type?: string };
  next_options?: Sts2MapNode[];
  nodes?: Sts2MapNode[][] | Sts2MapNode[];
  /** 游戏原生通行Hook给出的额外边；次数未知时不预支未来跨线。 */
  traversal?: {
    source: string;
    free_travel: {
      remaining_uses: number | null;
      scope: 'run';
      consumption: 'non_connected_transition';
      providers: Array<{ id: string; name?: string; remaining_uses: number | null }>;
    };
    extra_edges: Array<{ from: [number, number]; to: [number, number] }>;
  };
}

export interface Sts2EventOption {
  text?: string;
  title?: string;
  description?: string;
  enabled?: boolean;
  is_locked?: boolean;
  was_chosen?: boolean;
  index?: number;
  option_id?: string;
  text_key?: string;
  relic_id?: string;
  relic_name?: string;
  relic_description?: string;
  predicted?: string[] | string;
  predicted_structured?: unknown;
  /** 先古之民 RNG 精确预测（变牌结果已绑定源牌、卡包/遗物候选集等）。 */
  ancient_rng_facts?: unknown;
  /** 选择该选项后的后续奖励预测（如玻璃眼珠的分阶段卡牌奖励）。 */
  followup_oracle?: unknown;
  ancient_followup_oracle?: unknown;
  /** 先古之民地图/路线类预测事实。 */
  ancient_map_facts?: unknown;
  [key: string]: unknown;
}

export interface Sts2EventState {
  event_id?: string;
  event_name?: string;
  is_ancient?: boolean;
  page_token?: string;
  body?: string;
  name?: string;
  in_dialogue?: boolean;
  dialogue?: string;
  options?: Sts2EventOption[];
  ancient_prediction?: unknown[];
  [key: string]: unknown;
}

export interface Sts2ShopItem {
  name: string;
  cost: number;
  type: 'card' | 'relic' | 'potion' | 'removal' | string;
  card?: Sts2CardState;
  relic?: Sts2RelicState;
  potion?: Sts2PotionState;
  index?: number;
  enabled?: boolean;
}

export interface Sts2ShopState {
  purchase_in_progress?: boolean;
  inventory_open?: boolean | null;
  merchant_potion_in_progress?: boolean;
  cards?: Sts2ShopItem[];
  relics?: Sts2ShopItem[];
  potions?: Sts2ShopItem[];
  items?: Sts2McpShopItem[];
  can_proceed?: boolean;
  card_removal_cost?: number;
  sequence_prediction?: Sts2ShopSequencePrediction;
  blitz_choices_remaining?: number;
  blitz_rule_hint?: string;
  prediction_available?: boolean;
}

export interface Sts2ShopSequencePrediction {
  status: 'ready' | 'unavailable';
  source: string;
  state_key?: string;
  current_rng_key?: string;
  coverage?: 'bounded' | 'exhaustive';
  reason?: string;
  failed_branches?: number;
  max_steps?: number;
  max_plans?: number;
  budget_ms?: number;
  items?: Record<string, Sts2McpShopItem>;
  plans?: Array<{ index: number; terminal: 'leave' | 'reassess'; stop_reason?: string | null;
    steps: Array<{ slot: number; item_ref: string; price: number; gold_before: number; gold_after: number | null;
      rng_before?: string; rng_after?: string | null;
      stock_after_ref: string | null; stock_after_known: boolean }> }>;
}

export interface Sts2FakeMerchantState {
  event_id?: string;
  event_name?: string;
  started_fight?: boolean;
  message?: string;
  shop?: Sts2ShopState;
}

export interface Sts2McpShopItem {
  name?: string;
  description?: string;
  is_cursed?: boolean;
  index: number;
  category: string;
  price: number;
  is_stocked?: boolean;
  can_afford?: boolean;
  on_sale?: boolean;
  card_id?: string;
  card_name?: string;
  card_type?: string;
  card_cost?: string;
  card_star_cost?: string | number | null;
  card_rarity?: string;
  card_description?: string;
  card_pool?: string;
  card_is_upgraded?: boolean;
  card_upgrades?: number;
  card_enchantments?: unknown[];
  relic_id?: string;
  relic_name?: string;
  relic_description?: string;
  potion_id?: string;
  potion_name?: string;
  potion_description?: string;
  predicted?: string[];
  predicted_structured?: unknown[];
  prediction_source?: string;
}

export interface Sts2RestOption {
  id: string;
  description?: string;
  name?: string;
  enabled?: boolean;
  is_enabled?: boolean;
  index?: number;
  /** 铲子挖掘：RandomForeseer 预测到的具体遗物；无法预测时缺失。 */
  predicted_relic?: Sts2RelicState | null;
  /** 预测来源标记；RandomForeseer 不可用时由模组写入。 */
  prediction_source?: string;
}

export interface Sts2RestState {
  options?: Sts2RestOption[];
  can_proceed?: boolean;
}

export interface Sts2RewardItem {
  reward_id?: string;
  type: 'gold' | 'relic' | 'potion' | 'card' | string;
  description?: string;
  gold_amount?: number;
  potion_id?: string;
  potion_name?: string;
  potion_description?: string;
  amount?: number;
  relic?: Sts2RelicState;
  potion?: Sts2PotionState;
  card?: Sts2CardState;
  index?: number;
}

export interface Sts2RewardsState {
  items?: Sts2RewardItem[];
  can_proceed?: boolean;
}

export interface Sts2TreasureState {
  relics?: Sts2RelicState[];
  can_proceed?: boolean;
}

/**
 * 卡牌奖励页上的遗物替代动作，由 Mod 逐页枚举：佩尔之翼献祭、浮木重掷、捕梦网回血。
 * `NodePath` 指向当次渲染的控件，每次重绘都会变，只能用于动作参数，不能进入页面身份。
 */
export interface Sts2RelicGeneratedAction {
  ActionId?: string;
  ActionType?: string;
  SourceType?: string;
  SourceId?: string;
  Legal?: boolean;
  Label?: string;
  NodePath?: string;
}

export interface Sts2CardRewardState {
  cards?: Sts2CardState[];
  can_skip?: boolean;
  /** 遗物生成的替代动作；缺省表示这一版 Mod 没有声明。 */
  relic_generated_actions?: Sts2RelicGeneratedAction[];
  selection_page_stamp?: string;
}

export interface Sts2BundleState {
  index: number;
  card_count?: number;
  cards?: Sts2CardState[];
}

export interface Sts2BundleSelectState {
  screen_type?: string;
  prompt?: string;
  bundles?: Sts2BundleState[];
  preview_showing?: boolean;
  preview_cards?: Sts2CardState[];
  can_confirm?: boolean;
  can_cancel?: boolean;
}

export interface Sts2CrystalSphereItemPreview {
  item_type?: string;
  kind?: string;
  type_label?: string;
  content_label?: string;
  is_good?: boolean;
  cards?: Sts2CardState[];
}

export interface Sts2CrystalSphereClickPreview {
  items?: Sts2CrystalSphereItemPreview[];
  potions_in_click?: number;
  has_existing_lock?: boolean;
}

export interface Sts2CrystalSphereCell {
  x: number;
  y: number;
  is_hidden?: boolean;
  is_clickable?: boolean;
  click_preview?: Sts2CrystalSphereClickPreview;
}

export interface Sts2CrystalSphereState {
  sequence_prediction?: {
    status: 'pending' | 'ready' | 'unavailable';
    state_key?: string;
    source?: string;
    coverage?: 'exhaustive' | 'bounded';
    expanded_states?: number;
    distinct_outcomes?: number;
    frontier_limit?: number;
    plan_limit?: number;
    output_limit_characters?: number;
    reason?: string;
    plans?: Array<{ index: number; steps: Sts2SpherePlanStep[]; rewards: string[] }>;
    reward_sets?: Record<string, { kind: string; label: string; card_refs?: string[]; [key: string]: unknown }>;
    cards?: Array<Sts2CardState & { prediction_ref: string }>;
  };
  grid_width?: number;
  grid_height?: number;
  tool?: 'big' | 'small' | 'none' | string;
  can_use_big_tool?: boolean;
  can_use_small_tool?: boolean;
  divinations_left?: number;
  divinations_left_text?: string;
  prediction_available?: boolean;
  cells?: Sts2CrystalSphereCell[];
  clickable_cells?: Sts2CrystalSphereCell[];
  revealed_items?: Sts2CrystalSphereItemPreview[];
  can_proceed?: boolean;
}

export interface Sts2SpherePlanStep {
  tool: 'big' | 'small';
  x: number;
  y: number;
  expected_state: string;
  next_state: string;
}

export interface Sts2CardSelectState {
  enchant_id?: string;
  enchantment_state?: { Id?: string; [key: string]: unknown };
  enchant_truth_source?: string;
  transform_evaluation?: {
    recommended_index: number;
    review_reasons: string[];
    requires_review?: boolean;
    ranking: Array<{ index: number; card_id: string; source_score: number; result_score: number | null;
      gain: number | null; reason: string }>;
  };
  upgrade_evaluation?: {
    recommended_index: number;
    review_reasons: string[];
    ranking: Array<{ index: number; card_id: string; score: number; reason: string }>;
  };
  screen_type?: string;
  prompt?: string;
  selection_screen_identity?: string;
  selection_page_stamp?: string;
  preview_showing?: boolean;
  preview_cards?: Sts2CardState[];
  can_confirm?: boolean;
  cards?: Sts2CardState[];
  selected_cards?: Sts2CardState[];
  transform_selection?: {
    RequiredCount?: number;
    SelectedCount?: number;
    SelectedCards?: Sts2CardState[];
  };
  transform_sequence_prediction?: {
    status: 'ready' | 'unavailable'; coverage?: 'complete' | 'bounded'; required_count?: number;
    selected_prefix?: number[]; result_cards?: Array<Sts2CardState & {prediction_ref:number}>;
    outcome_groups?: Array<{result_refs:number[];orders:number[][]}>;
  };
  enchant_selection?: {
    MinSelect?: number;
    MaxSelect?: number;
    SelectedCount?: number;
    SelectedCards?: Sts2CardState[];
  };
  selection_actions?: Sts2CardSelectionAction[];
  min_cards?: number;
  max_cards?: number;
  can_cancel?: boolean;
}

export interface Sts2RunInfo {
  game_mode?: 'standard' | 'custom' | 'daily' | 'blitz' | 'dread';
  base_game_mode?: 'standard'|'blitz'|'dread';
  dominion?: { id: string; description: string; keywords?: unknown[] };
  act_num?: number;
  floor_num?: number;
  act?: number;
  floor?: number;
  seed?: string;
  ascension_level?: number;
  ascension?: number;
  character?: string;
  character_id?: string;
  elapsed_time?: number;
  dread_mode_guidance?: string;
  /** 恐惧模式原生进阶规则（1..当前等级，由游戏内文本读取）。 */
  dread_rules?: string[];
  /** 当前局后续换幕是否仍会塞入《进阶之灾》（ASCENDERS_BANE）。 */
  curse_on_act_entry?: boolean;
}

export interface Sts2GameState {
  custom_game_mode?: 'standard'|'blitz'|'dread';
  /** 提示词专用：同一次决策上下文中卡牌的稳定哈希牌面字典（card_<hash> → 名称/费用/类型/描述等）。 */
  card_dictionary?: Record<string, Record<string, unknown>>;
  shop_evaluation?: unknown[];
  shop_spending?: { is_last_shop: boolean; remaining_planned_shops: number | null };
  combat_in_progress?: boolean;
  state_type: Sts2StateType;
  run_session_id?: string;
  state_revision?: number;
  run?: Sts2RunInfo;
  encounter_progress?: {
    act_id?: string;
    normal_encounters_visited?: number;
    weak_encounter_count?: number | null;
    source?: string;
    scope?: string;
  };
  player?: Sts2PlayerState;
  battle?: Sts2BattleState;
  map?: Sts2MapState;
  event?: Sts2EventState;
  fake_merchant?: Sts2FakeMerchantState;
  shop?: Sts2ShopState;
  rest_site?: Sts2RestState;
  rewards?: Sts2RewardsState;
  treasure?: Sts2TreasureState;
  card_reward?: Sts2CardRewardState;
  card_select?: Sts2CardSelectState;
  bundle_select?: Sts2BundleSelectState;
  crystal_sphere?: Sts2CrystalSphereState;
  overlay?: {
    screen_type?: string;
    title?: string;
    can_confirm?: boolean;
    can_proceed?: boolean;
    cards?: Sts2CardState[];
  };
  game_over?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface Sts2ActionPayload {
  action: string;
  [key: string]: unknown;
}

export interface Sts2ActionResponse {
  status?: string;
  success?: boolean | string | number;
  ok?: boolean | string | number;
  error?: string;
  ActionRejected?: boolean;
  RejectReason?: string;
  [key: string]: unknown;
}
