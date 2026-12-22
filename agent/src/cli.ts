/**
 * STS2 Autopilot 独立启动入口（无头 CLI）。
 *
 * 读取根目录 .env（或当前环境变量），支持：
 *   --status    探测游戏端 Mod HTTP API 与配置状态
 *   --play      启动本地无头自主游玩主循环（Sts2AgentLoop + Sts2LocalStore + chooseSts2OptionLocally）
 *   --takeover  配合 --play 使用，启动时立即接管当前进行中的单机对局
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Sts2AgentLoop } from './sts2/agent-loop.ts';
import { Sts2BrainLogger } from './sts2/brain-log.ts';
import { Sts2Chronicle } from './sts2/chronicle.ts';
import { Sts2Client } from './sts2/client.ts';
import { STS2_DEFAULTS } from './sts2/config.ts';
import { chooseSts2OptionLocally } from './sts2/local-decision.ts';
import { Sts2LocalKnowledge } from './sts2/local-knowledge.ts';
import { createSts2PromptCompleter } from './sts2/local-model.ts';
import { Sts2LocalStore } from './sts2/local-store.ts';

function loadDotEnv(filePath: string): void {
  if (!existsSync(filePath)) return;
  const content = readFileSync(filePath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim();
    if (key && process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

function readArgNumber(name: string, fallback: number): number {
  const idx = process.argv.indexOf(name);
  if (idx < 0 || idx + 1 >= process.argv.length) return fallback;
  const parsed = Number(process.argv[idx + 1]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function readEnvBool(name: string, fallback: boolean): boolean {
  const raw = process.env[name]?.trim().toLowerCase();
  if (!raw) return fallback;
  if (['1', 'true', 'yes', 'on'].includes(raw)) return true;
  if (['0', 'false', 'no', 'off'].includes(raw)) return false;
  return fallback;
}

function readEnvNumber(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function printUsage(): void {
  console.log('\n用法:');
  console.log('  npm run start -- --status              检查游戏端 Mod 连接与当前状态');
  console.log('  npm run start -- --play                启动自主游玩主循环（需配置 LLM）');
  console.log('  npm run start -- --play --takeover     立即接管当前进行中的单机对局');
  console.log('\n可选参数: --poll-ms <ms>  --action-delay-ms <ms>');
}

async function main(): Promise<void> {
  loadDotEnv(resolve(process.cwd(), '../.env'));
  loadDotEnv(resolve(process.cwd(), '.env'));

  const apiBase = process.env.STS2_API_BASE || STS2_DEFAULTS.apiBase;
  const dataDir = resolve(process.env.STS2_DATA_DIR || './data');
  const knowledgeDir = resolve(process.env.STS2_KNOWLEDGE_DIR || './data/knowledge/sts2');
  const llmBaseUrl = process.env.STS2_LLM_BASE_URL?.trim() || '';
  const llmApiKey = process.env.STS2_LLM_API_KEY?.trim() || '';
  const llmModel = process.env.STS2_LLM_MODEL?.trim() || '';
  const llmThinkingModeRaw = process.env.STS2_LLM_THINKING_MODE?.trim() || '';
  const llmThinkingMode = ['enabled', 'disabled', 'reasoning_effort_only', 'off'].includes(llmThinkingModeRaw)
    ? (llmThinkingModeRaw as 'enabled' | 'disabled' | 'reasoning_effort_only' | 'off')
    : undefined;
  const llmTemperature = readEnvNumber('STS2_LLM_TEMPERATURE', 0.2);
  const llmMaxTokens = readEnvNumber('STS2_LLM_MAX_TOKENS', 0);
  const llmResponseFormatJson = readEnvBool('STS2_LLM_RESPONSE_FORMAT_JSON', false);
  const llmConnectTimeoutMs = readEnvNumber('STS2_LLM_CONNECT_TIMEOUT_MS', 10_000);
  const llmRequestTimeoutMs = readEnvNumber('STS2_LLM_REQUEST_TIMEOUT_MS', 180_000);
  const sessionCacheEnabled = readEnvBool('STS2_SESSION_CACHE_ENABLED', true);
  const sessionCacheMaxTurns = Math.max(1, Math.floor(readEnvNumber('STS2_SESSION_CACHE_MAX_TURNS', 4)));
  const llmConfigured = Boolean(llmBaseUrl && llmModel);
  const pollIntervalMs = readArgNumber('--poll-ms', STS2_DEFAULTS.pollIntervalMs);
  const actionDelayMs = readArgNumber('--action-delay-ms', STS2_DEFAULTS.actionDelayMs);

  console.log('=== STS2 Autopilot (Standalone) ===');
  console.log(`Mod API Base  : ${apiBase}`);
  console.log(`Data Dir      : ${dataDir}`);
  console.log(`Knowledge Dir : ${knowledgeDir}`);
  console.log(`LLM Configured: ${llmConfigured ? `${llmModel} (${llmBaseUrl})` : 'no'}`);
  console.log(`Session Cache : ${sessionCacheEnabled ? `enabled (maxTurns=${sessionCacheMaxTurns})` : 'disabled'}`);
  console.log(`Backends      : data=${STS2_DEFAULTS.dataBackend}, decision=${STS2_DEFAULTS.decisionBackend}`);

  const client = new Sts2Client(apiBase);

  if (process.argv.includes('--status')) {
    const state = await client.getState();
    if (!state) {
      console.log('Mod Connection: OFFLINE (无法连接游戏端 Mod HTTP API 或游戏未启动)');
      return;
    }
    console.log('Mod Connection: OK');
    console.log('Current Screen:', (state as { screen?: unknown })?.screen ?? 'unknown');
    console.log('Run Session   :', (state as { run_session_id?: unknown })?.run_session_id ?? 'none');
    return;
  }

  if (!process.argv.includes('--play')) {
    printUsage();
    return;
  }

  if (!llmConfigured) {
    console.error('错误: --play 模式需要配置 STS2_LLM_BASE_URL 与 STS2_LLM_MODEL（见 .env.example）。');
    process.exit(1);
  }

  const completer = createSts2PromptCompleter({
    llm: {
      baseURL: llmBaseUrl,
      apiKey: llmApiKey,
      model: llmModel,
      ...(llmThinkingMode ? { thinkingMode: llmThinkingMode } : {}),
      temperature: llmTemperature,
      maxTokens: llmMaxTokens,
      responseFormatJson: llmResponseFormatJson,
      connectTimeoutMs: llmConnectTimeoutMs,
      requestTimeoutMs: llmRequestTimeoutMs,
      sessionCache: {
        enabled: sessionCacheEnabled,
        maxTurns: sessionCacheMaxTurns,
      },
    },
  });
  if (!completer) {
    console.error('错误: 无法初始化 LLM completer，请检查 STS2_LLM_BASE_URL。');
    process.exit(1);
  }

  mkdirSync(dataDir, { recursive: true });
  mkdirSync(knowledgeDir, { recursive: true });

  const chronicle = new Sts2Chronicle(dataDir);
  const agentId = Math.max(1, Math.floor(readEnvNumber('STS2_AGENT_ID', 1)));
  const store = new Sts2LocalStore({ dataDir, characterId: agentId });
  const knowledge = new Sts2LocalKnowledge({
    knowledgeDir,
    verifyGameVersion: false,
  });
  const baseBrainLogger = new Sts2BrainLogger([dataDir]);
  const brainLogger = Object.assign(Object.create(baseBrainLogger), {
    logBrain(category: string, floor: number | string, scene: string, message: string, options?: unknown) {
      const ts = new Date().toLocaleTimeString('zh-CN', { hour12: false });
      if (category === 'ERROR' || category === 'WARN') {
        console.error(`[${ts}] [${category}] F${floor} ${scene}: ${message}`);
      } else {
        console.log(`[${ts}] [${category}] F${floor} ${scene}: ${message}`);
      }
      baseBrainLogger.logBrain(category as any, floor, scene, message, options as any);
    },
    logRunSummary(report: any) {
      console.log(`[RUN END] ${report.outcome} A${report.act} F${report.floor}`);
      baseBrainLogger.logRunSummary(report);
    },
  }) as Sts2BrainLogger;

  const loop = new Sts2AgentLoop(client, chronicle, {
    autoPlay: true,
    strategyMode: 'auto',
    pollIntervalMs,
    actionDelayMs,
    routePreference: STS2_DEFAULTS.routePreference,
    simulation: STS2_DEFAULTS.simulation,
    brainLogger,
    onChooseOption: async (decision, state, candidates, simulation, advisor, routeContext, signal, decisionId, extra) => {
      try {
        const result = await chooseSts2OptionLocally(
          {
            decision,
            state,
            candidates,
            simulation,
            advisor,
            routeContext,
            decisionId,
            pendingPotions: extra?.pendingPotions,
            signal,
          },
          {
            store,
            knowledge,
            completer,
            sessionScope: `${llmBaseUrl}|${llmModel}`,
            sessionCache: {
              enabled: sessionCacheEnabled,
              maxTurns: sessionCacheMaxTurns,
            },
          },
        );
        if (!result || result.status !== 'ok' || !result.choice) {
          if (result?.validation_error) {
            console.warn(`[decision] ${decision} 校验未通过: ${result.validation_error}`);
          }
          return null;
        }
        return {
          index: result.choice.index,
          ...(result.choice.indices ? { indices: result.choice.indices } : {}),
          reason: result.choice.reason,
          ...(result.choice.follow_up !== undefined ? { follow_up: result.choice.follow_up } : {}),
          ...(result.choice.keep_potions !== undefined ? { keep_potions: result.choice.keep_potions } : {}),
          ...(result.choice.potion_replacements ? { potion_replacements: result.choice.potion_replacements } : {}),
          ...(result.choice.playbook ? { playbook: result.choice.playbook } : {}),
          ...(result.choice.broadcast ? { broadcast: result.choice.broadcast } : {}),
          ...(result.appliedLearning ? { appliedLearning: result.appliedLearning } : {}),
        };
      } catch (err) {
        console.error(`[decision] ${decision} 异常:`, err instanceof Error ? err.stack || err.message : String(err));
        throw err;
      }
    },
  });

  loop.onDecisionRecorded = (record) => {
    try {
      store.recordDecision({
        decisionId: record.decisionId,
        runId: record.runId,
        decision: record.decision,
        act: record.act,
        floor: record.floor,
        state: record.state as unknown as Record<string, unknown>,
        candidates: record.candidates.map((c) => ({ index: c.index, label: c.label })),
        selectedIndex: record.selectedIndex,
        reason: record.reason,
        decisionSource: record.decisionSource,
        executed: record.executed,
        receipt: { status: record.receipt.status, success: record.receipt.success },
      });
      console.log(
        `[A${record.act} F${record.floor}] ${record.decision} -> #${record.selectedIndex} (${record.executed ? 'ok' : 'skipped'}) ${record.reason.slice(0, 120)}`,
      );
      return true;
    } catch (err) {
      console.warn('[store] 记录决策失败:', err instanceof Error ? err.message : String(err));
      return false;
    }
  };

  if (process.argv.includes('--takeover')) {
    const state = await client.getState();
    if (!state) {
      console.error('错误: --takeover 无法读取当前游戏状态，请确认游戏与 Mod 已启动。');
      process.exit(1);
    }
    loop.authorizeRun(state);
    console.log(`已授权接管当前对局: ${(state as { run_session_id?: unknown })?.run_session_id ?? 'unknown'}`);
  }

  const shutdown = (sig: string) => {
    console.log(`\n收到 ${sig}，正在停止自主游玩循环...`);
    loop.stop();
    try {
      store.close?.();
    } catch {
      // 忽略关闭时的次要异常
    }
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  loop.start();
  console.log('自主游玩循环已启动（按 Ctrl+C 停止）。');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
