/** 本机模拟器按需启动；仅关闭本对象创建的进程。 */
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { STS2_SIM_LAUNCHER_DEFAULTS, type Sts2SimulationConfig } from './config.ts';

type LaunchProcess = (file: string, args: string[], options: SpawnOptions) => ChildProcess;
export interface Sts2SimReadiness {
  status: 'ready' | 'started' | 'disabled' | 'unavailable';
  reason?: string;
}

export class Sts2SimService {
  private child: ChildProcess | null = null;
  private inFlight: Promise<Sts2SimReadiness> | null = null;
  private startup: AbortController | null = null;
  constructor(private readonly dataDir: string, private readonly launch: LaunchProcess = spawn) {}

  ensureReady(config: Sts2SimulationConfig): Promise<Sts2SimReadiness> {
    if (this.inFlight) return this.inFlight;
    const abort = new AbortController();
    this.startup = abort;
    this.inFlight = this.start(config, abort.signal).catch(error => ({ status: 'unavailable' as const, reason: String(error) }))
      .finally(() => { this.inFlight = null; this.startup = null; });
    return this.inFlight;
  }

  async stop(): Promise<void> {
    this.startup?.abort();
    await this.closeChild();
    await this.inFlight;
  }

  private async closeChild(): Promise<void> {
    const child = this.child;
    this.child = null;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
    child.kill();
    await Promise.race([exited, delay(2000)]);
  }

  private async probe(url: URL, timeoutMs: number, signal: AbortSignal): Promise<'ready' | 'occupied' | 'absent'> {
    try {
      const response = await fetch(new URL('/api/sim/health', url), {
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]), redirect: 'manual',
      });
      if (!response.ok) return 'occupied';
      const body = await response.json() as Record<string, unknown> | null;
      return body?.service === 'sts2-sim' && body.status === 'ok' && body.choice_evaluation === true ? 'ready' : 'occupied';
    } catch (error) {
      return error instanceof SyntaxError ? 'occupied' : 'absent';
    }
  }

  private async start(config: Sts2SimulationConfig, signal: AbortSignal): Promise<Sts2SimReadiness> {
    if (!config.enabled) return { status: 'disabled' };
    let endpoint: URL;
    try { endpoint = new URL(config.apiBase); } catch { return { status: 'unavailable', reason: '模拟服务地址无效。' }; }
    if (endpoint.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname)
      || endpoint.username || endpoint.password || endpoint.pathname !== '/' || endpoint.search || endpoint.hash) {
      return { status: 'unavailable', reason: '自动启动仅支持本机 HTTP 根地址，其他地址需自行启动服务。' };
    }
    const launcher = { ...STS2_SIM_LAUNCHER_DEFAULTS, ...config.launcher };
    if (!Number.isSafeInteger(launcher.startupTimeoutMs) || launcher.startupTimeoutMs < 1) {
      return { status: 'unavailable', reason: '模拟器启动超时配置无效。' };
    }
    const deadline = Date.now() + launcher.startupTimeoutMs;
    const health = await this.probe(endpoint, Math.min(1000, launcher.startupTimeoutMs), signal);
    if (signal.aborted) return { status: 'unavailable', reason: '模拟器启动已取消。' };
    if (health === 'ready') return { status: 'ready' };
    if (health === 'occupied') return { status: 'unavailable', reason: '该端口返回的服务不是支持选牌推演的 StS2Sim。' };
    if (!launcher.enabled) return { status: 'unavailable', reason: '模拟服务不可用，自动启动已关闭。' };
    if (!isAbsolute(launcher.executableFile) || !existsSync(launcher.executableFile)
      || !isAbsolute(launcher.gameDataDir) || !existsSync(launcher.gameDataDir)) {
      return { status: 'unavailable', reason: '请配置有效的模拟器可执行文件和游戏 DLL 目录。' };
    }
    if (this.child) await this.closeChild();
    const logDir = join(this.dataDir, 'sim-service');
    mkdirSync(logDir, { recursive: true });
    const out = openSync(join(logDir, 'stdout.log'), 'a');
    const err = openSync(join(logDir, 'stderr.log'), 'a');
    let failure = '';
    let child: ChildProcess;
    try {
      child = this.launch(launcher.executableFile, ['server-only'], {
        cwd: dirname(launcher.executableFile), windowsHide: true,
        env: { ...process.env, STS2_GAME_DIR: launcher.gameDataDir, STS2SIM_PORT: endpoint.port || '80' },
        stdio: ['ignore', out, err],
      });
    } finally { closeSync(out); closeSync(err); }
    this.child = child;
    child.once('error', error => { failure = error.message; });
    child.once('exit', (code, exitSignal) => {
      failure ||= `进程退出：${code ?? exitSignal}`;
      if (this.child === child) this.child = null;
    });
    while (!signal.aborted && Date.now() < deadline) {
      if (failure) break;
      const current = await this.probe(endpoint, Math.min(500, Math.max(1, deadline - Date.now())), signal);
      if (!signal.aborted && current === 'ready') return { status: 'started' };
      if (current === 'occupied') { failure = '该端口未返回有效的模拟器健康状态。'; break; }
      try { await delay(Math.min(100, Math.max(1, deadline - Date.now())), undefined, { signal }); } catch { break; }
    }
    await this.closeChild();
    return { status: 'unavailable', reason: signal.aborted ? '模拟器启动已取消。'
      : `${failure || '模拟器启动超时。'} 启动日志：${logDir}` };
  }
}
