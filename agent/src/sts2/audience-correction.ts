/**
 * 独立模式占位：直播观众纠偏已剥离，保留空实现以保持 local-learning.ts 接口完整。
 */
export interface Sts2AudienceDecisionCandidate {
  decision_id: string;
  [key: string]: unknown;
}

export function selectAudienceCandidateDecisions(
  _decisions: ReadonlyArray<unknown>,
  _options?: unknown,
): Sts2AudienceDecisionCandidate[] {
  return [];
}
