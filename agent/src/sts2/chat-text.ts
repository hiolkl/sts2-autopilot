/**
 * 独立模式精简实现：节点类型中文名映射（原文件混含聊天播报逻辑，已剥离）。
 */
export function localizeSts2Node(type: string): string {
  const names: Record<string, string> = {
    monster: '战斗',
    elite: '精英',
    boss: '首领',
    restsite: '营地',
    rest: '营地',
    shop: '商店',
    treasure: '宝箱',
    event: '事件',
    unknown: '问号',
    ancient: '先古之民',
  };
  return names[type.toLowerCase().replace(/_/gu, '')] ?? type;
}
