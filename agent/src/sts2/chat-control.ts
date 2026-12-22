/**
 * 独立模式占位：聊天控制与直播截图桥接已剥离，仅保留本地引用类型。
 */
export interface Sts2ChatDecisionImage {
  kind?: string;
  mimeType?: string;
  data?: Uint8Array | string;
  [key: string]: unknown;
}
