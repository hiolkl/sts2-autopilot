/** 聊天开局与游戏启动共用人物名称和外号映射。 */
const CHARACTERS = [
  { id: 'ironclad', name: '战士', aliases: ['战士', '铁甲战士', '铁甲勇士', '勇士', '铁甲', '铁皮', '红皮', '红爹', '红哥', 'ironclad'] },
  { id: 'silent', name: '猎手', aliases: ['猎手', '静默猎手', '静默', '猎人', '盗贼', '贼', '猎宝', '贼妹', '绿皮', '绿妹', 'silent'] },
  { id: 'defect', name: '机器人', aliases: ['机器人', '故障机器人', '故障', '鸡煲', '机煲', '雞煲', '機煲', '鸡宝', '机宝', '电饭煲', '电饭锅', '蓝皮', 'defect'] },
  { id: 'necrobinder', name: '死灵', aliases: ['死灵', '死灵法师', '死灵契约师', '亡灵', '亡灵契约师', '亡灵法师', '骨妹', '骨女', '骨头', '死灵妹', 'necrobinder'] },
  { id: 'fool', name: '愚者', aliases: ['愚者', 'fool', 'the fool', '奶龙'] },
  { id: 'regent', name: '储君', aliases: ['储君', '摄政王', '领主', '摄政', '王子', 'regent'] },
  { id: 'deprived', name: '被剥夺者', aliases: ['被剥夺者', '剥夺者', 'deprived'] },
] as const;

/** 意图识别与执行共享同一份职业词表，调用方不可改写映射。 */
export function sts2CharacterCatalog(): { id: string; name: string; aliases: string[] }[] {
  return CHARACTERS.map(character => ({ ...character, aliases: [...character.aliases] }));
}

const NAMES = CHARACTERS.flatMap(character => character.aliases.map(alias => ({
  id: character.id, name: character.name, alias,
}))).sort((a, b) => b.alias.length - a.alias.length);

export function resolveSts2CharacterName(input: string): { id: string; name: string } | null {
  const name = input.trim().toLowerCase();
  const character = NAMES.find(candidate => candidate.alias === name);
  return character ? { id: character.id, name: character.name } : null;
}

/** 游戏内显示用的正式中文职业名；开局指令用的是上方简称。 */
const TITLE_BY_ID: Record<string, string> = {
  ironclad: '铁甲战士', silent: '静默猎手', defect: '故障机器人',
  necrobinder: '亡灵契约师', regent: '储君', fool: '愚者', deprived: '被剥夺者',
};

/** 把游戏返回的任意角色标识转成游戏内显示的中文职业名。 */
export function resolveSts2CharacterTitle(input: string): string {
  const text = String(input ?? '').trim();
  if (!text) return '';
  const resolved = resolveSts2CharacterName(text);
  return resolved ? TITLE_BY_ID[resolved.id] ?? text : text;
}

/** 只匹配开局人物字段的开头，后续模式、语气词及种子仍由指令解析器校验。 */
export function matchSts2CharacterName(input: string): { id: string; name: string; length: number } | null {
  const text = input.toLowerCase();
  const character = NAMES.find(candidate => text.startsWith(candidate.alias));
  return character ? { id: character.id, name: character.name, length: character.alias.length } : null;
}
