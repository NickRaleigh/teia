import { type DB, siteOf, tx } from './db.ts';
import { extract, skipSite } from './extract.ts';
import type { Politeness } from './fetch.ts';

export interface IndexerOptions {
  maxHops: number;   // how many cross-site hops from a seed to follow
  seedCap: number;   // max pages per seed site
  siteCap: number;   // max pages per non-seed site
}

export const DEFAULTS: IndexerOptions = { maxHops: 1, seedCap: 150, siteCap: 15 };

export interface CrawlResult {
  id?: number;
  url: string;
  status: number;
  indexed: boolean;
  reason?: string;
}

/** Fetches, extracts and stores pages, and queues their outlinks. */
export class Indexer {
  readonly db: DB;
  readonly opts: IndexerOptions;
  readonly seeds = new Map<string, number>();
  private seedCaps = new Map<string, number>();
  private hubs = new Set<string>();
  private onlyRules = new Map<string, RegExp>();
  private siteCounts = new Map<string, number>();

  constructor(db: DB, opts: Partial<IndexerOptions> = {}) {
    this.db = db;
    this.opts = { ...DEFAULTS, ...opts };
    this.reloadSeeds();
    for (const r of db.prepare('SELECT site, count(*) AS n FROM pages GROUP BY site').all() as { site: string; n: number }[]) {
      this.siteCounts.set(r.site, r.n);
    }
  }

  /** Re-read seed settings from the database (after seeds are added or removed while running). */
  reloadSeeds() {
    this.seeds.clear();
    this.seedCaps.clear();
    this.hubs.clear();
    this.onlyRules.clear();
    const rows = this.db.prepare('SELECT site, weight, cap, hub, only FROM seeds').all() as
      { site: string; weight: number; cap: number | null; hub: number; only: string | null }[];
    for (const r of rows) {
      this.seeds.set(r.site, r.weight);
      if (r.cap) this.seedCaps.set(r.site, r.cap);
      if (r.hub) this.hubs.add(r.site);
      if (r.only) {
        try {
          this.onlyRules.set(r.site, new RegExp(r.only));
        } catch {
          // an invalid rule is ignored rather than blocking the crawl
        }
      }
    }
  }

  /** A seed's only= rule: same-site URLs that don't match are never fetched. */
  allowedUrl(url: string): boolean {
    const u = new URL(url);
    const rule = this.onlyRules.get(siteOf(u));
    return !rule || rule.test(u.pathname + u.search);
  }

  capFor(site: string): number {
    return this.seedCaps.get(site) ?? (this.seeds.has(site) ? this.opts.seedCap : this.opts.siteCap);
  }

  hasRoom(site: string): boolean {
    return (this.siteCounts.get(site) ?? 0) < this.capFor(site);
  }

  hopsFor(targetUrl: string, fromHops: number, fromSite: string): number {
    const site = siteOf(targetUrl);
    if (this.seeds.has(site)) return 0;
    return site === fromSite ? fromHops : fromHops + 1;
  }

  /** Already fetched? Network failures (599) don't count, so those pages get retried when rediscovered. */
  isKnown(url: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM pages WHERE url = ? AND coalesce(status, 0) != 599').get(url);
  }

  async crawl(url: string, hops: number, via: string | null, polite: Politeness): Promise<CrawlResult> {
    const site = siteOf(url);
    if (!this.hasRoom(site)) return { url, status: 0, indexed: false, reason: 'site cap reached' };
    if (this.isKnown(url)) return { url, status: 0, indexed: false, reason: 'already indexed' };
    if (!this.allowedUrl(url)) return { url, status: 0, indexed: false, reason: "outside the seed's only= rule" };

    let page;
    try {
      page = await polite.fetch(url);
    } catch (err) {
      this.recordFailure(url, hops, via, 599);
      return { url, status: 599, indexed: false, reason: (err as Error).message };
    }
    if (!page) {
      this.recordFailure(url, hops, via, 403);
      return { url, status: 403, indexed: false, reason: 'blocked by robots.txt' };
    }
    if (!page.html) {
      this.recordFailure(url, hops, via, page.status);
      return { url, status: page.status, indexed: false, reason: 'not html' };
    }

    // A redirect may land on a different (possibly already indexed) URL.
    const finalUrl = page.url;
    if (finalUrl !== url) {
      if (this.isKnown(finalUrl)) return { url, status: page.status, indexed: false, reason: 'redirect to known page' };
      this.recordFailure(url, hops, via, 301);
    }

    let doc;
    try {
      doc = extract(page.html, finalUrl);
    } catch (err) {
      this.recordFailure(finalUrl, hops, via, 422);  // unparseable HTML
      return { url, status: 422, indexed: false, reason: `could not parse: ${(err as Error).message}` };
    }
    const finalSite = siteOf(finalUrl);
    const finalHops = this.seeds.has(finalSite) ? 0 : hops;

    const id = tx(this.db, () => {
      const known = this.db.prepare('SELECT trust FROM pages WHERE url = ? AND trust > 0').get(finalUrl) as { trust: number } | undefined;
      const trust = known?.trust ?? this.provisionalTrust(finalUrl, finalSite, finalHops);
      const row = this.db.prepare(`
        INSERT INTO pages (url, site, hops, via, status, title, description, image, trackers, trust, fetched_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(url) DO UPDATE SET
          status = excluded.status, title = excluded.title, description = excluded.description,
          image = excluded.image, trackers = excluded.trackers, fetched_at = excluded.fetched_at
        RETURNING id`,
      ).get(finalUrl, finalSite, finalHops, via, page.status, doc.title, doc.description, doc.image, doc.trackers, trust, Date.now()) as { id: number };

      this.db.prepare('DELETE FROM pages_fts WHERE rowid = ?').run(row.id);
      // Hub pages (link lists like HN's front page) are crawled for links but never shown as results.
      if (!doc.noindex && !this.hubs.has(finalSite)) {
        this.db.prepare('INSERT INTO pages_fts (rowid, title, body) VALUES (?, ?, ?)')
          .run(row.id, doc.title, [doc.description, doc.body].filter(Boolean).join('\n'));
      }

      // Seed sites' feeds are polled for new posts (see feeds.ts).
      if (this.seeds.has(finalSite) && !this.hubs.has(finalSite)) {
        const insFeed = this.db.prepare('INSERT OR IGNORE INTO feeds (url, site) VALUES (?, ?)');
        for (const f of doc.feeds) insFeed.run(f, finalSite);
      }

      if (!doc.nofollow) {
        const insLink = this.db.prepare('INSERT OR IGNORE INTO links (src_id, dst_url, anchor, content) VALUES (?, ?, ?, ?)');
        const enqueue = this.db.prepare(`
          INSERT INTO frontier (url, site, hops, via, content, priority, added_at)
          SELECT ?, ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM pages WHERE url = ?)
          ON CONFLICT(url) DO UPDATE SET hops = min(hops, excluded.hops), content = max(content, excluded.content),
            priority = max(priority, excluded.priority)`);
        const now = Date.now();
        // Seed sites vouch for everything they link to, including rel=nofollow links:
        // Wikipedia marks every citation nofollow, and those citations are the point.
        const vouches = this.seeds.has(finalSite);
        for (const link of doc.links) {
          if (link.nofollow && !vouches) continue;
          const content = link.content ? 1 : 0;
          insLink.run(row.id, link.url, link.anchor, content);
          const site = siteOf(link.url);
          const nextHops = this.hopsFor(link.url, finalHops, finalSite);
          if (nextHops <= this.opts.maxHops && !skipSite(site, this.seeds) && this.allowedUrl(link.url)) {
            // Links in article text carry the page's full trust into the queue; navigation links less.
            enqueue.run(link.url, site, nextHops, finalUrl, content, trust * (content ? 1 : 0.3), now, link.url);
          }
        }
      }
      return row.id;
    });

    this.siteCounts.set(finalSite, (this.siteCounts.get(finalSite) ?? 0) + 1);
    return { id, url: finalUrl, status: page.status, indexed: !doc.noindex && !this.hubs.has(finalSite) };
  }

  /**
   * Someone clicked through to this page. Queue its unexplored outlinks ahead of
   * everything else, allowing one hop beyond the usual limit. This steers what
   * gets crawled next. It never changes how results are ranked.
   */
  boostOutlinksOf(url: string): number {
    const page = this.db.prepare('SELECT id, site, hops FROM pages WHERE url = ?').get(url) as
      { id: number; site: string; hops: number } | undefined;
    if (!page) return 0;
    const links = this.db.prepare(`SELECT dst_url FROM links l WHERE src_id = ?
      AND NOT EXISTS (SELECT 1 FROM pages p WHERE p.url = l.dst_url) LIMIT 200`).all(page.id) as { dst_url: string }[];
    const up = this.db.prepare(`
      INSERT INTO frontier (url, site, hops, via, boost, priority, added_at)
      VALUES (?, ?, ?, ?, 1, (SELECT trust FROM pages WHERE url = ?), ?)
      ON CONFLICT(url) DO UPDATE SET boost = boost + 1, hops = min(hops, excluded.hops)`);
    let n = 0;
    tx(this.db, () => {
      for (const { dst_url } of links) {
        const hops = this.hopsFor(dst_url, page.hops, page.site);
        if (hops > this.opts.maxHops + 1 || !this.hasRoom(siteOf(dst_url)) || skipSite(siteOf(dst_url), this.seeds)) continue;
        up.run(dst_url, siteOf(dst_url), hops, url, url, Date.now());
        n++;
      }
    });
    return n;
  }

  /**
   * Until the next full TrustRank run, a new page inherits a discounted share
   * of the most trusted page linking to it.
   */
  private provisionalTrust(url: string, site: string, hops: number): number {
    // Hand-picked seeds start high; sites from a big shared-weight list start near zero.
    if (hops === 0 && this.seeds.has(site)) return 0.8 * Math.min(1, this.seeds.get(site)!);
    const r = this.db.prepare(
      'SELECT max(p.trust) AS t FROM links l JOIN pages p ON p.id = l.src_id WHERE l.dst_url = ?',
    ).get(url) as { t: number | null };
    return (r.t ?? 0) * 0.6;
  }

  private recordFailure(url: string, hops: number, via: string | null, status: number) {
    this.db.prepare(`
      INSERT INTO pages (url, site, hops, via, status, fetched_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(url) DO UPDATE SET status = excluded.status, fetched_at = excluded.fetched_at`,
    ).run(url, siteOf(url), hops, via, status, Date.now());
  }
}
