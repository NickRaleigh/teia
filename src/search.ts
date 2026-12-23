import type { DB } from './db.ts';

export interface Result {
  id: number;
  url: string;
  title: string;
  snippet: string;   // HTML-escaped, with <mark> around matches
  site: string;
  hops: number;
  trust: number;
  trackers: number;
  relevance: number; // BM25, higher is better
  score: number;
}

/**
 * The whole ranking formula, kept small on purpose so it can be shown to users:
 *   score = relevance × (0.25 + 0.75 × trust) ÷ (1 + 0.15 × trackers)
 * with at most two results per site.
 */
export const RANKING_FORMULA = 'relevance × (0.25 + 0.75 × trust) ÷ (1 + 0.15 × trackers), max 2 per site';

const OPEN = '\u0001';
const CLOSE = '\u0002';

export function toFtsQuery(q: string, mode: 'and' | 'or' = 'and'): string | null {
  const terms = q.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}'_-]*/gu) ?? [];
  if (terms.length === 0) return null;
  return terms.map((t) => `"${t.replace(/"/g, '')}"`).join(mode === 'and' ? ' ' : ' OR ');
}

export function search(db: DB, q: string, opts: { limit?: number; extraTerms?: string[]; ids?: number[] } = {}): Result[] {
  const limit = opts.limit ?? 20;
  // Each suggested term is matched as a phrase, so "rust ownership" doesn't match every page that says "ownership".
  const phrases = (opts.extraTerms ?? [])
    .map((t) => (t.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}'_-]*/gu) ?? []).join(' '))
    .filter(Boolean)
    .map((t) => `"${t}"`);
  const extra = phrases.length ? ` OR ${phrases.join(' OR ')}` : '';
  const and = toFtsQuery(q, 'and');
  if (!and) return [];

  let rows = run(db, `(${and})${extra}`, opts.ids);
  if (rows.length < 5) {
    const or = toFtsQuery(q, 'or')!;
    if (or !== and) rows = dedupe([...rows, ...run(db, `(${or})${extra}`, opts.ids)]);
  }

  const perSite = new Map<string, number>();
  const top = rows
    .map((r) => ({ ...r, score: r.relevance * (0.25 + 0.75 * r.trust) / (1 + 0.15 * r.trackers) }))
    .sort((a, b) => b.score - a.score)
    .filter((r) => {
      const seen = perSite.get(r.site) ?? 0;
      perSite.set(r.site, seen + 1);
      return seen < 2;
    })
    .slice(0, limit);
  // Snippets are the expensive part, so they're made only for the results actually shown.
  const snip = db.prepare(`SELECT snippet(pages_fts, 1, '${OPEN}', '${CLOSE}', '…', 28) AS s FROM pages_fts WHERE pages_fts MATCH ? AND rowid = ?`);
  for (const r of top) {
    const raw = (snip.get(r.match, r.id) as { s: string } | undefined)?.s ?? '';
    r.snippet = escapeHtml(raw).replaceAll(OPEN, '<mark>').replaceAll(CLOSE, '</mark>');
    delete (r as Partial<Ranked>).match;
  }
  return top;
}

type Ranked = Result & { match: string };

function run(db: DB, match: string, ids?: number[]): Ranked[] {
  const idFilter = ids?.length ? `AND p.id IN (${ids.map(Number).join(',')})` : '';
  const rows = db.prepare(`
    SELECT p.id, p.url, coalesce(nullif(p.title, ''), p.url) AS title, p.site, p.hops, p.trust, p.trackers,
           -bm25(pages_fts, 5.0, 1.0) AS relevance, '' AS snippet
    FROM pages_fts JOIN pages p ON p.id = pages_fts.rowid
    WHERE pages_fts MATCH ? ${idFilter}
    ORDER BY bm25(pages_fts, 5.0, 1.0)
    LIMIT 300`).all(match) as unknown as Ranked[];
  for (const r of rows) r.match = match;
  return rows;
}

function dedupe(rows: Ranked[]): Ranked[] {
  const seen = new Set<number>();
  return rows.filter((r) => !seen.has(r.id) && !!seen.add(r.id));
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

/** Why is this page in the index? Its discovery chain back to a seed, plus its most trusted inbound links. */
export function explain(db: DB, url: string) {
  const page = db.prepare('SELECT id, url, title, site, hops, trust, trackers, via FROM pages WHERE url = ?')
    .get(url) as { id: number; url: string; title: string; site: string; hops: number; trust: number; trackers: number; via: string | null } | undefined;
  if (!page) return null;

  const path: { url: string; title: string | null; site: string; trust: number; seed: boolean }[] = [];
  const seen = new Set<string>();
  let cur: string | null = page.via;
  while (cur && !seen.has(cur) && path.length < 25) {
    seen.add(cur);
    const p = db.prepare(`SELECT p.url, p.title, p.site, p.trust, p.via, s.site IS NOT NULL AS seed
      FROM pages p LEFT JOIN seeds s ON s.site = p.site WHERE p.url = ?`).get(cur) as
      { url: string; title: string | null; site: string; trust: number; via: string | null; seed: number } | undefined;
    if (!p) break;
    path.unshift({ url: p.url, title: p.title, site: p.site, trust: p.trust, seed: !!p.seed });
    cur = p.via;
  }

  const inbound = db.prepare(`
    SELECT p.url, p.title, p.site, p.trust, l.anchor FROM links l JOIN pages p ON p.id = l.src_id
    WHERE l.dst_url = ? AND p.site != ? ORDER BY p.trust DESC LIMIT 8`).all(url, page.site);
  const inboundCount = (db.prepare(
    'SELECT count(*) AS n FROM links l JOIN pages p ON p.id = l.src_id WHERE l.dst_url = ? AND p.site != ?',
  ).get(url, page.site) as { n: number }).n;
  const seed = db.prepare('SELECT weight, note FROM seeds WHERE site = ?').get(page.site) ?? null;

  return { page, seed, path, inbound, inboundCount };
}
