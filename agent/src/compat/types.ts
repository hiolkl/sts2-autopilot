/**
 * 独立模式下的最小类型契约（替代宿主 core/types.ts）。
 */
export type JsonSchema = Record<string, unknown>;

export interface ConfigGroup {
  id: string;
  owner?: string;
  title?: string;
  description?: string;
  schema?: {
    type?: string;
    title?: string;
    description?: string;
    properties?: Record<string, JsonSchema>;
    [key: string]: unknown;
  };
  properties?: Record<string, JsonSchema>;
  [key: string]: unknown;
}

export interface BlobInput {
  kind?: string;
  bytes?: Uint8Array;
  mime?: string;
  name?: string;
  fallbackText?: string;
  data?: Buffer | Uint8Array | string;
  path?: string;
  mimeType?: string;
  filename?: string;
  [key: string]: unknown;
}

export interface ToolOutcome {
  ok?: boolean;
  text?: string;
  content?: string;
  data?: unknown;
  blobs?: BlobInput[];
  failed?: boolean;
  error?: string;
  [key: string]: unknown;
}

export interface ToolContext {
  scope?: Record<string, unknown>;
  signal?: AbortSignal;
  [key: string]: unknown;
}

export interface ToolDef<TArgs = Record<string, unknown>> {
  name?: string;
  description?: string;
  parameters?: JsonSchema;
  operationTags?: readonly string[];
  handler?: (args: TArgs, ctx?: ToolContext | any) => Promise<ToolOutcome> | ToolOutcome;
  [key: string]: unknown;
}

export interface WorldCompletionRequest {
  system?: string;
  prompt?: string;
  messages?: Array<{ role: string; content: unknown }>;
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
  [key: string]: unknown;
}

export interface WorldHost {
  [key: string]: unknown;
}

export interface WorldWebUiDecl {
  [key: string]: unknown;
}

export interface World {
  id: string;
  start?(host: WorldHost): Promise<void> | void;
  stop?(): Promise<void> | void;
  [key: string]: unknown;
}
