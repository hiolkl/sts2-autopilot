import { isSts2UsageBattle, type Sts2UsagePage } from './card-usage-types.ts';

export async function fetchSts2UsagePage(apiBase: string, cursor?: string, expectedSession?: string): Promise<Sts2UsagePage | null> {
  try {
    const url = new URL(apiBase); if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return null;
    url.pathname = url.pathname.replace(/\/$/, '') + '/combat-usage'; if (cursor) url.searchParams.set('cursor', cursor);
    const response = await fetch(url, { signal: AbortSignal.timeout(1000) }); if (!response.ok) return null;
    const body = await response.text(); if (Buffer.byteLength(body) > 3 * 1024 * 1024) return null;
    const page = JSON.parse(body) as Sts2UsagePage;
    if (page.status === 'cursor_expired') return page;
    if (page.status !== 'ok' || typeof page.run_session_id !== 'string' || !page.run_session_id
      || (expectedSession && expectedSession !== page.run_session_id) || typeof page.collectorEpoch !== 'string' || !page.collectorEpoch
      || !Number.isSafeInteger(page.snapshotRevision) || page.snapshotRevision < 0 || typeof page.truncated !== 'boolean'
      || (page.nextCursor != null && (typeof page.nextCursor !== 'string' || page.nextCursor.length > 200))
      || !Array.isArray(page.battles) || page.battles.length > 20 || !page.battles.every(isSts2UsageBattle)
      || page.battles.some(b => b.collectorEpoch !== page.collectorEpoch)) return null;
    return page;
  } catch { return null; }
}
