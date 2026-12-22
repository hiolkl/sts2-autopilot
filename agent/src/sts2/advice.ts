export interface Sts2AdviceCandidate {
  index: number;
  label: string;
}

const ORDINALS: Record<string, number> = {
  '1': 1, '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 7, '8': 8, '9': 9,
  '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9,
};

export function resolveSts2Advice(text: string, candidates: Sts2AdviceCandidate[]): number | null {
  const normalized = String(text ?? '').trim();
  if (!normalized || candidates.length === 0
    || /(?:别|不要|不选|不拿|别拿|不要拿|不太好|不好|不推荐|不建议|不喜欢|不想选)/u.test(normalized)) return null;

  const skip = candidates.find(candidate => candidate.index < 0
    && /(?:跳过|不拿|放弃|skip)/iu.test(candidate.label));
  if (skip && /(?:跳过|放弃|skip)/iu.test(normalized)) return skip.index;

  const ordinal = normalized.match(/(?:选|拿|走|要|点)\s*(?:第\s*)?([1-9])(?:\s*(?:个|张|号|项))?|(?:选|拿|走|要|点)\s*第?\s*([一二三四五六七八九])\s*(?:个|张|号|项)|第\s*([一二三四五六七八九])\s*(?:个|张|号|项)/u);
  if (ordinal) {
    const oneBased = ORDINALS[ordinal[1] || ordinal[2] || ordinal[3]];
    const candidate = candidates.find(item => item.index === oneBased - 1);
    if (candidate) return candidate.index;
  }

  for (const candidate of candidates) {
    if (candidate.index < 0) continue;
    const label = candidate.label.replace(/[（(].*?[）)]/gu, '').trim();
    if (label.length < 2) continue;
    if (normalized === label) return candidate.index;
    const choicePosition = normalized.indexOf(label);
    const leadIn = choicePosition >= 0 ? normalized.slice(0, choicePosition).trim() : '';
    if (choicePosition >= 0 && /(?:选|拿|走|要|点|推荐|建议|支持|倾向)$/u.test(leadIn)) return candidate.index;
  }
  return null;
}
