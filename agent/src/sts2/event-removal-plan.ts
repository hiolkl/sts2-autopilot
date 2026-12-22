import type { Sts2ActionPayload, Sts2CardState, Sts2GameState, Sts2PlayerState } from './types.ts';
import { getSts2PlayerHp, isSts2RelicExhausted, normalizeSts2RelicKey } from './state-utils.ts';

export interface Sts2EventRemovalPlan {
  index: number;
  rerolls: number;
  hp_cost: number;
  target: Sts2CardState;
  targets: Sts2CardState[];
  firstHpLoss: number;
}

/** 判定玩家是否持有生效中的钨合金棍（每次失去生命减少 1 点）。 */
function hasActiveTungstenRod(player?: Sts2PlayerState | null): boolean {
  return Boolean(player?.relics?.some(relic =>
    normalizeSts2RelicKey(relic?.id) === 'tungstenrod' && !isSts2RelicExhausted(relic)));
}

/** 计算从当前面板代价 firstHpLoss 开始连续坚持 steps 次的实际累计失血量。 */
export function getSts2EventRemovalHpCost(firstHpLoss: number, steps: number, player?: Sts2PlayerState | null): number {
  const reduction = hasActiveTungstenRod(player) ? 1 : 0;
  let total = 0;
  for (let i = 0; i < steps; i++) {
    total += Math.max(0, firstHpLoss + i - reduction);
  }
  return total;
}

function bridgePage(state: Sts2GameState) {
  if (state.state_type !== 'event' || state.event?.event_id !== 'SLIPPERY_BRIDGE' || !state.event.page_token) return null;
  const options=state.event.options ?? [];
  const available=options.filter(option=>option.enabled!==false && !option.is_locked && !option.was_chosen);
  const remove=available.find(option=>(option.text_key ?? option.option_id)==='SLIPPERY_BRIDGE.pages.INITIAL.options.OVERCOME');
  const reroll=available.find(option=>/^SLIPPERY_BRIDGE\.pages\.(?:INITIAL|HOLD_ON_(?:\d+|LOOP))\.options\.HOLD_ON_(?:\d+|LOOP)$/u.test(option.text_key ?? option.option_id ?? ''));
  const keywords=Array.isArray(remove?.keywords) ? remove.keywords as Record<string,unknown>[] : [];
  const card=keywords.find(item=>item.entity_type==='Card' && typeof item.card_id==='string' && typeof item.description==='string');
  const hpLoss=Number(/失去(\d+)点生命/u.exec(reroll?.description?.replace(/\s/gu,'') ?? '')?.[1]);
  if (!remove || !reroll || !card || !Number.isSafeInteger(hpLoss) || hpLoss<3) return null;
  return {remove,reroll,hpLoss,target:{id:card.card_id,name:card.card_name ?? card.name,
    description:card.description,is_upgraded:card.is_upgraded} as Sts2CardState,
    removeIndex:remove.index ?? options.indexOf(remove),rerollIndex:reroll.index ?? options.indexOf(reroll)};
}

/** SlipperyBridge.CurrentHpLoss 每次坚持递增 1；只展开当前选项绑定的有序预见前缀。 */
export function getSts2EventRemovalPlans(state: Sts2GameState): Sts2EventRemovalPlan[] | null {
  const page=bridgePage(state);
  if (!page || page.reroll.prediction_structure!=='ordered_result_entries'
    || page.reroll.prediction_option_text_key!==(page.reroll.text_key ?? page.reroll.option_id)
    || !Array.isArray(page.reroll.predicted_structured) || !page.reroll.predicted_structured.length) return null;
  const predictions=page.reroll.predicted_structured as Record<string,unknown>[];
  const targets=[page.target];
  for(const [index,prediction] of predictions.entries()){
    const card=prediction.Card as Sts2CardState | undefined;
    if(prediction.PredictionType!=='CardResult' || prediction.SequenceIndex!==index
      || prediction.SourceOptionTextKey!==(page.reroll.text_key ?? page.reroll.option_id)
      || prediction.EvidenceSource!=='RandomForeseer' || !card?.id || !card.name || typeof card.description!=='string') return null;
    targets.push(card);
  }
  return targets.flatMap((target,rerolls)=>{
    const cost=getSts2EventRemovalHpCost(page.hpLoss, rerolls, state.player);
    return cost<getSts2PlayerHp(state.player,0) ? [{index:rerolls,rerolls,hp_cost:cost,target,
      targets:targets.slice(0,rerolls+1),firstHpLoss:page.hpLoss}] : [];
  });
}

/** 每次动作重读目标和代价，页身份只绑定当次点击。 */
export function getSts2EventRemovalAction(state: Sts2GameState, plan: Sts2EventRemovalPlan, step: number): Sts2ActionPayload | null {
  const page=bridgePage(state),expected=plan.targets[step];
  if(!page || !expected || page.hpLoss!==plan.firstHpLoss+step || page.target.id!==expected.id
    || page.target.name!==expected.name || page.target.description!==expected.description
    || Boolean(page.target.is_upgraded)!==Boolean(expected.is_upgraded)) return null;
  const option=step===plan.rerolls ? page.remove : page.reroll;
  return {action:'choose_event_option',index:step===plan.rerolls ? page.removeIndex : page.rerollIndex,
    expected_event_id:state.event!.event_id,expected_page_token:state.event!.page_token,
    expected_option_text_key:option.text_key ?? option.option_id};
}
