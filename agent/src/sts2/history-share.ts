/**
 * 独立模式占位：历史分享功能已剥离，仅保留本地存储引用类型。
 */
export interface Sts2HistoryEntry {
  history_id: string;
  seed: string;
  completed_at: number;
  win: boolean;
  ascension: number;
  players: Array<{ character: string; name: string; deck_count: number }>;
}
