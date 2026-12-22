/**
 * 独立模式占位：外置 Neighbor 战报桥接已剥离，仅保留本地学习引用类型。
 */
export interface Sts2RunReview {
  reviewed: boolean;
  strategyCount: number;
  lessons: Array<{
    experienceId: string;
    decisionId: string;
    lesson: string;
    entities: string[];
    reflection?: {
      kind: 'card_impression' | 'strategy' | 'mechanism';
      observation: string;
      interpretation: string;
      nextCheck: string;
    };
  }>;
}
