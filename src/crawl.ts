import { readFileSync } from 'node:fs';
import { type DB, siteOf, tx } from './db.ts';
import { Politeness, sleep } from './fetch.ts';
import { Indexer, type IndexerOptions } from './indexer.ts';

/**
 * seeds.txt format, one per line:
 *   example.org            # weight defaults to 1
 *   https://example.org 2  # a URL works too; the number is the trust weight
 *   en.wikipedia.org 2 cap=3000   # cap= overrides the per-seed page limit
 *   news.ycombinator.com/best 0.5 hub only=^/(news|best|front)   # see below
 *
 * hub: the site's pages are crawled for their links but never indexed as results.
 * only=REGEX: same-site URLs (path + query) that don't match are never fetched.
 * The same site can appear on several lines to start crawling from several URLs.
 */
export function loadSeeds(db: DB, file: string): number {
  const lines = readFileSync(file, 'utf8').split('\n');
  let n = 0;
  tx(db, () => {
    const insSeed = db.prepare(`INSERT INTO seeds (site, weight, cap, note, hub, only, list) VALUES (?, ?, ?, ?, ?, ?, NULL)
      ON CONFLICT(site) DO UPDATE SET weight = excluded.weight, cap = excluded.cap, note = excluded.note,
        hub = excluded.hub, only = excluded.only, list = NULL`);
    const enqueue = db.prepare(`INSERT INTO frontier (url, site, hops, via, priority, added_at)
      SELECT ?, ?, 0, NULL, ?, ? WHERE NOT EXISTS (SELECT 1 FROM pages WHERE url = ? AND coalesce(status, 0) != 599)
      ON CONFLICT(url) DO UPDATE SET hops = 0, priority = max(priority, excluded.priority)`);
    for (const raw of lines) {
      const [entry, note = ''] = raw.split('#').map((s) => s.trim());
      if (!entry) continue;
      const [target, ...opts] = entry.split(/\s+/);
      const weight = Number(opts.find((o) => /^[\d.]+$/.test(o)) ?? 1) || 1;
      const cap = Number(opts.find((o) => o.startsWith('cap='))?.slice(4)) || null;
      const hub = opts.includes('hub') ? 1 : 0;
      const only = opts.find((o) => o.startsWith('only='))?.slice(5) || null;
      const url = new URL(/^https?:\/\//.test(target) ? target : `https://${target}`);
      const site = siteOf(url);
      insSeed.run(site, weight, cap, note || null, hub, only);
      enqueue.run(url.href, site, Math.min(weight, 1), Date.now(), url.href);
      n++;
    }
  });
  return n;
}

/**
 * Import a long list of sites (one URL per line, e.g. blog feed URLs) as seeds that
 * share one weight between them, so a 40,000-site list counts as much as `weight`
 * hand-picked seeds, not 40,000. Hosts listed 3+ times are platforms (medium.com,
 * substack.com…) and are skipped, since seeding them would trust everyone on them.
 */
export function importSeedList(db: DB, lines: string[], list: string, weight: number, cap: number) {
  const bySite = new Map<string, string[]>();
  const feedsBySite = new Map<string, string[]>();  // list lines are often feed URLs; keep them for polling
  for (const line of lines) {
    const raw = line.split('#')[0].trim();
    if (!/^https?:\/\//i.test(raw)) continue;
    try {
      const u = new URL(raw);
      const site = siteOf(u);
      bySite.set(site, [...(bySite.get(site) ?? []), `${u.origin}/`]);
      feedsBySite.set(site, [...(feedsBySite.get(site) ?? []), u.href]);
    } catch {
      // skip malformed lines
    }
  }
  const platforms = [...bySite].filter(([, urls]) => urls.length >= 3).map(([s]) => s);
  for (const p of platforms) bySite.delete(p);
  const handPicked = new Set((db.prepare('SELECT site FROM seeds WHERE list IS NULL').all() as { site: string }[]).map((r) => r.site));
  const sites = [...bySite].filter(([site]) => !handPicked.has(site));
  const each = weight / Math.max(sites.length, 1);

  tx(db, () => {
    db.prepare('DELETE FROM seeds WHERE list = ?').run(list);
    const ins = db.prepare(`INSERT INTO seeds (site, weight, cap, note, list) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(site) DO NOTHING`);
    const enqueue = db.prepare(`INSERT OR IGNORE INTO frontier (url, site, hops, via, priority, added_at)
      SELECT ?, ?, 0, NULL, ?, ? WHERE NOT EXISTS (SELECT 1 FROM pages WHERE url = ?)`);
    const now = Date.now();
    const insFeed = db.prepare('INSERT OR IGNORE INTO feeds (url, site) VALUES (?, ?)');
    for (const [site, urls] of sites) {
      ins.run(site, each, cap, list, list);
      enqueue.run(urls[0], site, each, now, urls[0]);
      for (const f of feedsBySite.get(site) ?? []) {
        if (/(feed|rss|atom|\.xml)/i.test(f)) insFeed.run(f, site);
      }
    }
  });
  return { sites: sites.length, platforms, skippedHandPicked: bySite.size - sites.length };
}

export interface CrawlOptions extends Partial<IndexerOptions> {
  maxPages: number;
  concurrency: number;
  delayMs: number;
  log?: (line: string) => void;
}

interface FrontierRow { url: string; site: string; hops: number; via: string | null }

/** Breadth-first (by hop count) crawl, one request at a time per host. */
export async function crawl(db: DB, opts: CrawlOptions): Promise<{ fetched: number; indexed: number }> {
  const indexer = new Indexer(db, opts);
  const polite = new Politeness(opts.delayMs);
  const log = opts.log ?? (() => {});
  const inflight = new Map<string, Promise<void>>();  // host -> task
  let fetched = 0;
  let indexed = 0;
  let started = 0;

  // A few URLs per site per round: click-boosted first, then the most trusted (priority),
  // then fewest hops, links from article text before navigation links, and oldest.
  const nextBatch = db.prepare(`
    SELECT url, site, hops, via FROM (
      SELECT *, row_number() OVER (PARTITION BY site ORDER BY boost DESC, priority DESC, hops, content DESC, added_at) AS rn
      FROM frontier
    ) WHERE rn <= 3 ORDER BY boost DESC, priority DESC, rn, hops, content DESC, added_at LIMIT 3000`);
  const dequeue = db.prepare('DELETE FROM frontier WHERE url = ?');
  const dropSite = db.prepare('DELETE FROM frontier WHERE site = ?');

  // AbortSignal.timeout() timers don't keep Node alive; without this a stalled fetch
  // can let the process exit mid-crawl.
  const keepAlive = setInterval(() => {}, 1000);

  // Picking candidates scans the whole queue, so a batch is reused until it runs low or goes stale.
  let batch: FrontierRow[] = [];
  let batchAt = 0;
  const startedUrls = new Set<string>();

  while (started < opts.maxPages) {
    if (batch.length < opts.concurrency * 4 || Date.now() - batchAt > 15_000) {
      batch = (nextBatch.all() as unknown as FrontierRow[]).filter((r) => !startedUrls.has(r.url));
      batchAt = Date.now();
    }
    if (batch.length === 0 && inflight.size === 0) break;

    for (const item of [...batch]) {
      if (inflight.size >= opts.concurrency || started >= opts.maxPages) break;
      if (!indexer.hasRoom(item.site)) {
        dropSite.run(item.site);
        batch.splice(batch.indexOf(item), 1);
        continue;
      }
      const host = new URL(item.url).host;
      if (inflight.has(host) || !polite.isFree(host)) continue;

      dequeue.run(item.url);
      batch.splice(batch.indexOf(item), 1);
      startedUrls.add(item.url);
      started++;
      const task = indexer.crawl(item.url, item.hops, item.via, polite)
        .then((r) => {
          if (r.status) fetched++;
          if (r.indexed) indexed++;
          const tag = r.indexed ? 'ok ' : r.reason === 'site cap reached' ? 'cap' : 'skip';
          log(`[${tag}] h${item.hops} ${r.status || '---'} ${item.url}${r.reason ? `  (${r.reason})` : ''}`);
        })
        .catch((err) => log(`[err] ${item.url}  ${(err as Error).message}`))
        .finally(() => inflight.delete(host));
      inflight.set(host, task);
    }

    if (inflight.size >= opts.concurrency || batch.length === 0) {
      await Promise.race([...inflight.values(), sleep(1000)]);
    } else {
      await sleep(150);
    }
  }
  await Promise.all(inflight.values());
  clearInterval(keepAlive);
  return { fetched, indexed };
}
