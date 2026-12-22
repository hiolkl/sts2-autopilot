/**
 * game_brain.log 保存可读记录，cortico_run_events.jsonl 保存按局筛选的结构化事件。
 */
import { existsSync, mkdirSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { nowIso, readTextFile } from '../compat/util.ts';
import type { RunRecapReport } from './run-recap.ts';

export interface BrainRunContext {
  runId: number;
  act: number;
  character?: string;
}

export type BrainCategory = 'AGENT' | 'GAME' | 'SYSTEM' | 'ERROR' | 'DEBUG';
export type BrainScene =
  | 'COMBAT'
  | 'SHOP'
  | 'REST'
  | 'CAMPFIRE'
  | 'EVENT'
  | 'ROUTE'
  | 'CARD_REWARD'
  | 'REMOVE'
  | 'UPGRADE'
  | 'POTION'
  | 'RELIC'
  | 'VICTORY'
  | 'GAME_OVER';

const logLabels: Record<string, string> = {
  GAME: '游戏', SYSTEM: '系统', ERROR: '错误', DEBUG: '调试', COMBAT: '战斗', SHOP: '商店',
  REST: '休息', CAMPFIRE: '营地', EVENT: '事件', ROUTE: '路线', CARD_REWARD: '卡牌奖励',
  REMOVE: '删牌', UPGRADE: '强化', POTION: '药水', RELIC: '遗物', VICTORY: '通关',
  GAME_OVER: '战败', SIMULATION: '推演', REFLEXION: '复盘', DECISION: '决策',
  ADVISOR: '参考分析', REWARD: '奖励', ACTION: '操作',
};

export class Sts2BrainLogger {
  private readonly targetDirs: string[];
  private context?: BrainRunContext;
  private readonly eventIds = new Set<string>();
  private loadedEventIds = false;

  constructor(customDirs?: string[], private readonly timezone = 'Asia/Shanghai') {
    this.targetDirs = customDirs ?? [join(process.cwd(), 'data')];
  }

  getPrimaryDir(): string {
    return this.targetDirs[0];
  }

  setRunContext(context: BrainRunContext): void {
    this.context = context;
  }

  clearRunContext(): void {
    this.context = undefined;
  }

  logRunOwnership(context: BrainRunContext): void {
    this.appendEvent('run_ownership',context,{control_source:'agent'});
  }

  logRunSummary(report: RunRecapReport): void {
    this.appendEvent('run_summary', { runId: report.runId, act: report.act, character: report.character }, {
      outcome: report.outcome, character: report.character, act_reached: report.act, floor_reached: report.floor,
      control_source: report.controlSource,
    });
  }

  /** 可读日志使用中文标签；结构化事件保留category、scene原值供筛选和复盘。 */
  logBrain(
    category: BrainCategory,
    floor: number | string,
    scene: BrainScene | string,
    message: string,
    metadata?: { context?: BrainRunContext; details?: Record<string, unknown>; eventId?: string },
  ): void {
    if (metadata?.eventId) {
      if (!this.loadedEventIds) {
        for (const dir of this.targetDirs) {
          try {
            for (const line of readTextFile(join(dir, 'cortico_run_events.jsonl')).split('\n')) {
              try { const entry = JSON.parse(line); if (typeof entry.data?.eventId === 'string') this.eventIds.add(entry.data.eventId); } catch { /* 跳过破损行。 */ }
            }
          } catch { /* 首次运行没有结构化日志。 */ }
        }
        this.loadedEventIds = true;
      }
      if (this.eventIds.has(metadata.eventId)) return;
    }
    const at = nowIso(this.timezone);
    const context = metadata?.context ?? this.context;
    const cleanMsg = message.replace(/\s*[\r\n]+\s*/g, ' ').trim();
    const run = context ? `[对局 cortico:${context.runId}]` : '';
    const line = `[${at.slice(5, 10)} ${at.slice(11, 19)}] [${logLabels[category] || category}]${run}[第${floor}层][${logLabels[scene] || scene}] ${cleanMsg}\n`;

    for (const dir of this.targetDirs) {
      try {
        if (!existsSync(dir)) {
          mkdirSync(dir, { recursive: true });
        }
        const file = join(dir, 'game_brain.log');
        appendFileSync(file, line, 'utf-8');
      } catch {
        // 容错
      }
    }
    if (context) {
      const stored = this.appendEvent('brain', context, {
        ...metadata?.details, eventId: metadata?.eventId, category, scene, floor, text: cleanMsg, act: context.act, character: context.character,
      }, at);
      if (stored && metadata?.eventId) this.eventIds.add(metadata.eventId);
    }
  }

  private appendEvent(type: string, context: BrainRunContext, data: Record<string, unknown>, at = nowIso(this.timezone)): boolean {
    const line = JSON.stringify({ t: at, run: context.runId, type, data }) + '\n';
    let stored = false;
    for (const dir of this.targetDirs) {
      try {
        mkdirSync(dir, { recursive: true });
        appendFileSync(join(dir, 'cortico_run_events.jsonl'), line, 'utf8');
        stored = true;
      } catch { /* 日志失败不阻断游戏动作。 */ }
    }
    return stored;
  }
}
