/**
 * STS2 本地通用模型文本补全适配器：统一调度专配 `sts2.llm` 端点与 `WorldHost.complete`。
 */
import { Agent } from 'undici';
import type { WorldCompletionRequest } from '../compat/types.ts';
import type { Sts2LlmConfig } from './config.ts';
import { STS2_DEFAULTS } from './config.ts';
import { Sts2ModelRequestError } from './model-execution.ts';

export interface Sts2PromptMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface Sts2PromptRequest {
  instructions: string;
  input: string;
  messages?: Sts2PromptMessage[];
  temperature?: number;
  maxTokens?: number;
  thinking?: boolean;
  reasoningEffort?: 'low' | 'medium' | 'high';
  responseFormatJson?: boolean;
  label: string;
  signal?: AbortSignal;
}

export type Sts2PromptCompleter = (req: Sts2PromptRequest) => Promise<string>;

/** 补全器换端点的事实：失败原因与换到哪一侧，供上层记日志。 */
export interface Sts2CompleterFallback {
  label: string;
  reason: string;
  from: 'dedicated' | 'host';
  to: 'dedicated' | 'host';
}

export interface CreateSts2CompleterOptions {
  llm?: Sts2LlmConfig;
  hostComplete?: (req: WorldCompletionRequest) => Promise<{ text: string }>;
  fetchImpl?: typeof fetch;
  /** chat-tone 优先使用 Core 宿主模型，structured/review 优先使用 sts2 专用模型。 */
  preferHost?: boolean;
  /** 专用端点与宿主模型之间切换时回调；不设时不记录。 */
  onFallback?: (event: Sts2CompleterFallback) => void;
}

function describeCompleterError(error: unknown): string {
  if (error instanceof Sts2ModelRequestError) return `${error.code} ${error.detail}`.trim().slice(0, 300);
  return error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300);
}

const DEDICATED_STALL_TIMEOUT_MS = 180_000;

async function readDedicatedSseResponse(
  res: Response,
  label: string,
  onProgress: () => void,
): Promise<string> {
  if (!res.body) throw new Sts2ModelRequestError('model_empty_text', label, res.status);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let content = '';
  let finishReason: string | null = null;

  const consumeLine = (line: string): void => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) return;
    const data = trimmed.slice(5).trim();
    if (!data || data === '[DONE]') return;
    let chunk: {
      choices?: Array<{
        delta?: { content?: unknown; reasoning_content?: unknown; reasoning?: unknown };
        finish_reason?: string | null;
      }>;
    };
    try {
      chunk = JSON.parse(data) as typeof chunk;
    } catch {
      return;
    }
    const choice = chunk.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason) finishReason = choice.finish_reason;
    const deltaText = typeof choice.delta?.content === 'string' ? choice.delta.content : '';
    const deltaReasoning = typeof choice.delta?.reasoning_content === 'string'
      ? choice.delta.reasoning_content
      : typeof choice.delta?.reasoning === 'string' ? choice.delta.reasoning : '';
    if (deltaText || deltaReasoning.trim()) onProgress();
    if (deltaText) content += deltaText;
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split(/\r?\n/u);
    buffer = lines.pop() ?? '';
    for (const line of lines) consumeLine(line);
  }
  buffer += decoder.decode();
  if (buffer.trim()) consumeLine(buffer);

  if (finishReason === 'length' || finishReason === 'max_tokens') {
    throw new Sts2ModelRequestError('model_truncated', `${label} (${finishReason})`, res.status);
  }
  const text = content.trim();
  if (!text) throw new Sts2ModelRequestError('model_empty_text', label, res.status);
  return text;
}

async function callDedicatedLlm(
  req: Sts2PromptRequest,
  llm: Sts2LlmConfig,
  fetchImpl: typeof fetch,
): Promise<string> {
  const baseURL = llm.baseURL?.trim();
  if (!baseURL) throw new Error('STS2 专用模型端点未配置');
  const endpoint = new URL(baseURL.replace(/\/+$/u, '') + '/chat/completions');
  if (!['http:', 'https:'].includes(endpoint.protocol)) {
    throw new Error('无效的 STS2 模型端点协议');
  }
  const apiKey = llm.apiKey?.trim() || process.env.STS2_LLM_API_KEY?.trim() || '';
  const model = llm.model?.trim() || process.env.STS2_LLM_MODEL?.trim() || 'gpt-4o';
  const messages = req.messages?.length
    ? req.messages
    : [
      { role: 'system', content: req.instructions },
      { role: 'user', content: req.input },
    ];
  // thinking 顶层字段只在 thinkingMode 为 enabled/disabled 时发送；reasoning_effort_only/off/未配置只发标准的 reasoning_effort。
  const mode = llm.thinkingMode;
  const sendsThinkingField = mode === 'enabled' || mode === 'disabled';
  const thinkingOff = req.thinking === false || mode === 'disabled';
  const thinking = sendsThinkingField ? { type: thinkingOff ? 'disabled' : 'enabled' } : undefined;
  const wantsEffort = !thinkingOff
    && (mode === 'enabled' || mode === 'reasoning_effort_only' || mode === 'off'
      || req.thinking === true || req.reasoningEffort !== undefined);
  const reasoningEffort = wantsEffort ? (req.reasoningEffort ?? 'medium') : undefined;
  const stream = llm.stream ?? !/^(?:false|0)$/iu.test((process.env.STS2_LLM_STREAM ?? '').trim());
  const sendResponseFormat = Boolean(req.responseFormatJson) && llm.responseFormatJson !== false;
  const payload: Record<string, unknown> = {
    model,
    messages,
    stream,
    temperature: req.temperature ?? llm.temperature ?? 0.3,
    max_tokens: req.maxTokens ?? (llm.maxTokens ? llm.maxTokens : 4096),
    ...(thinking ? { thinking } : {}),
    ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
    ...(sendResponseFormat ? { response_format: { type: 'json_object' } } : {}),
  };

  const requestTimeoutMs = llm.requestTimeoutMs ?? STS2_DEFAULTS.llm!.requestTimeoutMs!;
  const deadline = AbortSignal.timeout(requestTimeoutMs);
  const stallController = new AbortController();
  const stallMs = Math.min(DEDICATED_STALL_TIMEOUT_MS, requestTimeoutMs);
  let stallTimer: ReturnType<typeof setTimeout> | undefined;
  const touchStall = () => {
    if (stallTimer !== undefined) clearTimeout(stallTimer);
    if (requestTimeoutMs > DEDICATED_STALL_TIMEOUT_MS) {
      stallTimer = setTimeout(() => stallController.abort(new Error('no_progress')), stallMs);
    }
  };
  const clearStall = () => {
    if (stallTimer !== undefined) {
      clearTimeout(stallTimer);
      stallTimer = undefined;
    }
  };
  const signal = req.signal
    ? AbortSignal.any([req.signal, deadline, stallController.signal])
    : AbortSignal.any([deadline, stallController.signal]);
  const dispatcher = new Agent({ connect: { timeout: llm.connectTimeoutMs ?? STS2_DEFAULTS.llm!.connectTimeoutMs! } });
  try {
    touchStall();
    let res: Response;
    try {
      res = await fetchImpl(endpoint.href, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify(payload),
        signal,
        dispatcher,
      } as RequestInit);
    } catch (error) {
      if (req.signal?.aborted) req.signal.throwIfAborted();
      if (deadline.aborted || stallController.signal.aborted) {
        const timeoutKind = deadline.aborted ? 'deadline_timeout' : 'stall_timeout';
        throw new Sts2ModelRequestError('model_request_timeout', `${req.label} (${timeoutKind})`, undefined, error);
      }
      const cause = (error as { cause?: { code?: string } })?.cause;
      const code = cause?.code === 'UND_ERR_CONNECT_TIMEOUT' ? 'model_connect_timeout' : 'model_network_unavailable';
      throw new Sts2ModelRequestError(code, req.label, undefined, error);
    }
    if (!res.ok) {
      const raw = await res.text();
      throw new Sts2ModelRequestError('model_http_error', `${req.label}: ${raw.slice(0, 300)}`, res.status);
    }
    const contentType = String(res.headers?.get?.('content-type') ?? '').toLowerCase();
    if (contentType.includes('text/event-stream')) {
      touchStall();
      try {
        return await readDedicatedSseResponse(res, req.label, touchStall);
      } catch (error) {
        if (error instanceof Sts2ModelRequestError) throw error;
        if (req.signal?.aborted) req.signal.throwIfAborted();
        if (deadline.aborted || stallController.signal.aborted) {
          const timeoutKind = deadline.aborted ? 'deadline_timeout' : 'stall_timeout';
          throw new Sts2ModelRequestError('model_request_timeout', `${req.label} (${timeoutKind})`, res.status, error);
        }
        throw new Sts2ModelRequestError('model_response_interrupted', req.label, res.status, error);
      }
    }
    const raw = await res.text();
    let parsed: { choices?: Array<{ message?: { content?: unknown }; finish_reason?: string | null }> };
    try {
      parsed = JSON.parse(raw) as typeof parsed;
    } catch (error) {
      throw new Sts2ModelRequestError('model_invalid_json', `${req.label}: ${raw.slice(0, 200)}`, res.status, error);
    }
    const choice = parsed.choices?.[0];
    if (choice?.finish_reason === 'length' || choice?.finish_reason === 'max_tokens') {
      throw new Sts2ModelRequestError('model_truncated', `${req.label} (${choice.finish_reason})`, res.status);
    }
    const text = typeof choice?.message?.content === 'string' ? choice.message.content.trim() : '';
    if (!text) throw new Sts2ModelRequestError('model_empty_text', req.label, res.status);
    return text;
  } finally {
    clearStall();
    await dispatcher.destroy();
  }
}

/** 构造 STS2 本地模型补全器；均未配置时返回 null。 */
export function createSts2PromptCompleter(options: CreateSts2CompleterOptions): Sts2PromptCompleter | null {
  const hasDedicated = Boolean(options.llm?.baseURL?.trim());
  const hasHost = typeof options.hostComplete === 'function';
  if (!hasDedicated && !hasHost) return null;

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  return async (req: Sts2PromptRequest): Promise<string> => {
    const runDedicated = () => callDedicatedLlm(req, options.llm!, fetchImpl);
    const runHost = async () => {
      const hasMessages = Boolean(req.messages?.length);
      const hostInstructions = hasMessages
        ? req.messages!.filter(m => m.role === 'system').map(m => m.content).join('\n\n') || req.instructions
        : req.instructions;
      const hostInput = hasMessages
        ? req.messages!
          .filter(m => m.role !== 'system')
          .map(m => `${m.role === 'assistant' ? '【上轮回复】\n' : ''}${m.content}`)
          .join('\n\n')
        : req.input;
      const out = await options.hostComplete!({
        instructions: hostInstructions,
        input: hostInput,
        temperature: req.temperature,
        maxTokens: req.maxTokens,
        thinking: req.thinking,
        ...(req.reasoningEffort ? { reasoningEffort: req.reasoningEffort } : {}),
        signal: req.signal,
      });
      const text = out.text?.trim() ?? '';
      if (!text) throw new Sts2ModelRequestError('model_empty_text', req.label);
      return text;
    };

    if (options.preferHost && hasHost) {
      try { return await runHost(); } catch (err) {
        if (req.signal?.aborted || !hasDedicated) throw err;
        options.onFallback?.({ label: req.label, reason: describeCompleterError(err), from: 'host', to: 'dedicated' });
        return runDedicated();
      }
    }
    if (hasDedicated) {
      return runDedicated();
    }
    return runHost();
  };
}
