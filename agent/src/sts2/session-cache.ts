/**
 * STS2 局外决策同幕有界多轮会话账本。
 * 按对局会话、幕数、端点/模型范围与系统前缀哈希切分；达到 maxTurns 后自动清空重开。
 * 仅提交校验通过的最终 (user, assistant) 回合，避免查证/修复/失败输出污染后续前缀。
 */
import { createHash } from 'node:crypto';
import type { Sts2LlmSessionCacheConfig } from './config.ts';
import type { Sts2PromptMessage } from './local-model.ts';

export const DEFAULT_STS2_SESSION_CACHE_MAX_TURNS = 12;
export const DEFAULT_STS2_SESSION_CACHE_MAX_HISTORY_CHARS = 80_000;
const MAX_STS2_SESSION_CACHE_ENTRIES = 8;

export interface Sts2SessionCachePrepareResult {
  key: string;
  revision: number;
  messages: Sts2PromptMessage[];
  /** 本次请求在当前会话中的轮次（从 1 开始）。 */
  turn: number;
  /** 本次是否新建或重置了会话。 */
  resetReason: 'initial' | 'max_turns' | 'max_chars' | null;
}

interface SessionEntry {
  systemHash: string;
  history: Sts2PromptMessage[];
  turns: number;
  revision: number;
  updatedAt: number;
}

function hashText(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

export function normalizeSts2SessionMaxTurns(value?: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_STS2_SESSION_CACHE_MAX_TURNS;
  }
  return Math.min(64, Math.max(1, Math.floor(value)));
}

export function buildSts2SessionCacheKey(input: {
  scope?: string;
  runSessionId?: string;
  runId?: number;
  act?: number;
  systemInstructions: string;
}): string | null {
  const runKey = input.runSessionId?.trim() || (typeof input.runId === 'number' ? `run:${input.runId}` : '');
  if (!runKey) return null;
  const actKey = typeof input.act === 'number' && Number.isFinite(input.act) ? String(input.act) : 'unknown';
  const scope = input.scope?.trim() || 'default';
  return `${scope}|${runKey}|act:${actKey}|sys:${hashText(input.systemInstructions)}`;
}

export class Sts2SessionCache {
  private readonly entries = new Map<string, SessionEntry>();

  prepare(input: {
    key: string;
    systemInstructions: string;
    userContent: string;
    maxTurns?: number;
    maxHistoryChars?: number;
  }): Sts2SessionCachePrepareResult {
    const maxTurns = normalizeSts2SessionMaxTurns(input.maxTurns);
    const maxHistoryChars = typeof input.maxHistoryChars === 'number' && Number.isFinite(input.maxHistoryChars)
      ? Math.max(1, Math.floor(input.maxHistoryChars))
      : DEFAULT_STS2_SESSION_CACHE_MAX_HISTORY_CHARS;
    const systemHash = hashText(input.systemInstructions);
    const existing = this.entries.get(input.key);
    let resetReason: 'initial' | 'max_turns' | 'max_chars' | null = null;
    let entry: SessionEntry;

    if (!existing || existing.systemHash !== systemHash) {
      resetReason = 'initial';
      entry = {
        systemHash,
        history: [],
        turns: 0,
        revision: (existing?.revision ?? 0) + 1,
        updatedAt: Date.now(),
      };
      this.entries.set(input.key, entry);
      this.prune();
    } else if (existing.turns >= maxTurns) {
      resetReason = 'max_turns';
      entry = {
        systemHash,
        history: [],
        turns: 0,
        revision: existing.revision + 1,
        updatedAt: Date.now(),
      };
      this.entries.set(input.key, entry);
    } else if (
      existing.turns > 0
      && existing.history.reduce((sum, msg) => sum + msg.content.length, 0) + input.userContent.length > maxHistoryChars
    ) {
      resetReason = 'max_chars';
      entry = {
        systemHash,
        history: [],
        turns: 0,
        revision: existing.revision + 1,
        updatedAt: Date.now(),
      };
      this.entries.set(input.key, entry);
    } else {
      existing.updatedAt = Date.now();
      entry = existing;
    }

    const messages: Sts2PromptMessage[] = [
      { role: 'system', content: input.systemInstructions },
      ...entry.history,
      { role: 'user', content: input.userContent },
    ];
    return {
      key: input.key,
      revision: entry.revision,
      messages,
      turn: entry.turns + 1,
      resetReason,
    };
  }

  /** 仅当 revision 仍匹配当前会话时追加一对 (user, assistant)，防止迟到/并发回复污染。 */
  commit(key: string, revision: number, userContent: string, assistantContent: string): boolean {
    const entry = this.entries.get(key);
    if (!entry || entry.revision !== revision) return false;
    entry.history.push(
      { role: 'user', content: userContent },
      { role: 'assistant', content: assistantContent },
    );
    entry.turns += 1;
    entry.revision += 1;
    entry.updatedAt = Date.now();
    return true;
  }

  reset(key?: string): void {
    if (key === undefined) {
      this.entries.clear();
      return;
    }
    this.entries.delete(key);
  }

  private prune(): void {
    while (this.entries.size > MAX_STS2_SESSION_CACHE_ENTRIES) {
      let oldestKey: string | undefined;
      let oldestAt = Infinity;
      for (const [key, entry] of this.entries) {
        if (entry.updatedAt < oldestAt) {
          oldestAt = entry.updatedAt;
          oldestKey = key;
        }
      }
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
    }
  }
}

export const defaultSts2SessionCache = new Sts2SessionCache();

export function resolveSts2SessionCacheConfig(
  cfg?: Sts2LlmSessionCacheConfig,
): { enabled: boolean; maxTurns: number } {
  return {
    enabled: cfg?.enabled === true,
    maxTurns: normalizeSts2SessionMaxTurns(cfg?.maxTurns),
  };
}
