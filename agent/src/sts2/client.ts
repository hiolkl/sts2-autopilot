/**
 * STS2 MCP HTTP 客户端：负责与 Slay the Spire 2 运行中的 MCP REST 服务通信。
 */
import type { Sts2GameState, Sts2ActionPayload, Sts2ActionResponse } from './types.ts';

function parseActionFlag(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value === 1 ? true : value === 0 ? false : null;
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  if (['true', '1', 'yes', 'on', 'ok', 'success'].includes(normalized)) return true;
  if (['false', '0', 'no', 'off', 'error', 'failed', 'failure'].includes(normalized)) return false;
  return null;
}

export function isSts2ActionSuccessful(result: Sts2ActionResponse): boolean {
  if (result.ActionRejected === true || (typeof result.RejectReason === 'string' && result.RejectReason.trim())) return false;
  const status = String(result.status ?? '').trim().toLowerCase();
  if (['error', 'blocked', 'deferred', 'failed', 'failure'].includes(status) || status.startsWith('error')) return false;
  if (typeof result.error === 'string' && result.error.trim()) return false;

  const flags = [result.ok, result.success].filter(value => value !== undefined && value !== null);
  if (flags.length > 0) {
    const parsedFlags = flags.map(parseActionFlag);
    if (parsedFlags.includes(false) || parsedFlags.includes(null)) return false;
    return parsedFlags.includes(true);
  }
  return status.length > 0;
}

export class Sts2Client {
  onActionResult?: (payload: Sts2ActionPayload, result: Sts2ActionResponse, observedAtMs: number) => void;
  constructor(
    readonly apiBase: string = 'http://127.0.0.1:15526/api/v1/singleplayer',
    readonly timeoutMs: number = 8000,
  ) {}

  /** 获取当前游戏完整状态快照。若游戏未运行或网络异常则返回 null。 */
  async getState(): Promise<Sts2GameState | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await fetch(this.apiBase, {
        method: 'GET',
        headers: { 'Accept': 'application/json' },
        signal: controller.signal,
      });
      if (!response.ok) return null;
      return (await response.json()) as Sts2GameState;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /** 向游戏派发操作动作并获取执行回执。 */
  async postAction(payload: Sts2ActionPayload): Promise<Sts2ActionResponse> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let result: Sts2ActionResponse;
    try {
      const response = await fetch(this.apiBase, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json',
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        const detail = body && typeof body === 'object' && 'error' in body && typeof body.error === 'string'
          ? body.error.slice(0, 1000) : '';
        result = { status: 'error', error: `HTTP ${response.status}: ${response.statusText}${detail ? ': ' + detail : ''}` };
      } else {
        result = (await response.json()) as Sts2ActionResponse;
        if (!result.error && typeof result.RejectReason === 'string' && result.RejectReason.trim()) {
          result = { ...result, error: result.RejectReason };
        }
      }
    } catch (error) {
      result = { status: 'error', error: String(error) };
    } finally {
      clearTimeout(timer);
    }
    try {
      this.onActionResult?.(payload, result, Date.now());
    } catch {
      // 游戏操作结果不受观察回调影响
    }
    return result;
  }

  /** 快速检测 MCP 服务是否在线（2秒超时）。 */
  async checkHealth(): Promise<boolean> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2000);
    try {
      const response = await fetch(this.apiBase, {
        method: 'GET',
        signal: controller.signal,
      });
      return response.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }
  /** 等待 MCP HTTP 接口上线，每2秒轮询；菜单按钮由开局流程等待。 */
  async waitForReady(timeoutMs: number = 60000): Promise<boolean> {
    const startTime = Date.now();
    while (Date.now() - startTime < timeoutMs) {
      if (await this.checkHealth()) {
        return true;
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
    return false;
  }

  /** 自动拉起游戏：优先调用 steam:// 协议，备选查找本地 exe。 */
  async launchGame(timeoutMs: number = 60000): Promise<boolean> {
    if (await this.checkHealth()) {
      return true;
    }
    try {
      const { exec } = await import('node:child_process');
      exec('start steam://rungameid/2868840');
    } catch {
      // 容错
    }
    return this.waitForReady(timeoutMs);
  }
}
