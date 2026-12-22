/**
 * STS2 游戏渲染截图提供器：读取 Mod 视口图像并转换为 Cortico BlobInput。
 */
import { inflateSync } from 'node:zlib';
import type { BlobInput } from '../compat/types.ts';
import type { Sts2GameState } from './types.ts';

/** 检测图像字节流是否几乎全黑（用于过滤最小化或黑屏渲染）。 */
export function isMostlyBlack(bytes: Uint8Array, threshold: number = 0.85): boolean {
  if (bytes.length === 0) return true;
  const sampleStep = Math.max(1, Math.floor(bytes.length / 500));
  let darkCount = 0;
  let totalSampled = 0;

  for (let i = 0; i < bytes.length; i += sampleStep) {
    totalSampled++;
    if (bytes[i] < 16) {
      darkCount++;
    }
  }

  return totalSampled > 0 && darkCount / totalSampled > threshold;
}

/**
 * 检测大图卡组 PNG 是否因主场景后处理/渲染异常导致整图压暗去饱和（亮度动态范围极低）。
 * 仅对尺寸 >= 400x400 的 8-bit RGB/RGBA PNG 抽样解码像素，避免误判单测用的极简小画布。
 */
export function isDarkOrDimDeckPng(bytes: Uint8Array, minPeakChannel: number = 85): boolean {
  if (bytes.length < 33) return false;
  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatChunks: Uint8Array[] = [];
  while (pos + 8 <= bytes.length) {
    const length = ((bytes[pos] << 24) | (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3]) >>> 0;
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    const dataStart = pos + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.length) break;
    if (type === 'IHDR' && length >= 10) {
      width = ((bytes[dataStart] << 24) | (bytes[dataStart + 1] << 16) | (bytes[dataStart + 2] << 8) | bytes[dataStart + 3]) >>> 0;
      height = ((bytes[dataStart + 4] << 24) | (bytes[dataStart + 5] << 16) | (bytes[dataStart + 6] << 8) | bytes[dataStart + 7]) >>> 0;
      bitDepth = bytes[dataStart + 8];
      colorType = bytes[dataStart + 9];
    } else if (type === 'IDAT') {
      idatChunks.push(bytes.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    pos = dataEnd + 4;
  }
  if (width < 400 || height < 400 || bitDepth !== 8 || (colorType !== 2 && colorType !== 6) || !idatChunks.length) {
    return false;
  }
  try {
    const raw = inflateSync(Buffer.concat(idatChunks));
    const bpp = colorType === 2 ? 3 : 4;
    const stride = width * bpp + 1;
    if (raw.length < stride * height) return false;
    const rowStep = Math.max(1, Math.floor(height / 80));
    const colStep = Math.max(1, Math.floor(width / 80));
    let prevRow = new Uint8Array(width * bpp);
    let currRow = new Uint8Array(width * bpp);
    let peak = 0;
    for (let y = 0; y < height; y++) {
      const filter = raw[y * stride];
      const srcOffset = y * stride + 1;
      for (let i = 0; i < width * bpp; i++) {
        const a = i >= bpp ? currRow[i - bpp] : 0;
        const b = prevRow[i];
        const c = i >= bpp ? prevRow[i - bpp] : 0;
        const x = raw[srcOffset + i];
        let recon = x;
        if (filter === 1) recon = (x + a) & 0xff;
        else if (filter === 2) recon = (x + b) & 0xff;
        else if (filter === 3) recon = (x + ((a + b) >> 1)) & 0xff;
        else if (filter === 4) {
          const p = a + b - c;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - c);
          recon = (x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 0xff;
        }
        currRow[i] = recon;
      }
      if (y % rowStep === 0) {
        for (let x = 0; x < width; x += colStep) {
          const idx = x * bpp;
          const mx = Math.max(currRow[idx], currRow[idx + 1], currRow[idx + 2]);
          if (mx > peak) peak = mx;
          if (peak >= minPeakChannel) return false;
        }
      }
      [prevRow, currRow] = [currRow, prevRow];
    }
    return peak < minPeakChannel;
  } catch {
    return false;
  }
}

/** 将合法 PNG 字节数组封装为 Cortico BlobInput；黑屏则返回 null。 */
export function createScreenshotBlob(
  bytes: Uint8Array,
  name: string = 'sts2_screenshot.png',
): BlobInput | null {
  if (isMostlyBlack(bytes)) {
    return null;
  }
  return {
    bytes,
    mime: 'image/png',
    name,
    fallbackText: '[杀戮尖塔2实时画面]',
  };
}

/** 从 Mod 的游戏渲染视口读取 PNG；失败时不捕获桌面。 */
export function captureSts2Window(apiBase = 'http://127.0.0.1:15526/api/v1/singleplayer', signal?: AbortSignal,
  expectedState?: Sts2GameState): Promise<BlobInput | null> {
  return captureGameImage(apiBase, 'screenshot', 'game_viewport', 'GET', 'sts2_screenshot.png', signal, undefined, expectedState);
}

/** 调用官方地图分享按钮的截图逻辑，读取整幕地图。 */
export interface Sts2MapDrawingRequest {
  run_session_id: string;
  seed: string;
  act: number;
  route: Array<{ x: number; y: number }>;
}

export function captureSts2MapShare(apiBase = 'http://127.0.0.1:15526/api/v1/singleplayer', signal?: AbortSignal,
  drawing?: Sts2MapDrawingRequest): Promise<BlobInput | null> {
  return captureGameImage(apiBase, 'map-screenshot', 'official_map_share', 'POST', 'sts2_map_share.png', signal, drawing);
}

export async function captureSts2Deck(
  state: Sts2GameState,
  apiBase = 'http://127.0.0.1:15526/api/v1/singleplayer',
  signal?: AbortSignal,
  onError?: (reason: string) => void,
  retryDelayMs = 1500,
): Promise<BlobInput | null> {
  const payload = { run_session_id: state.run_session_id, seed: state.run?.seed };
  for (let attempt = 0; attempt < 2; attempt++) {
    const shot = await captureGameImage(apiBase, 'deck-screenshot', 'native_deck_cards', 'POST', 'sts2_deck.png',
      signal, payload, undefined, onError);
    if (shot) return shot;
    if (attempt === 0 && !signal?.aborted) {
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, retryDelayMs);
        timer.unref?.();
        signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
      });
      if (signal?.aborted) break;
    }
  }
  return null;
}

export async function captureSts2HistoryDeck(selection:{history_id:string;profile_id:number},apiBase:string):Promise<BlobInput|null> {
  const image=await captureGameImage(apiBase,'history-deck-screenshot','native_history_deck_cards','POST','sts2_history_deck.png',undefined,selection);
  return image ? {...image,fallbackText:'[杀戮尖塔2历史对局卡组]'} : null;
}

async function captureGameImage(
  apiBase: string,
  path: string,
  source: string,
  method: string,
  name: string,
  signal?: AbortSignal,
  body?: { run_session_id?: string; seed?: string; history_id?: string; profile_id?: number },
  expectedState?: Sts2GameState,
  onError?: (reason: string) => void,
): Promise<BlobInput | null> {
  try {
    signal?.throwIfAborted();
    const endpoint = new URL(apiBase);
    endpoint.pathname = endpoint.pathname.replace(/\/$/, '') + '/' + path;
    endpoint.search = '';
    if (expectedState) {
      endpoint.searchParams.set('expected_state', expectedState.state_type);
      if (expectedState.run_session_id) endpoint.searchParams.set('expected_run_session', expectedState.run_session_id);
    }
    const timeout = AbortSignal.timeout(12000);
    const response = await fetch(endpoint, { method, signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) });
    if (!response.ok) {
      let detail = '';
      try { detail = (await response.text()).slice(0, 200); } catch {}
      onError?.(`HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
      return null;
    }
    if (response.headers.get('content-type')?.split(';')[0] !== 'image/png'
      || response.headers.get('x-sts2-capture-source') !== source
      || path === 'screenshot' && (response.headers.get('x-sts2-capture-render') !== 'fresh_frame'
        || expectedState && (response.headers.get('x-sts2-capture-state') !== expectedState.state_type
          || expectedState.run_session_id && response.headers.get('x-sts2-run-session') !== expectedState.run_session_id))
      || (body?.history_id ? response.headers.get('x-sts2-history-id')!==body.history_id
        || response.headers.get('x-sts2-profile-id')!==String(body.profile_id)
        : body && response.headers.get('x-sts2-run-session') !== body.run_session_id)) {
      onError?.(`截图响应头校验未通过 (source=${response.headers.get('x-sts2-capture-source') ?? 'missing'})`);
      return null;
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    const signature = [137, 80, 78, 71, 13, 10, 26, 10];
    if (bytes.length > 20 * 1024 * 1024 || bytes.length < 24
      || !signature.every((value, index) => bytes[index] === value)) {
      onError?.('返回内容不是有效 PNG 图像');
      return null;
    }
    if (path === 'deck-screenshot' && isDarkOrDimDeckPng(bytes)) {
      onError?.('卡组截图疑似受主场景压暗特效影响导致整图亮度过低');
      return null;
    }
    signal?.throwIfAborted();
    const blob = createScreenshotBlob(bytes, name);
    if (!blob) onError?.('截图图像几乎全黑');
    return blob;
  } catch (error) {
    onError?.(error instanceof Error ? error.message : String(error));
    return null;
  }
}
