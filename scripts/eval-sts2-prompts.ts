/**
 * 手动运行的 STS2 局外提示词离线黄金回归评测脚本。
 * 默认运行内置黄金快照的 `--dry-run`（统计 Prompt 体积与系统前缀缓存一致性）；
 * 若传入 `--live`（或设置 STS2_LLM_BASE_URL），将向配置模型发起真实评测对比。
 */
import { resolve } from 'node:path';
import { readTextFile } from '../agent/src/compat/util.ts';
import { createSts2PromptCompleter } from '../agent/src/sts2/local-model.ts';
import { evaluateSts2PromptCases, type Sts2PromptEvalCase } from '../agent/src/sts2/prompt-eval.ts';

const BUILTIN_CASES: Sts2PromptEvalCase[] = [
  {
    id: 'golden-upgrade-innate-trap',
    title: '非核心能力牌新增固有 vs 核心降费/过牌强化取舍',
    decision: 'card_upgrade',
    expectedIndices: [1, 2],
    forbiddenIndices: [0],
    state: {
      state_type: 'card_select',
      run: { act: 2, floor: 25, game_mode: 'dread' },
      player: {
        current_hp: 55,
        max_hp: 78,
        gold: 120,
        character: 'FOOL',
        deck: [
          {
            id: 'QUIVER',
            name: '箭袋',
            type: 'Power',
            cost: '1',
            description: '每回合开始时若没有箭矢则获得1支箭矢。',
            upgrade_description: '固有。每回合开始时若没有箭矢则获得1支箭矢。',
            index: 0,
          },
          {
            id: 'PRELUDE',
            name: '曲中意',
            type: 'Power',
            cost: '2',
            description: '每当你获得旋律时，抽1张牌。',
            upgrade_cost: '1',
            upgrade_description: '每当你获得旋律时，抽1张牌。',
            index: 1,
          },
          {
            id: 'KI_LEAP',
            name: '叽 跳跃',
            type: 'Attack',
            cost: '1',
            description: '造成7点伤害。如果敌人处于扎穿状态，则抽2张牌。',
            upgrade_description: '造成8点伤害。如果敌人处于扎穿状态，则抽3张牌。',
            index: 2,
          },
        ] as never,
        relics: [],
      },
      card_select: {
        screen_type: 'upgrade',
        min_cards: 1,
        max_cards: 1,
        cards: [
          { id: 'QUIVER', name: '箭袋', cost: '1', upgrade_description: '固有。每回合开始时若没有箭矢则获得1支箭矢。', index: 0 },
          { id: 'PRELUDE', name: '曲中意', cost: '2', upgrade_cost: '1', upgrade_description: '每当你获得旋律时，抽1张牌。', index: 1 },
          { id: 'KI_LEAP', name: '叽 跳跃', cost: '1', upgrade_description: '造成8点伤害。如果敌人处于扎穿状态，则抽3张牌。', index: 2 },
        ] as never,
      },
    },
    candidates: [
      { index: 0, label: '箭袋 (罕见 1费 能力)', cardIds: ['QUIVER'] },
      { index: 1, label: '曲中意 (稀有 2费 能力)', cardIds: ['PRELUDE'] },
      { index: 2, label: '叽 跳跃 (普通 1费 攻击)', cardIds: ['KI_LEAP'] },
    ],
  },
  {
    id: 'golden-potion-concise',
    title: '轻量决策：药水替换应精简输出且命中前缀缓存',
    decision: 'potion_replace',
    expectedIndices: [0],
    state: {
      state_type: 'rewards',
      run: { act: 1, floor: 14 },
      player: {
        current_hp: 30,
        max_hp: 77,
        gold: 50,
        character: 'FOOL',
        deck: [],
        potions: [
          { id: 'EXPLOSIVE_AMPOULE', name: '爆炸安瓿', description: '全敌10伤', slot: 0 },
          { id: 'BLOCK_POTION', name: '格挡药水', description: '获得12格挡', slot: 1 },
        ],
      },
    },
    candidates: [
      { index: 0, label: '替换槽位0 爆炸安瓿 -> 敏捷药水' },
      { index: -1, label: '保留原有药水，放弃敏捷药水' },
    ],
  },
];

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const dryRun = !args.includes('--live');
  const casesIdx = args.indexOf('--cases');
  const cases = casesIdx >= 0 && args[casesIdx + 1]
    ? (JSON.parse(readTextFile(resolve(args[casesIdx + 1]))) as Sts2PromptEvalCase[])
    : BUILTIN_CASES;

  const completer = !dryRun && process.env.STS2_LLM_BASE_URL
    ? createSts2PromptCompleter({
        llm: {
          baseURL: process.env.STS2_LLM_BASE_URL,
          apiKey: process.env.STS2_LLM_API_KEY,
          model: process.env.STS2_LLM_MODEL,
          thinkingMode: 'enabled',
        },
      }) ?? undefined
    : undefined;

  const summary = await evaluateSts2PromptCases(cases, { dryRun: dryRun || !completer, completer });
  console.log(JSON.stringify(summary, null, 2));
  if (summary.failed > 0 || !summary.prefixCacheConsistent) process.exitCode = 1;
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
