import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export type ForegroundGameCheck =
  | { kind: 'clear' }
  | { kind: 'other-game'; gameName?: string }
  | { kind: 'unknown'; reason?: string }
  | { kind: 'unsupported' };

export interface ForegroundWindowInfo {
  ok?: boolean;
  error?: string;
  fullscreen?: boolean;
  processName?: string;
  title?: string;
}

const SCRIPT = fileURLToPath(new URL('./foreground-window.ps1', import.meta.url));

/** 根据前台窗口探测结果判断是否存在其他游戏占用。 */
export function classifyForegroundWindow(info: ForegroundWindowInfo): ForegroundGameCheck {
  // 无活动前台窗口（如无焦点、桌面空白或无头会话）说明没有其他全屏游戏占着前台。
  if (info.error === 'no-window') return { kind: 'clear' };
  if (!info.ok || !info.processName) {
    return { kind: 'unknown', reason: info.error || (!info.processName ? 'missing-process-name' : 'not-ok') };
  }

  const name = normalize(info.processName);
  const title = info.title ?? '';
  if (name.includes('slaythespire2') || name.includes('sts2')
    || /slay\s*the\s*spire\s*2|杀戮尖塔\s*2/iu.test(title)) {
    return { kind: 'clear' };
  }

  if (name === 'leagueoflegends' || /league\s*of\s*legends/iu.test(title)) {
    return { kind: 'other-game', gameName: '英雄联盟' };
  }

  return info.fullscreen ? { kind: 'other-game' } : { kind: 'clear' };
}

/** Read only the active window identity and whether it covers its monitor. */
export async function checkForegroundGame(): Promise<ForegroundGameCheck> {
  if (process.platform !== 'win32') return { kind: 'unsupported' };

  try {
    return classifyForegroundWindow(parseInfo(await runScript()));
  } catch (err) {
    return { kind: 'unknown', reason: err instanceof Error ? err.message : String(err) };
  }
}

function normalize(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/gu, '');
}

function parseInfo(raw: string): ForegroundWindowInfo {
  const line = raw.split(/\r?\n/u).map(value => value.trim()).filter(Boolean).at(-1);
  if (!line) throw new Error('foreground window probe returned no data');
  const value: unknown = JSON.parse(line);
  if (!value || typeof value !== 'object') throw new Error('foreground window probe returned invalid data');
  return value as ForegroundWindowInfo;
}

function runScript(): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT,
    ], { windowsHide: true });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('foreground window probe timed out'));
    }, 5000);
    child.stdout.on('data', chunk => { stdout += chunk.toString(); });
    child.stderr.on('data', chunk => { stderr += chunk.toString(); });
    child.on('error', error => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', code => {
      clearTimeout(timer);
      if (code !== 0 && !stdout.trim()) {
        reject(new Error(stderr.slice(-300) || 'foreground window probe failed'));
      } else {
        resolve(stdout);
      }
    });
  });
}
