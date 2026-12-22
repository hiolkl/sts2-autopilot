/**
 * 全 12 场（15 只怪物）关底 Boss 的离线精简机制卡：
 * 所有血量、伤害、阶段切换与特殊规则均核验自游戏 v0.114.0 C# 源码。
 * 供整幕路线规划（map_route_plan / map_route）与临近 Boss 营地（rest_site）直接预注入，
 * 避免向提示词灌入数千字原始 C# 或反复发起按需查证。
 */

export interface Sts2BossBrief {
  /** 遭遇 ID（与 state.map.boss.id 一致，如 CEREMONIAL_BEAST_BOSS）。 */
  id: string;
  /** 游戏内中文遭遇名。 */
  name: string;
  /** 所属幕次（1~3）。 */
  act: number;
  /** 常见别名或不含 _BOSS 后缀的标识。 */
  aliases: readonly string[];
  /** 该遭遇包含的怪物条目 ID（对应 sts2_source_index.json 中 kind='monsters'）。 */
  monsterIds: readonly string[];
  /** 精简实战机制摘要。 */
  brief: string;
}

export const STS2_BOSS_BRIEFS: readonly Sts2BossBrief[] = [
  {
    id: 'CEREMONIAL_BEAST_BOSS',
    name: '仪式兽',
    act: 1,
    aliases: ['CEREMONIAL_BEAST', 'CeremonialBeast'],
    monsterIds: ['CEREMONIAL_BEAST'],
    brief: '252/进阶262/恐惧292血。起手「跺地」上「横冲直撞(150/进阶160)」后循环18(进阶20)伤+加力(2/恐惧3)；首次血量降至≤150(160)时被击晕并清空全部力量，随后进入二阶段循环「兽吼(昏眩：本回合仅能打1张牌)→踩踏15(17)→碾碎17(19)+3(4)力」（恐惧自带2层仪式）。高爆发压下阈值可打断涨力并赚眩晕回合。',
  },
  {
    id: 'THE_KIN_BOSS',
    name: '同族小队',
    act: 1,
    aliases: ['THE_KIN', 'KIN_PRIEST', '同族神官', '同族信徒', 'TheKin'],
    monsterIds: ['KIN_PRIEST', 'KIN_FOLLOWER'],
    brief: '同族神官190(进阶199)血 + 两名爪牙同族信徒各58~59(进阶62~63)血。信徒轮流快斩5伤、回旋镖2×2、力量之舞全体+2(3)力；神官按「脆弱法球8(9)+脆弱→虚弱法球8(9)+虚弱→灵魂光束3×3→黑暗仪式+2(3)力」循环。急需AOE或速杀信徒压制多段涨力。',
  },
  {
    id: 'VANTOM_BOSS',
    name: '墨影幻灵',
    act: 1,
    aliases: ['VANTOM', 'Vantom'],
    monsterIds: ['VANTOM'],
    brief: '173(进阶183)血，开局自带多层「滑溜」（下N次掉血只扣1点）。行动循环「墨迹7(8)→墨水长枪6(7)×2→肢解26(30)+塞3张状态牌→准备+力」。多段低伤/高频攻击能快速剥除滑溜，单段大伤易被滑溜吞掉；须预留防线应对第3回合30点重击。',
  },
  {
    id: 'LAGAVULIN_MATRIARCH_BOSS',
    name: '乐加维林族母',
    act: 1,
    aliases: ['LAGAVULIN_MATRIARCH', 'LagavulinMatriarch'],
    monsterIds: ['LAGAVULIN_MATRIARCH'],
    brief: '222/进阶233/恐惧255血。开局沉睡3回合且带12层「覆甲」（每回合末给格挡、回合初-1层），被打醒或睡满后按「劈砍19(21)→开膛9(10)×2→劈砍防御12(14/恐惧16)伤+等量格挡→吸魂(降玩家力敏并自身+2力)」循环。利用沉睡前几回合安全展开能力与启动件，提防醒后高伤与降力敏。',
  },
  {
    id: 'SOUL_FYSH_BOSS',
    name: '灵魂异鱼',
    act: 1,
    aliases: ['SOUL_FYSH', 'SoulFysh'],
    monsterIds: ['SOUL_FYSH'],
    brief: '211(进阶221)血。循环「招魂(塞2/恐惧3张《呼唤》：1费，回合末在手扣6血)→放气16(18)→凝视7(8)+1张《呼唤》→隐身(获2层无实体，所有伤害降为1)→尖啸13(15)+3层易伤」。无实体回合勿浪费大招；留足费用或过牌/消耗手段清理《呼唤》，避免回合末吃大量不可格挡掉血。',
  },
  {
    id: 'WATERFALL_GIANT_BOSS',
    name: '瀑布巨兽',
    act: 1,
    aliases: ['WATERFALL_GIANT', 'WaterfallGiant'],
    monsterIds: ['WATERFALL_GIANT'],
    brief: '240(进阶250)血。仅第1回合「增压」叠15(进阶20)层「蒸汽喷发」，此后循环「踩踏15(16)+虚弱→撞击10(11)→虹吸回10(15)血→压力炮20(23)起每次+5→增压攻击13(14)」，第2回合起每次行动仅额外叠3(恐惧4)层蒸汽喷发（6~7回合击杀仅约27~44层，非90+）。打空血量后先眩晕1回合，再下一回合才执行单段「爆炸」攻击（可被格挡/虚弱/缓冲挡下）。',
  },
  {
    id: 'KAISER_CRAB_BOSS',
    name: '帝皇蟹',
    act: 2,
    aliases: ['KAISER_CRAB', 'CRUSHER', 'ROCKET', '碾碎爪', '火箭', 'KaiserCrab'],
    monsterIds: ['CRUSHER', 'ROCKET'],
    brief: '双体夹击：碾碎爪209(进阶219)血 + 火箭199(进阶209)血，我方「被包围」（背击增伤50%），恐惧模式下双方均带14层覆甲；且双方均有「蟹之怒」：任一死亡时另一方立即获5力+99格挡。碾碎爪循环「撕扯12(14)→巨化打击4→虫蛰6(7)×2+虚弱脆弱→适应+2(3)力→戒备打击12(14)+格挡」；火箭循环「计算3(4)→精准重击18(20)→蓄力+2(3)力→火箭爪31(35/恐惧40)→充能休眠」。忌盲目单杀一边触发狂暴，宜控血同杀或留足防线。',
  },
  {
    id: 'KNOWLEDGE_DEMON_BOSS',
    name: '知识恶魔',
    act: 2,
    aliases: ['KNOWLEDGE_DEMON', 'KnowledgeDemon'],
    monsterIds: ['KNOWLEDGE_DEMON'],
    brief: '379(进阶399)血。循环「知识诅咒(前3轮各迫使二选一永久战内负面：崩溃/思绪腐化/懒惰[限每回合出3牌]/衰败)→掌掴17(18)→知识碾压8(9)×3→沉思11(13)+回30血+2(3)力」，3次诅咒后跳过诅咒继续攻防循环。长线战每轮回30血且涨力，须兼顾持续输出与防多段伤害，并针对每回合出牌受限(懒惰)保持单卡质量。',
  },
  {
    id: 'THE_INSATIABLE_BOSS',
    name: '无厌沙虫',
    act: 2,
    aliases: ['THE_INSATIABLE', 'TheInsatiable'],
    monsterIds: ['THE_INSATIABLE'],
    brief: '321/进阶341/恐惧361血。首回合「流沙化」塞6张状态牌（抽3+弃3）并上「沙坑」倒计时（层数归零时直接吞噬即死）；此后循环「狂甩8(9)×2→突进撕咬28(31)→流涎+2(3)力→狂甩8(9)×2」。本质是硬性DPS竞速战，须在倒计时结束前击杀，同时扛住31点重击与状态牌污染。',
  },
  {
    id: 'AEONGLASS_BOSS',
    name: '永世沙漏',
    act: 3,
    aliases: ['AEONGLASS', 'Aeonglass'],
    monsterIds: ['AEONGLASS'],
    brief: '512(进阶535)血，自带「凋萎存在」（玩家每打出6张牌往手牌塞1张不可打出《凋萎》：回合末在手扣3血）。循环「退潮22(26)伤+33格挡→眼部激光11(12)×2→加大力度(塞1/进阶2/恐惧3张《凋萎》并递增获得3(4)+递增力量)」。超厚血量+高频塞《凋萎》+持续涨力，惩罚高频低伤刷牌（常规小刀流极易触发《凋萎》反噬且难破33格挡），需高单卡质量、独立高倍成长（如叠毒/转换核）、手牌清洗或强劲防线。',
  },
  {
    id: 'QUEEN_BOSS',
    name: '女王',
    act: 3,
    aliases: ['QUEEN', 'TORCH_HEAD_AMALGAM', '火炬头聚合体', 'Queen'],
    monsterIds: ['QUEEN', 'TORCH_HEAD_AMALGAM'],
    brief: '女王400(进阶419)血 + 火炬头聚合体199(进阶211)血。女王施放「魂缚锁链」（每回合前3张抽到的牌被魂缚：每回合只能打出1张魂缚牌）并上虚弱/脆弱/易伤，聚合体存活时女王持续给其+1(恐惧2)力并自获20格挡；聚合体重撞26(32/恐惧37)→22(18)→8×3光束循环。聚合体死亡后女王转入激怒进攻「砍头3(4)×5→处决15(18)→激怒+2力」。须抗住魂缚出牌受限与高额多段爆发。',
  },
  {
    id: 'TEST_SUBJECT_BOSS',
    name: '实验体',
    act: 3,
    aliases: ['TEST_SUBJECT', 'TestSubject'],
    monsterIds: ['TEST_SUBJECT'],
    brief: '三阶段复活 Boss（一阶段100/进阶111血、二阶段200/进阶212血、三阶段300/进阶313血，总计600~636血），开局带「适者生存」(复活变强)与「激怒」(玩家打技能牌加2/进阶3/恐惧4力)。一阶段「噬咬20(22)→颅骨重击14(16)+易伤」；二阶段持续「多次爪击10(11)×3(恐惧4)且递增加段」；三阶段「撕碎10(11)×3→大力猛扑45→燃烧之吼(塞3/进阶5张灼伤+加2/3/恐惧6力)」，后续阶段可能附带天罚(隔回合无实体)/疼痛戳刺。极考验总伤害续航、控技能防激怒与45点防线。',
  },
];

function normBossKey(raw: string): string {
  return String(raw || '')
    .trim()
    .replace(/^(?:MONSTER|ENCOUNTER|BOSS)[.:]/iu, '')
    .replace(/(?:_BOSS|_DOMINION|_ENCOUNTER)$/iu, '')
    .replace(/[\s_-]+/gu, '')
    .toUpperCase();
}

function matchBossBrief(query: string): Sts2BossBrief | undefined {
  const key = normBossKey(query);
  if (!key) return undefined;
  return STS2_BOSS_BRIEFS.find(item =>
    normBossKey(item.id) === key
    || normBossKey(item.name) === key
    || item.aliases.some(alias => normBossKey(alias) === key),
  );
}

/** 按 Boss 遭遇 ID 或中文名匹配对应的离线精简机制卡（支持双 Boss 去重）。 */
export function resolveSts2BossBriefs(opts: {
  bossIds?: readonly string[];
  bossNames?: readonly string[];
}): { briefs: Sts2BossBrief[]; unmatchedIds: string[]; unmatchedNames: string[] } {
  const briefs: Sts2BossBrief[] = [];
  const seen = new Set<string>();
  const matchedInputs = new Set<string>();

  const tryMatch = (raw: string): boolean => {
    const found = matchBossBrief(raw);
    if (!found) return false;
    matchedInputs.add(normBossKey(raw));
    if (!seen.has(found.id)) {
      seen.add(found.id);
      briefs.push(found);
    }
    return true;
  };

  for (const id of opts.bossIds ?? []) tryMatch(id);
  for (const name of opts.bossNames ?? []) tryMatch(name);

  const unmatchedIds = (opts.bossIds ?? []).filter(id => id.trim() && !matchedInputs.has(normBossKey(id)));
  const unmatchedNames = (opts.bossNames ?? []).filter(name => name.trim() && !matchedInputs.has(normBossKey(name)));
  return { briefs, unmatchedIds, unmatchedNames };
}

/** 将 Boss 遭遇 ID/名称展开为对应怪物 ID 列表（补齐同族小队/帝皇蟹/女王等多怪组合）。 */
export function expandSts2BossMonsterIds(
  bossIds?: readonly string[],
  bossNames?: readonly string[],
): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  const push = (id: string) => {
    const upper = id.trim().toUpperCase();
    if (!upper || seen.has(upper)) return;
    seen.add(upper);
    result.push(upper);
  };
  const { briefs } = resolveSts2BossBriefs({ bossIds, bossNames });
  for (const b of briefs) {
    for (const mid of b.monsterIds) push(mid);
  }
  for (const rawId of bossIds ?? []) {
    const norm = String(rawId || '')
      .trim()
      .replace(/^(?:MONSTER|ENCOUNTER|BOSS)[.:]/iu, '')
      .replace(/(?:_BOSS|_DOMINION|_ENCOUNTER)$/iu, '')
      .toUpperCase();
    if (norm) push(norm);
  }
  return result;
}

export function formatSts2BossBriefs(briefs: readonly Sts2BossBrief[]): string[] {
  return briefs.map(b => `【${b.name}】${b.brief}`);
}
