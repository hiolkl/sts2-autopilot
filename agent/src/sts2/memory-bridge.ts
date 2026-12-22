/**
 * STS2 对局事实缓存与待投递战报存储。
 */
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readTextFile } from '../compat/util.ts';
import type { RunRecapReport } from './run-recap.ts';
import type { Sts2GameState } from './types.ts';
import { getSts2Act, getSts2Character, getSts2Floor, getSts2PlayerHp } from './state-utils.ts';
import { resolveSts2CharacterTitle } from './character-names.ts';
import {
  formatSts2ActivePowersSummary,
  formatSts2DeckSummary,
  formatSts2RelicsSummary,
} from './status-formatter.ts';

export interface Sts2MemoryBridgeOptions {
  dataDir: string;
  enabled?: boolean;
  /** 写入失败的去处；不给则写 stderr。 */
  warn?: (message: string, data?: unknown) => void;
}

/** 当前局角色名；游戏只回 character/character_id 时不能退回旧默认值。 */
function currentCharacterName(state?: Sts2GameState | null): string {
  return resolveSts2CharacterTitle(getSts2Character(state));
}

export class Sts2MemoryBridge {
  private readonly dataDir: string;
  private readonly enabled: boolean;
  private readonly warn: (message: string, data?: unknown) => void;

  private readonly lastRunFile: string;
  private readonly runsDir: string;
  private readonly pendingReportsFile: string;
  private readonly userRulesFile: string;

  constructor(options: Sts2MemoryBridgeOptions) {
    this.dataDir = options.dataDir;
    this.enabled = options.enabled ?? true;
    this.warn = options.warn ?? ((message, data) => console.warn(message, data ?? ''));

    if (!existsSync(this.dataDir)) {
      mkdirSync(this.dataDir, { recursive: true });
    }

    this.lastRunFile = join(this.dataDir, 'sts2_last_run.json');
    this.runsDir = join(this.dataDir, 'sts2_runs');
    this.pendingReportsFile = join(this.dataDir, 'sts2_pending_reports.json');
    this.userRulesFile = join(this.dataDir, 'sts2_user_rules.json');
  }

  /**
   * 终局数据按 runId 各存一份，另写一份「最近一局」供提示词读取。
   * 单文件覆写会让新对局冲掉旧记录，逐局留存才不会随局数增加而丢历史。
   */
  recordRunCompletion(report: RunRecapReport): void {
    if (!this.enabled) return;

    try {
      writeFileSync(this.lastRunFile, JSON.stringify(report, null, 2), 'utf-8');
    } catch (error) {
      this.warn('杀戮尖塔2 最近一局记录写入失败', { runId: report.runId, error: String(error) });
    }
    try {
      mkdirSync(this.runsDir, { recursive: true });
      writeFileSync(join(this.runsDir, `${report.runId}.json`), JSON.stringify(report, null, 2), 'utf-8');
    } catch (error) {
      this.warn('杀戮尖塔2 逐局归档写入失败', { runId: report.runId, error: String(error) });
    }
    try {
      const pending = this.getPendingRunReports();
      if (!pending.some((item) => item.runId === report.runId)) {
        pending.push(report);
        writeFileSync(this.pendingReportsFile, JSON.stringify(pending), 'utf-8');
      }
    } catch (error) {
      this.warn('杀戮尖塔2 待投递战报写入失败', { runId: report.runId, error: String(error) });
    }
  }

  /** 逐局归档的 runId 列表，最近的在前；没有归档时为空。 */
  listArchivedRunIds(): number[] {
    try {
      if (!existsSync(this.runsDir)) return [];
      return readdirSync(this.runsDir)
        .map((name) => /^(\d+)\.json$/u.exec(name)?.[1])
        .filter((id): id is string => Boolean(id))
        .map(Number)
        .filter((id) => Number.isSafeInteger(id))
        .sort((a, b) => b - a);
    } catch {
      return [];
    }
  }

  /** 读取单局本地归档 JSON；不存在或损坏时返回 null。 */
  readArchivedRun(runId: number): RunRecapReport | null {
    if (!Number.isSafeInteger(runId)) return null;
    const file = join(this.runsDir, `${runId}.json`);
    if (!existsSync(file)) return null;
    try {
      const parsed = JSON.parse(readTextFile(file)) as RunRecapReport;
      return parsed && Number.isSafeInteger(parsed.runId) ? parsed : null;
    } catch {
      return null;
    }
  }

  /** 按时间倒序筛选本地逐局归档（sts2_runs/*.json）。 */
  findArchivedRuns(filter?: {
    character?: string;
    seed?: string;
    runId?: number;
    runMode?: 'dread' | 'standard';
    limit?: number;
  }): RunRecapReport[] {
    const limit = Math.max(1, Math.min(20, Math.floor(filter?.limit ?? 5)));
    if (filter?.runId !== undefined) {
      const single = this.readArchivedRun(filter.runId);
      return single ? [single] : [];
    }
    const rawChar = filter?.character?.trim() ?? '';
    const normChar = rawChar ? resolveSts2CharacterTitle(rawChar) : '';
    const seedNeedle = filter?.seed?.trim().toUpperCase() ?? '';
    const modeFilter = filter?.runMode;
    const results: RunRecapReport[] = [];
    for (const runId of this.listArchivedRunIds()) {
      const report = this.readArchivedRun(runId);
      if (!report) continue;
      if (seedNeedle && String(report.seed ?? '').trim().toUpperCase() !== seedNeedle) continue;
      if (modeFilter && report.runMode !== modeFilter) continue;
      if (rawChar) {
        const reportChar = resolveSts2CharacterTitle(report.character ?? '');
        const matchExact = reportChar === normChar;
        const matchFuzzy = reportChar.includes(rawChar) || (report.character ?? '').toLowerCase().includes(rawChar.toLowerCase());
        if (!matchExact && !matchFuzzy) continue;
      }
      results.push(report);
      if (results.length >= limit) break;
    }
    return results;
  }

  getPendingRunReports(): RunRecapReport[] {
    try {
      if (!existsSync(this.pendingReportsFile)) return [];
      const parsed = JSON.parse(readTextFile(this.pendingReportsFile));
      return Array.isArray(parsed) ? parsed.filter((item) => Number.isSafeInteger(item?.runId)) : [];
    } catch {
      return [];
    }
  }

  markRunSynced(runId: number): void {
    const pending = this.getPendingRunReports().filter((item) => item.runId !== runId);
    writeFileSync(this.pendingReportsFile, JSON.stringify(pending), 'utf-8');
  }

  /** 获取最近一局游戏的事实摘要。 */
  getLastRunSummary(): string | null {
    if (!existsSync(this.lastRunFile)) return null;
    try {
      const raw = readTextFile(this.lastRunFile);
      const r = JSON.parse(raw) as RunRecapReport;

      const outcomeDesc =
        r.outcome === 'victory'
          ? '获胜。'
          : `在第 ${r.act} 幕第 ${r.floor} 层落败${r.killer ? `，对手是『${r.killer}』` : ''}。`;

      const modeText =
        r.runMode === 'dread'
          ? '恐惧模式'
          : r.runMode === 'blitz'
            ? '极速模式'
            : `进阶 ${r.ascension}`;
      return `最近一局已结算的《杀戮尖塔2》对局：使用 ${r.character}（${modeText}），${outcomeDesc} 卡组记录包括 ${r.deckSummary.slice(0, 4).join('、') || '未记录'}，遗物记录包括 ${r.relics.slice(0, 3).join('、') || '未记录'}。`;
    } catch {
      return null;
    }
  }

  /** 为 Cortico 的 envPromptVars() 生成动态上下文变量。 */
  formatPromptVars(currentState?: Sts2GameState | null): Record<string, string> {
    const vars: Record<string, string> = {};

    const lastRunText = this.getLastRunSummary() || '你最近暂无已结算的《杀戮尖塔2》对局。';
    vars['sts2.last_run_memory'] = lastRunText;

    if (!currentState || currentState.state_type === 'unknown') {
      vars['sts2.status'] = '实时状态暂不可用';
      vars['sts2.player'] = '当前对局状态未知';
      vars['sts2.context'] = '没有读取到可信的实时游戏状态。';
      return vars;
    }

    if (currentState.state_type === 'menu') {
      vars['sts2.status'] = '空闲中 / 主菜单';
      vars['sts2.player'] = '无正在进行的对局';
      vars['sts2.context'] = '当前未处于任何爬塔战斗或房间中。';
      return vars;
    }

    if (currentState.state_type === 'game_over' || currentState.state_type === 'victory' || currentState.state_type === 'win') {
      vars['sts2.status'] = '本局已结束';
      vars['sts2.player'] = currentState.player
        ? `${currentCharacterName(currentState) || '未知角色'} | ${getSts2PlayerHp(currentState.player)}/${currentState.player.max_hp} HP | ${currentState.player.gold} G`
        : '已结束的对局';
      vars['sts2.context'] = '当前牌局已经结束，不是进行中的对局。';
      return vars;
    }

    const st = currentState.state_type;
    const p = currentState.player;
    const act = getSts2Act(currentState);
    const floor = getSts2Floor(currentState);

    let statusLabel = `${st} (第 ${act} 幕 · 第 ${floor} 层)`;
    if (st === 'monster' || st === 'elite' || st === 'boss' || st === 'combat') {
      statusLabel = `交战中 (第 ${act} 幕 · 第 ${floor} 层)`;
    } else if (st === 'map') {
      statusLabel = `挑选路线 (第 ${act} 幕 · 第 ${floor} 层)`;
    } else if (st === 'shop') {
      statusLabel = `地精商店 (第 ${act} 幕 · 第 ${floor} 层)`;
    } else if (st === 'rest_site') {
      statusLabel = `营地篝火 (第 ${act} 幕 · 第 ${floor} 层)`;
    }
    vars['sts2.status'] = statusLabel;

    if (p) {
      const maxHp = p.max_hp > 0 ? p.max_hp : 1;
      const hp = getSts2PlayerHp(p);
      const pct = Math.round((hp / maxHp) * 100);
      vars['sts2.player'] = `${currentCharacterName(currentState) || '未知角色'} | ${hp}/${p.max_hp} HP (${pct}%) | ${p.gold} G`;
    } else {
      vars['sts2.player'] = '状态读取中';
    }

    const contextParts: string[] = [];
    if (currentState.battle) {
      const enemies = (currentState.battle.enemies ?? []).filter((e) => e.hp > 0);
      contextParts.push(`正在与 ${enemies.map((e) => e.name).join('、')} 战斗中。`);
      const activePowers = formatSts2ActivePowersSummary(p);
      if (activePowers) {
        contextParts.push(`自身状态：${activePowers}。`);
      }
    } else {
      contextParts.push(`正在探索第 ${act} 幕第 ${floor} 层。`);
    }

    const relicsText = formatSts2RelicsSummary(p?.relics, 220);
    if (relicsText) {
      contextParts.push(`遗物：${relicsText}。`);
    }
    const deckText = formatSts2DeckSummary(p?.deck, 320);
    if (deckText && p?.deck) {
      contextParts.push(`当前卡组（${p.deck.length}张）：${deckText}。`);
    }
    vars['sts2.context'] = contextParts.join(' ');

    return vars;
  }

  /** 保存玩家在聊天中教授的游戏规则，反哺评估系统。 */
  appendUserStrategyRule(ruleText: string): void {
    const rules = this.getUserStrategyRules();
    rules.push(ruleText.trim());
    try {
      writeFileSync(this.userRulesFile, JSON.stringify(rules, null, 2), 'utf-8');
    } catch {
      // 容错
    }
  }

  /** 获取所有玩家教授的策略规则。 */
  getUserStrategyRules(): string[] {
    if (!existsSync(this.userRulesFile)) return [];
    try {
      const raw = readTextFile(this.userRulesFile);
      return JSON.parse(raw) as string[];
    } catch {
      return [];
    }
  }
}
