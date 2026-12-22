/**
 * 局外决策的场景判据：一次只注入当前决策类型的一段规则。
 * 规则里引用的字段名与 buildCompactDecisionContext 实际下发的键一致。
 */
import { STS2_UPGRADE_TRADEOFF_RULE } from './upgrade-value.ts';

export interface Sts2DecisionScene {
  /** 注入 Prompt 时的场景标题。 */
  label: string;
  rule: string;
}

/**
 * 决策理由的入库上限：逐候选比较与结论共用这份预算。
 * 放宽到这里是为了让经验沉淀读到完整取舍，而不是一句被截断的结论。
 */
export const STS2_DECISION_REASON_MAX_CHARS = 1400;

const ACT3_DOUBLE_BOSS_REST_FACT = '第三幕关底为双 Boss 连战（两战之间无跨幕回血，且此后无后续战斗）：最后一个营地需结合当前血线与关键升级收益权衡休息与锻造。';

function buildActSceneGoal(
  key: string,
  act: number | undefined,
  hasAct3DoubleBoss: boolean | undefined,
): string {
  const effectiveAct = act === 1 || act === 2 || act === 3
    ? act
    : (hasAct3DoubleBoss ? 3 : undefined);
  if (!effectiveAct) return '';

  if (key === 'card_reward') {
    if (effectiveAct === 1) return '\n【第1幕】结合战斗回合数与 deck_combat_health 看真实输出缺口：若仍靠初始牌或单卡占比过高（低伤功能攻不算补足），优先补即时伤害或克制 Boss 的输出，勿叠同类能力/防牌或拿空转能力；输出弱再防/跳。';
    if (effectiveAct === 2) return '\n【第2幕】重防线承压与主轴定型，围绕已立体系补核心强件与稳定防御/虚弱，少抓1幕打工牌。';
    return '\n【第3幕】只抓能直接抬高关底 Boss 上限或保命的关键牌，不再抓平庸过渡牌。';
  }
  if (key === 'shop') {
    if (effectiveAct === 1) return '\n【第1幕】优先买过本幕精英/首领的即战力与药水，前期删白板无提升。';
    if (effectiveAct === 2) return '\n【第2幕】聚焦主轴核心、过牌/能量、保命防线与对症药水，按需删白板，不买低价值打折牌。';
    if (effectiveAct === 3) return '\n【第3幕】末店聚焦药水、遗物、删牌与核心质变，结合剩余锻造位评估高费/未升级牌。';
  }
  if (key === 'map_route_plan') {
    if (effectiveAct === 1) return '\n【第1幕】先保稳过弱怪池与首精，拿够基础战力与「精英+火堆」发育节点，血线和药水不足时不强行连撞双精英。';
    if (effectiveAct === 2) return '\n【第2幕】多段怪与精英战损高，优先保证营地缓冲与商店转化战力，成型前稳健发育。';
    const doubleBossPrefix = hasAct3DoubleBoss ? '关底为双 Boss 连战，' : '';
    return `\n【第3幕】${doubleBossPrefix}不再按「精英+火堆」总数最大化：优先火堆/?/商店保状态与强化，仅战力富余且无需营地资源时接精英。`;
  }
  if (key === 'map_route') {
    if (effectiveAct === 1) return '\n【第1幕】弱怪池可打，血线或药水不足时不硬撞精英。';
    if (effectiveAct === 2) return '\n【第2幕】重营地缓冲与商店补强，成型前避开无缓冲连战。';
    return '\n【第3幕】保状态进 Boss，不强求精英；分叉优先火堆/?/商店。';
  }
  return '';
}

const POTION_TIMING_RULE = '药水按合法窗口内可选时机估值，核对真实效果、槽位成本与剩余费用，不默认立刻喝或预设必然损失核心。';
const CARD_GEN_EVAL_RULE = '往手牌生成/发现不直接稀释抽牌堆，按节奏与长线余费估值，勿仅因怕稀释或随机跳过。';
const COMMUNITY_WINRATE_RULE = 'community 仅作初筛参考（pick_rate/buy_rate 为选/买率非胜率；signal：strong 强件、dilution_risk 常跳/稀释）：不作硬门禁，严禁机械唯胜率论，缺口与分幕优先。owned_in_deck>=1 按缺口权衡（stats_scope=first_copy_avg）；next_act/blended_wr_delta/pick_plus 辅助。';
const BUILD_SYNERGY_RULE = 'active_builds/build_synergy 标契合度：命中核心或补齐 missing_key 优先于过渡单卡，不受社区负向均值拦下。';
const BLIND_STATS_PREDICTION_RULE = 'relic_stats/predicted_relic_stats/event_option_stats（blind_avg=true）是选项平均强度基准；基准差大说明通用强度偏弱；prediction 按相对平均池强弱在基准上浮动（强上修、弱/role=penalty 诅咒/代价下修；选包取最优、choose_k 取 k、transform=删 N 张+得牌（计删牌收益）、余项逐计）。同牌只比基准；胜率接近预测定优劣，差距大须有明确契合或预测优势才翻转；高胜率有选择偏差，须先核卡组兼容性再采信；勿把单张预测牌胜率当选项净收益。';
const ETERNAL_UNREMOVABLE_RULE = '「永恒」或 is_removable=false 无法移除/变化，绝不计为可删目标。';
const CONTROLLABLE_ETHEREAL_RULE = '「虚无」可控：需时打出循环，不需时消耗。';
/**
 * 灾厄（Doom）是阈值即死而非持续伤害：知识库原文为「施加的灾厄数量大于其生命值时，敌人将会在回合结束时立刻死亡」。
 * 判据只陈述物理事实，不给八股格式，避免模型按中毒口径把层数折算成伤害。
 * 苦难（misery）是「给予其他敌人该名敌人身上的所有负面效果」——等额复制、不清空主目标层数，所以不是分摊稀释。
 */
const DOOM_THRESHOLD_RULE = '灾厄是阈值即死机制：只有层数达到或超过目标当前生命值时，该目标才会在回合末（其行动之后）被直接斩杀，未达阈值前造成的实际伤害为 0；灾厄不吃力量、易伤、致死性等任何常规伤害加成，严禁按中毒/每回合掉血折算收益，估值必须落到「堆到阈值所需回合数 vs 预期战斗回合数」。《苦难》把主目标当前的灾厄层数等额复制给其余敌人、且不消耗主目标层数：多怪战里主目标已叠出高额灾厄时可批量跨阈值斩杀；单体战、或缺少单点高叠层手段（复制后仍远低于敌人血量阈值）时收益极低。';
/**
 * 既有体系已成型后的兑现与止损：主轴终端在场先兑现；成型后只往主轴补强件，
 * 不再给第二套竞争终端添砖（薄配套也算「有配套」，不能靠它绕过约束）。
 */
const BUILD_COMMITMENT_RULE = '但已有输出主轴且其终端在候选中时优先兑现；成型后只补主轴强件与过牌/防御/资源，不补第二套终端，双轴会抢首轮启动费（能力牌亦然），不为辅核/过渡牌配异轴，不凭泛用胜率另起新轴。';
/** 灾厄判据只在牌组或候选里真的出现灾厄时才注入，避免每页都付这份提示词成本。 */
const DOOM_SCENES = new Set(['card_reward', 'shop', 'event', 'card_select', 'bundle_select']);
/**
 * 事件后续页的 follow_up 表单只在事件页注入：这些页型（选牌组、遗物、卡包、下页选项）
 * 只有事件才会连发，放进全局系统前缀会挤占其它场景的预算。
 */
const EVENT_FOLLOW_UP_FORMS_RULE = '后续页 follow_up：选牌 target_cards:["卡名"]（跳过 []），多组 target_card_groups:[["A"],[],["B"]]；多页 event_option/target_options:["A","B"](单页target_option)；遗物 treasure_relic/target_relics；卡包 bundle_select/target_bundle。';

export const STS2_DECISION_SCENES: Readonly<Record<string, Sts2DecisionScene>> = {
  card_reward: {
    label: '选牌奖励',
    rule: `1. 目标：围绕本幕精英与 act_boss，区分打工与核心：平庸过渡看即时战力，无用跳（-1），不为招财异鱼凑数；缺上限且血安全，高上限核心允许裸抓作为建轴起点；高稀缺终端与普通小件同页，打得出勿因 2–3 费怕卡手降级拿普通牌。${BUILD_COMMITMENT_RULE}
2. 复抓：owned_in_deck / same_upgraded 标已有与升级数；owned_in_deck >= 1 复抓默认跳过（仅稀缺引擎/产费/急缺成长或余费过牌抓第2张）；消耗前置或 next_act 衰减牌单张即跳。
3. 供需：结合 deck_combat_health（top_damage_sources/top_defense_sources）、deck_composition（drafted_attack_count、curse_status_count、过牌与费用配对）、deck_structure 与 open5_rate；starter_ratio_pct 高正常，勿仅为稀释基础牌抓平庸过牌。区分即时净过牌与延迟过牌，自行判断是否缺费，勿抓低效过牌（1费抽2净+1）。同页有+牌勿把白板 pick_plus 当免费；全白板有火堆看 upgrade_diff。看 candidate_mechanics。
4. ${CARD_GEN_EVAL_RULE}${CONTROLLABLE_ETHEREAL_RULE}${COMMUNITY_WINRATE_RULE}${BUILD_SYNERGY_RULE}
5. 上限：deck_capabilities 标易伤/虚弱/进攻成长/防御成长等来源数；2幕起小怪战短≠Boss上限够，易伤/进攻成长为0优先补上限，勿只防稀释。`,
  },
  bundle_select: {
    label: '卡牌包选择',
    rule: `选的是 bundle_cards 里的整包，按实际获得的整包比较，不能只取其中最好的一张计收益。逐张核对用途、总费用压力、重复功能与包内相互作用，无用组件造成的稀释也计入成本。组合的净变化与其他完整卡包及实际允许的跳过比较，不假设可以拆包领取。`,
  },
  map_route_plan: {
    label: '整幕路线规划',
    rule: `1. 收益与节奏并重：避开「两精英间无火堆缓冲」和「首精英前 3–4 战无火堆缓冲」的高危路段，仅构筑成型、血线与药水充裕时连打；在此前提下（第 1–2 幕）追求更高「精英+火堆」总数与关键商店。1 处火堆与 1 处精英大致等价，常规不为多打 1 个精英放弃 2 个火堆。若 campfire_smith_context 提示营地锻造已饱和（如已持神化+或非基础牌均已升级）且无专属营地行动，多余火堆主要作回血缓冲，血线与药水充裕时应积极接有火堆间隔的精英换遗物与上限。
2. route_nodes 是完整剩余路径，route_pace 标首营/首精前战数与强怪数，route_dp 汇总入口余量；结合 route_context.preference 与 boss_briefs 预留强化窗口。简单小怪池（weak_pool_left）适合打普通战拿牌攒钱；脱离弱怪池后多余普通战斗收益下降，走强怪不如走 ? 未知房（除非缺卡），血量与药水留给精英和 Boss。
3. 血量变化重评时，结合下一战类型、recent_combat_performance 战损与简单小怪池（next_normal_pool=weak_pool）评估风险。核对药水真实功能：所有战斗药水（含过牌、能量、进攻、复制、防伤、回血）都能通过加速启动、补足格挡或缩短回合减少战损；但极低血线（硬吃一击即死）时，非即时防伤/回血药水仍难兜住首回合鬼抽暴毙，严禁硬撞高难精英。
4. 两候选营地、精英、商店相同而仅差普通战换 ? 未知房时，是资源形态不同而非发育量不同。看 route_pace 的进店步数与预估金币：金币不足（如未达 200 金）时无需急躁进店或耗跨线飞商店，前两幕不去下幕仍有商店；若路线本身火堆/精英发育更优，顺路带早店也不必刻意绕开，但同发育下预估进店不足 100 金时商店近乎空过，优先走 ? 未知房而非低金商店；开局大额金币遗物且前段高金早店再优先变现；次店预算按「首店花费后的余额 + 两店间战/事件金币」估算，持币高于单店消化量时次店常优于多余普通战。
5. 第 3 幕后半段若剩余步数接近剩余跨线次数（如羽翼之靴），留着不花等于作废，应主动用掉换营地、避强怪或补关键精英/高金商店。`,
  },
  map_route: {
    label: '下一节点选择',
    rule: `有已定路线且下一步合法时沿规划执行；关键状态变化或路线失效时在岔路重评。弱怪可打、强怪尽量避：走强怪不如走 ? 未知房（除非缺卡），血量与药水留给精英。结合 route_context.preference、route_nodes、route_pace 与 route_dp 余量，避开无火堆缓冲连续精英（1 处火堆与 1 处精英大致等价，常规不为多打 1 个精英放弃 2 处火堆），不把未知节点当已知奖励；重评结合 recent_combat_performance 与弱怪池评估战损，所有战斗药水（含过牌、能量、进攻）都能减少战损，但极低血线遇精英时须核对能否扛住首回合伤害，即时防伤/回血药水兜底更直接。`,
  },
  rest_site: {
    label: '营地行动',
    rule: `1. 默认优先投资永久战力（锻造、挖掘遗物、举重、删牌等），把休息视为保命手段而非回满血习惯；仅在不回血确有下战暴毙风险时休息，血线安全时不要仅因「休息 0 溢出」去睡觉。
2. 评估下战与 Boss 风险以实战战损与药水为主，不凭 Boss 纸面高伤脑补暴毙：
   (1) 精英战损基线（看 recent_combat_performance 的 act_elite_avg_hp_lost / act_elite_max_hp_lost 与各场精英明细）：本幕精英掉血低代表卡组已成型、承伤稳健（第 2 幕精英均损 ≤25 时 Boss 战损多在 10–25 且极少暴毙；第 1 幕 Boss 约比精英高 10 血左右；第 3 幕双 Boss 在精英均损 ≤5 时多在 10–25 血内）；若本幕精英均损 ≥25 或单场最高 ≥40 属真实高危（尤血线接近或低于精英均损时优先休息保过幕）；本幕尚未打精英时综合血线、药水与牌库评估。
   (2) 药水折算：所有战斗药水（含过牌、能量、复制、进攻、防伤、回血）都能显著压缩战损与翻车概率；例如原本约一成左右边缘风险时，手持 2 瓶及以上可用战斗药水容错已极高，不必为了「防万一」放弃关键锻造；无药或低血高压时再优先休息。
   (3) 跨幕回血：第 1、2 幕 Boss 后会自动大幅回血，确有翻车风险时休息保过幕，安全时优先敲核心牌（后方还有营地且当前够撑时先敲后休更赚）。
3. 锻造看 top_smith_candidates 的 upgrade_diff 与 smith_rate（smith 的 wr_delta 有选择偏差，只作同页横向比较，不以此否定锻造）。持微型帐篷（has_miniature_tent=true）时，用 indices 一次规划本营地行动顺序（首项等于 index，跳过负收益项并在末尾放 -1；含锻造可填 follow_up；先看挖掘结果则只规划到挖掘为止）。含「离开营地（-1）」且剩余仅无正收益动作时直接选 -1。最终 index 须与结论一致。`,
  },
  shop: {
    label: '商店购买',
    rule: `1. 以离店为基线核对商品、shop_outlook：优先买质变核心、关键遗物与精英/act_boss 药水/战力牌；打折好牌更值，不为花钱买稀释牌。药水只补空槽；满槽换药水只在第3幕最后一家商店考虑，前面不为换药水花钱。战力/上限不足打本幕精英/act_boss（尤中后期/无后店）时，有对症上限/保命药水优先，勿带巨款硬扛高危战；货架无明显提升时直接离店留钱，不为零钱买平庸牌。
2. 缺战力或高上限核心勿因无配合错过；前期删白板无提升，除要命诅咒不急花钱。看 deck_combat_health/deck_composition；owned_in_deck >= 1 复买默认跳过（普通/中低上限牌慎复买，仅稀缺引擎、缺口或极划算再拿第2张）。遗物看 deck_structure/candidate_mechanics/relic_stats，缺统计不跳过。${BLIND_STATS_PREDICTION_RULE}
3. ${ETERNAL_UNREMOVABLE_RULE}${CONTROLLABLE_ETHEREAL_RULE}${CARD_GEN_EVAL_RULE}${COMMUNITY_WINRATE_RULE}${BUILD_SYNERGY_RULE}
4. 用 indices 按序给序号（末项离开）；可只给离开项；每步扣款后须成立，折扣即时生效；删牌填 follow_up。
5. 上限看 deck_capabilities；2幕小怪短≠Boss上限够，易伤/进攻成长0先补上限。`,
  },
  card_upgrade: {
    label: '卡牌强化',
    rule: `${STS2_UPGRADE_TRADEOFF_RULE}
candidates 的 upgrade_diff 给出费用、关键词与清洗后的牌面变化，结合牌组结构与 deck_combat_health（含 recent_win_patterns 近战赢法节奏，敲牌优先服务该节奏或补齐前置短板）比较真实增量；community 的 smith_rate / smith_rank 仅作同页横向参考（smith 差值偏负属选择偏差，敲率高而差值为负属正常，不据此否定锻造）。`,
  },
  card_removal: {
    label: '卡牌移除',
    rule: `先核对是永久移除还是暂扣返还。永久删牌以未强化基础白板或严重诅咒为默认基线，默认优先删未强化的打击而非防御（依赖打击的体系或打击已清完除外）；基础牌已清完或某牌严重稀释核心循环时再清理它。${ETERNAL_UNREMOVABLE_RULE}`,
  },
  card_transform: {
    label: '卡牌变化',
    rule: `按 transform_comparison 完整结果序列比较净收益，不默认基础牌是唯一目标。结果组相同或无预测时，基础打击默认优先于基础防御被变化（依赖打击的体系、防御结果显著更好或打击已清完除外）；预测范围之外保持未知。${ETERNAL_UNREMOVABLE_RULE}`,
  },
  card_enchant: {
    label: '卡牌附魔',
    rule: `先核对真实附魔效果、合法目标与已有附魔，再比较每个实例的边际收益：时机类附魔看开局上手与占位代价，伤害/格挡类附魔看单次增量、生效段数（格挡附魔同样对单牌多段格挡及本回合+下回合格挡逐段生效）与整场频次。上下文带 enchant_semantics 时按它判定结算时机与失效条件。`,
  },
  card_select: {
    label: '其他卡牌目标选择',
    rule: `先从 screen_type、prompt、选项与调用效果确认选中的牌将发生什么（选择目标不等于获得、移除、变化或打出）。若候选附带 community 与 owned_in_deck（表示选新牌加入牌组），按社区胜率、稀释代价与已有张数综合比较；语义不明时查证来源。`,
  },
  card_selection_finish: {
    label: '卡牌选择确认',
    rule: `判断确认、继续选择还是取消：核对 multi_select_rule 的 min_cards、max_cards、can_confirm 与已选实例，只从实际候选里选择动作。`,
  },
  potion_reward: {
    label: '药水领取与替换',
    rule: `只在满槽替换与跳过之间比较：核对候选动作、药水真实效果、槽位成本与丢弃损失。${POTION_TIMING_RULE}`,
  },
  event: {
    label: '事件与先古之民',
    rule: `1. 比较各选项长期净收益：能抬高上限的先古遗物、核心引擎或高价值附魔，可承担可控生命/金币/节奏代价，不因无即时收益苟命；但删白板不加即时战力，第1幕前期慎用高血/大金换删打击防御，防精英暴毙。已持常驻保留遗物或手牌拥堵时，须重点评估不可打出任务牌/保留废牌的手牌死锁代价，勿仅凭裸胜率硬接。候选带 relic_stats/event_option_stats 作横向基线，结合源码与卡组兼容判；${BLIND_STATS_PREDICTION_RULE}
2. 文案只是风味，真实后果看 event_source；已展开的牌面与预测不重复查证。展开选牌/多包/变化预测按选牌（card_reward）同等标准逐包实评：结合 deck_combat_health 判，成型后不补第二套终端，跨职业牌扣前提限制，精算净费与净过牌，只计实际拿进牌库的牌。先古牌(Ancient)不在普通奖励池，按独有上限计。
3. 金币看 shop_outlook（含早店步数，前半幕无早店则金币短期难变现）；自选改造按最契合载体(结合 enchant_semantics)估。选单卡改造、预测选牌、多页事件或满槽送药水时，必在 follow_up/reward_follow_up 填目标（多页填 target_options/target_option）。${EVENT_FOLLOW_UP_FORMS_RULE}${BUILD_SYNERGY_RULE}${ETERNAL_UNREMOVABLE_RULE}${POTION_TIMING_RULE}`,
  },
  treasure_relic: {
    label: '遗物领取',
    rule: `比较领取带来的触发、资源变化与副作用，涉金币遗物看 shop_outlook；带 candidate_mechanics 按源码判触发时机、冷却与副作用。多遗物可全拿时用 indices 一次给出拾取顺序（首项等于 index）。`,
  },
  boss_relic: {
    label: '遗物互选',
    rule: `按整套牌组的长期上限与运转方案比较互斥遗物：能量遗物（如 4 费展开）与体系质变遗物常是打穿 2/3 幕的关键，须落实到具体回合推演收益与副作用，不因存在副作用轻率放弃急需的能量或上限。评估常驻保留（如符文金字塔）或强制塞牌（如领主阳伞）类遗物前，先核验手牌格位与牌库厚度硬约束：卡组已含大量保留废牌/不可打出任务牌与高白板且缺产费清手手段时，手牌死锁风险优先于遗物裸胜率；牌库已偏厚且缺能量时慎拿强制整排塞牌遗物。涉金币遗物看 shop_outlook；带 candidate_mechanics 按源码判触发时机、冷却与副作用；带 relic_stats 时作本职业与模式横向参考（优先看 lift）。跳过仅在合法候选存在时比较。${BLIND_STATS_PREDICTION_RULE}${BUILD_SYNERGY_RULE}`,
  },
  neow: {
    label: '开局与先古赐福',
    rule: `结合职业特征、初始牌组与长线上限比较各赐福或遗物：兼顾前期过渡战力与整局成长上限，开局慎选纯删牌或以重度掉血/诅咒换删牌的赐福（删白板不加即时战力，易致首幕暴毙）；选金币类赐福/遗物时核对 shop_outlook（earliest_shop_steps / early_shop_before_mid_act / no_early_shop）：前半幕有健康早店时现金可于首精英前直接变现；若最早商店在后半幕（no_early_shop），前期多战等于白板，须与即时战力遗物审慎权衡。以 event_source 核对先古遗物真实触发、冷却与副作用；候选带 relic_stats 时作本职业开局横向强度基线，结合首幕压力综合选择。先古牌(Ancient)不在普通奖励池，按独有上限计。${BLIND_STATS_PREDICTION_RULE}${BUILD_SYNERGY_RULE}`,
  },
  crystal_sphere: {
    label: '水晶球操作',
    rule: `有 sequence_prediction 时，每个候选是完整占卜方案：crystal_sphere_comparison 已合并相同结果，groups 的 representative_index 仍是原始候选序号，cards 已附带单卡描述、community 胜率、upgrade_diff 与已有副本数。评估每组三选一时按真实选牌口径查 crystal_sphere_comparison.cards（同组仅计实际最愿意拿的那 1 张，不可只凭牌名直觉跳过同组强牌），结合 deck_combat_health 与当前短板先挑 3–5 个有竞争力的无诅咒（或可控）组合同场比较，至少保留 1 个高资源/优质单卡替代；无整组预测时，click_preview 仅代表下一次点击，不猜隐藏奖励。`,
  },
};

/** 同一份规则服务的多个决策入口。 */
const SCENE_ALIASES: Readonly<Record<string, string>> = {
  relic_select: 'boss_relic',
  potion_select: 'potion_reward',
  potion_replace: 'potion_reward',
  reward: 'card_reward',
  ancient: 'neow',
};

/** 默认开启社区胜率统计，仅当显式关闭 `STS2_INCLUDE_COMMUNITY_STATS`（`0/false/no/off`）时才屏蔽统计数值与对应条款（A/B 对照）。 */
export function isSts2CommunityStatsEnabled(): boolean {
  const raw = process.env.STS2_INCLUDE_COMMUNITY_STATS?.trim().toLowerCase();
  if (!raw) return true;
  return raw !== '0' && raw !== 'false' && raw !== 'no' && raw !== 'off';
}

function stripCommunityStatsClauses(rule: string): string {
  return rule
    .replace(COMMUNITY_WINRATE_RULE, '')
    .replace(BLIND_STATS_PREDICTION_RULE, '')
    .replace('；community 的 smith_rate / smith_rank 仅作同页横向参考（smith 差值偏负属选择偏差，敲率高而差值为负属正常，不据此否定锻造）', '')
    .replace('与 smith_rate（smith 的 wr_delta 有选择偏差，只作同页横向比较，不以此否定锻造）', '')
    .replace('遗物看 deck_structure/candidate_mechanics/relic_stats，缺统计不跳过。', '遗物看 deck_structure/candidate_mechanics。')
    .replace('若候选附带 community 与 owned_in_deck（表示选新牌加入牌组），按社区胜率、稀释代价与已有张数综合比较', '若候选附带 owned_in_deck（表示选新牌加入牌组），按稀释代价与已有张数综合比较')
    .replace('候选带 relic_stats/event_option_stats 作横向基线，结合源码与卡组兼容判；', '结合源码与卡组兼容判；')
    .replace('；带 relic_stats 时作本职业与模式横向参考（优先看 lift）', '')
    .replace('；候选带 relic_stats 时作本职业开局横向强度基线，结合首幕压力综合选择', '')
    .replace('\ncommunity 的 smith_rate、smith_rank 仅作同页横向参考；smith 的 run_wr_delta 受选择偏差影响整体偏负，不作绝对正负门禁。', '')
    .replace('、community 胜率', '');
}

/** 取当前决策类型的场景规则；没有专属规则的决策不注入。 */
export function buildSts2SceneRule(
  decision: string,
  options?: { act?: number; hasAct3DoubleBoss?: boolean; hasDoomContext?: boolean; includeCommunityStats?: boolean },
): string | undefined {
  const key = SCENE_ALIASES[decision] ?? decision;
  const scene = STS2_DECISION_SCENES[key];
  if (!scene) return undefined;
  const includeCommunityStats = options?.includeCommunityStats ?? isSts2CommunityStatsEnabled();
  let rule = includeCommunityStats ? scene.rule : stripCommunityStatsClauses(scene.rule);
  const actGoal = buildActSceneGoal(key, options?.act, options?.hasAct3DoubleBoss);
  if (actGoal) {
    rule = `${rule}${actGoal}`;
  }
  if (options?.hasAct3DoubleBoss && key === 'rest_site') {
    rule = `${rule}\n${ACT3_DOUBLE_BOSS_REST_FACT}`;
  }
  if (options?.hasDoomContext && DOOM_SCENES.has(key)) {
    rule = `${rule}${DOOM_THRESHOLD_RULE}`;
  }
  return `【当前操作：${scene.label}】\n${rule}`;
}

/** 已登记规则的决策类型；供测试与配置校验使用。 */
export function listSts2DecisionScenes(): string[] {
  return Object.keys(STS2_DECISION_SCENES);
}
