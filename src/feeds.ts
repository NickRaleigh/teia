import { DOMParser } from 'linkedom';
import { type DB, siteOf, tx } from './db.ts';
import { publicFetch, USER_AGENT, type Politeness } from './fetch.ts';
import { extract, imageUrl, normalizeUrl } from './extract.ts';

/**
 * New posts from trusted sites, via their RSS/Atom/JSON feeds. Feeds come from imported
 * lists (the Kagi list is feed URLs) and from <link rel="alternate"> on seed sites' pages.
 * Polling uses conditional requests, so an unchanged feed costs one small 304.
 * New posts are stored for the homepage feed and queued for crawling with high priority.
 */

const POLL_EVERY_MS = 6 * 3600_000;
const KEEP_DAYS = 90;

export interface PollStats { polled: number; changed: number; newPosts: number; failed: number; discovered: number }

interface FeedRow { url: string; site: string; etag: string | null; last_modified: string | null; failures: number }

export async function pollFeeds(db: DB, polite: Politeness, opts: { limit?: number; concurrency?: number; log?: (s: string) => void } = {}): Promise<PollStats> {
  const limit = opts.limit ?? 5000;
  const concurrency = opts.concurrency ?? 24;
  const stats: PollStats = { polled: 0, changed: 0, newPosts: 0, failed: 0, discovered: await discoverFeeds(db, polite) };

  // Due feeds, hand-picked sites first. Feeds that keep failing are retried weekly, not every round.
  const due = db.prepare(`
    SELECT f.url, f.site, f.etag, f.last_modified, f.failures FROM feeds f JOIN seeds s ON s.site = f.site
    WHERE s.hub = 0 AND (f.polled_at IS NULL OR f.polled_at < ? - (CASE WHEN f.failures >= 3 THEN 7 * 86400000 ELSE 0 END))
    ORDER BY (s.list IS NULL) DESC, f.polled_at NULLS FIRST LIMIT ?`).all(Date.now() - POLL_EVERY_MS, limit) as unknown as FeedRow[];

  const weights = new Map((db.prepare('SELECT site, weight, list FROM seeds').all() as { site: string; weight: number; list: string | null }[])
    .map((s) => [s.site, s.list ? 0.35 : Math.min(1, 0.6 + s.weight * 0.3)]));
  let next = 0;
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (next < due.length) {
      const feed = due[next++];
      const r = await pollOne(db, feed, weights.get(feed.site) ?? 0.3).catch(() => null);
      stats.polled++;
      if (!r) stats.failed++;
      else if (r.changed) { stats.changed++; stats.newPosts += r.newPosts; }
      if (stats.polled % 500 === 0) opts.log?.(`polled ${stats.polled}/${due.length} feeds, ${stats.newPosts} new posts`);
    }
  }));
  db.prepare('DELETE FROM posts WHERE published < ?').run(Date.now() - KEEP_DAYS * 86400_000);
  return stats;
}

async function pollOne(db: DB, feed: FeedRow, priority: number): Promise<{ changed: boolean; newPosts: number }> {
  const headers: Record<string, string> = {
    'user-agent': USER_AGENT,
    accept: 'application/atom+xml, application/rss+xml, application/feed+json, application/xml;q=0.9, text/xml;q=0.8, */*;q=0.5',
  };
  if (feed.etag) headers['if-none-match'] = feed.etag;
  if (feed.last_modified) headers['if-modified-since'] = feed.last_modified;
  const mark = db.prepare('UPDATE feeds SET polled_at = ?, failures = ?, etag = coalesce(?, etag), last_modified = coalesce(?, last_modified) WHERE url = ?');

  let res: Response;
  try {
    res = await publicFetch(feed.url, { headers, signal: AbortSignal.timeout(15000) });
  } catch (err) {
    mark.run(Date.now(), feed.failures + 1, null, null, feed.url);
    throw err;
  }
  if (res.status === 304) {
    mark.run(Date.now(), 0, null, null, feed.url);
    return { changed: false, newPosts: 0 };
  }
  const text = res.ok ? (await res.text()).slice(0, 3_000_000) : '';
  if (!res.ok || !text) {
    await res.body?.cancel().catch(() => {});
    mark.run(Date.now(), feed.failures + 1, null, null, feed.url);
    throw new Error(`HTTP ${res.status}`);
  }
  const items = parseFeed(text, res.url || feed.url);
  const now = Date.now();
  const oldest = now - KEEP_DAYS * 86400_000;
  let newPosts = 0;
  tx(db, () => {
    const ins = db.prepare(`INSERT OR IGNORE INTO posts (url, site, title, published, feed, added_at, image) VALUES (?, ?, ?, ?, ?, ?, ?)`);
    const setImage = db.prepare('UPDATE posts SET image = ? WHERE url = ? AND image IS NULL');
    const enqueue = db.prepare(`INSERT INTO frontier (url, site, hops, via, content, priority, added_at)
      SELECT ?, ?, 0, NULL, 1, ?, ? WHERE NOT EXISTS (SELECT 1 FROM pages WHERE url = ?)
      ON CONFLICT(url) DO UPDATE SET priority = max(priority, excluded.priority)`);
    for (const it of items) {
      if (it.published < oldest) continue;
      const published = Math.min(it.published, now);  // feeds sometimes claim future dates
      const site = siteOf(it.url);
      if (it.image) setImage.run(it.image, it.url);  // posts seen before images were collected
      if (ins.run(it.url, site, it.title, published, feed.url, now, it.image).changes) {
        newPosts++;
        // Fresh writing from trusted sites jumps the crawl queue.
        enqueue.run(it.url, site, priority, now, it.url);
      }
    }
    mark.run(now, 0, res.headers.get('etag'), res.headers.get('last-modified'), feed.url);
  });
  return { changed: true, newPosts };
}

export interface FeedItem { url: string; title: string; published: number; image: string | null }

export function parseFeed(text: string, base: string): FeedItem[] {
  const out: FeedItem[] = [];
  const add = (link: string | null | undefined, title: string | null | undefined, date: string | null | undefined, image?: string | null) => {
    const url = link ? normalizeUrl(link.trim(), base) : null;
    const t = (title ?? '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
    const published = date ? Date.parse(date.trim()) : NaN;
    if (url && t && Number.isFinite(published)) out.push({ url, title: t.slice(0, 300), published, image: imageUrl(image, url) });
  };
  // First image in a post's HTML content, as a fallback thumbnail.
  const firstImg = (html: string | null) => html?.match(/<img[^>]+src=["']([^"']+)["']/i)?.[1] ?? null;

  if (/^\s*\{/.test(text)) {  // JSON Feed
    try {
      const j = JSON.parse(text) as { items?: { url?: string; title?: string; date_published?: string; date_modified?: string; image?: string; banner_image?: string; content_html?: string }[] };
      for (const it of j.items ?? []) add(it.url, it.title, it.date_published ?? it.date_modified, it.image ?? it.banner_image ?? firstImg(it.content_html ?? null));
    } catch { /* not JSON after all */ }
    return out;
  }

  const doc = new DOMParser().parseFromString(text, 'text/xml');
  const tag = (el: Element, ...names: string[]) => {
    for (const n of names) {
      const found = el.getElementsByTagName(n)[0];
      if (found?.textContent) return found.textContent;
    }
    return null;
  };
  // A post's image: media:thumbnail / media:content / image enclosure / itunes:image / first <img>.
  const mediaImage = (el: Element): string | null => {
    const thumb = el.getElementsByTagName('media:thumbnail')[0]?.getAttribute('url');
    if (thumb) return thumb;
    for (const m of el.getElementsByTagName('media:content')) {
      if (m.getAttribute('medium') === 'image' || /^image\//.test(m.getAttribute('type') ?? '')) return m.getAttribute('url');
    }
    for (const e of [...el.getElementsByTagName('enclosure'), ...el.getElementsByTagName('link')]) {
      if (/^image\//.test(e.getAttribute('type') ?? '') && (e.tagName.toLowerCase() === 'enclosure' || e.getAttribute('rel') === 'enclosure')) {
        return e.getAttribute('url') ?? e.getAttribute('href');
      }
    }
    return el.getElementsByTagName('itunes:image')[0]?.getAttribute('href') ?? null;
  };
  for (const item of doc.getElementsByTagName('item')) {  // RSS
    add(tag(item, 'link') ?? item.getElementsByTagName('guid')[0]?.textContent, tag(item, 'title'),
      tag(item, 'pubDate', 'dc:date', 'published', 'updated'),
      mediaImage(item) ?? firstImg(tag(item, 'content:encoded', 'description')));
  }
  for (const entry of doc.getElementsByTagName('entry')) {  // Atom
    const links = [...entry.getElementsByTagName('link')];
    const link = links.find((l) => (l.getAttribute('rel') ?? 'alternate') === 'alternate') ?? links[0];
    add(link?.getAttribute('href'), tag(entry, 'title'), tag(entry, 'published', 'updated'),
      mediaImage(entry) ?? firstImg(tag(entry, 'content', 'summary')));
  }
  return out.slice(0, 100);
}

/** Look once at each hand-picked seed's home page for the feeds it advertises. */
async function discoverFeeds(db: DB, polite: Politeness): Promise<number> {
  const seeds = db.prepare(`SELECT site FROM seeds WHERE list IS NULL AND hub = 0 AND feed_checked = 0
    AND NOT EXISTS (SELECT 1 FROM feeds f WHERE f.site = seeds.site)`).all() as { site: string }[];
  let found = 0;
  const done = db.prepare('UPDATE seeds SET feed_checked = 1 WHERE site = ?');
  const insFeed = db.prepare('INSERT OR IGNORE INTO feeds (url, site) VALUES (?, ?)');
  await Promise.all(seeds.map(async ({ site }) => {
    try {
      const page = await polite.fetch(`https://${site}/`, 15000);
      if (page?.html) {
        for (const f of extract(page.html, page.url).feeds) found += Number(insFeed.run(f, site).changes);
      }
    } catch { /* try again never; the crawler also picks feeds up as it visits pages */ }
    done.run(site);
  }));
  return found;
}

// ---------- the homepage feed ----------

export interface FeedEntry { url: string; title: string; site: string; published?: number; fetched?: number; trusted: boolean; image: string | null }

/**
 * Fresh posts, ranked by trust and age (not votes): score = trust ÷ (hours old + 2)^1.4,
 * one per site. Hand-picked sites count fully; sites from imported lists count a little.
 */
export const FRESH_FORMULA = 'trust ÷ (hours old + 2)^1.4, one post per site';

export function freshPosts(db: DB, limit = 30): FeedEntry[] {
  const rows = db.prepare(`
    SELECT p.url, p.title, p.site, p.published, s.weight, s.list, s.hub, coalesce(p.image, pg.image) AS image FROM posts p
    JOIN seeds s ON s.site = p.site
    LEFT JOIN pages pg ON pg.url = p.url
    WHERE p.published > ? AND s.hub = 0 ORDER BY p.published DESC LIMIT 3000`).all(Date.now() - 14 * 86400_000) as
    { url: string; title: string; site: string; published: number; weight: number; list: string | null; image: string | null }[];
  const now = Date.now();
  const scored = rows.map((r) => ({
    ...r,
    score: (r.list ? 0.25 : Math.min(2, r.weight)) / ((now - r.published) / 3600_000 + 2) ** 1.4,
  })).sort((a, b) => b.score - a.score);
  const seen = new Set<string>();
  return scored.filter((r) => !seen.has(r.site) && !!seen.add(r.site)).slice(0, limit)
    .map((r) => ({ url: r.url, title: r.title, site: r.site, published: r.published, trusted: !r.list, image: r.image }));
}

export function justIndexed(db: DB, limit = 30): FeedEntry[] {
  const rows = db.prepare(`
    SELECT p.url, p.title, p.site, p.fetched_at, p.hops, p.image FROM pages p
    LEFT JOIN seeds s ON s.site = p.site
    WHERE p.status BETWEEN 200 AND 299 AND coalesce(p.title, '') != '' AND coalesce(s.hub, 0) = 0
      AND EXISTS (SELECT 1 FROM pages_fts WHERE rowid = p.id)
    ORDER BY p.fetched_at DESC LIMIT 400`).all() as { url: string; title: string; site: string; fetched_at: number; hops: number; image: string | null }[];
  const seen = new Set<string>();
  return rows.filter((r) => !seen.has(r.site) && !!seen.add(r.site)).slice(0, limit)
    .map((r) => ({ url: r.url, title: r.title, site: r.site, fetched: r.fetched_at, trusted: r.hops === 0, image: r.image }));
}
