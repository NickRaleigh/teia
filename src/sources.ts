import { siteOf } from './db.ts';
import { USER_AGENT } from './fetch.ts';
import { escapeHtml } from './search.ts';

/**
 * Other independent search engines teia can ask during live search. Each one sees the
 * query text, so each can be switched off:
 *   TEIA_LIVE_SOURCES=wikipedia,wiby,marginalia   (the default; remove any you don't want)
 *   TEIA_MARGINALIA_KEY=...   your own key (email the Marginalia developer); "public" is shared and often rate-limited
 */

export type SourceName = 'wikipedia' | 'wiby' | 'marginalia';

const ENABLED = new Set(
  (process.env.TEIA_LIVE_SOURCES ?? 'wikipedia,wiby,marginalia').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
);
export const sourceEnabled = (name: SourceName) => ENABLED.has(name);

export interface SourceResult { url: string; title: string; snippet: string; site: string }

export const SOURCE_LABELS: Record<SourceName, string> = {
  wikipedia: 'From Wikipedia',
  wiby: 'From Wiby',
  marginalia: 'From Marginalia',
};

const decode = (s: string) =>
  s.replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&quot;/g, '"').replace(/&#039;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

const plain = (s: string) => decode(String(s ?? '').replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();

function result(url: string, title: string, snippet: string): SourceResult | null {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return { url: u.href, title: plain(title) || u.hostname, snippet: escapeHtml(plain(snippet).slice(0, 300)), site: siteOf(u) };
  } catch {
    return null;
  }
}

/** Wiby: a small, hand-curated search engine for simple, old-style web pages. */
export async function wiby(q: string, limit = 5): Promise<SourceResult[]> {
  const res = await fetch(`https://wiby.me/json/?q=${encodeURIComponent(q)}`, {
    headers: { 'user-agent': USER_AGENT },
    signal: AbortSignal.timeout(6000),
  });
  if (!res.ok) return [];
  const rows = (await res.json()) as { URL: string; Title: string; Snippet: string; Description: string }[];
  return rows.flatMap((r) => result(r.URL, r.Title, r.Description || r.Snippet) ?? []).slice(0, limit);
}

/** Marginalia: an independent search engine focused on non-commercial, text-heavy sites. */
export async function marginalia(q: string, limit = 5): Promise<SourceResult[]> {
  const key = process.env.TEIA_MARGINALIA_KEY ?? 'public';
  const res = await fetch(`https://api2.marginalia-search.com/search?query=${encodeURIComponent(q)}&count=${limit}`, {
    headers: { 'user-agent': USER_AGENT, 'API-Key': key, accept: 'application/json' },
    signal: AbortSignal.timeout(6000),
  });
  if (!res.ok) throw new Error(res.status === 429 ? 'rate limited' : `HTTP ${res.status}`);
  const body = (await res.json()) as { results?: { url: string; title: string; description?: string }[] };
  return (body.results ?? []).flatMap((r) => result(r.url, r.title, r.description ?? '') ?? []).slice(0, limit);
}
