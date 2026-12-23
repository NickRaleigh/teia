import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type DB = DatabaseSync;

export function openDb(path = process.env.TEIA_DB ?? 'data/teia.db'): DB {
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 10000;

    -- Hand-curated trusted sites. Trust flows outward from these.
    CREATE TABLE IF NOT EXISTS seeds (
      site   TEXT PRIMARY KEY,           -- host without leading "www."
      weight REAL NOT NULL DEFAULT 1,
      cap    INTEGER,                     -- page limit for this site (overrides --seed-cap)
      note   TEXT
    );

    CREATE TABLE IF NOT EXISTS pages (
      id          INTEGER PRIMARY KEY,
      url         TEXT UNIQUE NOT NULL,
      site        TEXT NOT NULL,
      hops        INTEGER NOT NULL,      -- cross-site hops from the nearest seed
      via         TEXT,                  -- the page that led us here (first discovery)
      status      INTEGER,
      title       TEXT,
      description TEXT,
      trackers    INTEGER NOT NULL DEFAULT 0,
      trust       REAL NOT NULL DEFAULT 0,  -- 0..1, from TrustRank (or provisional)
      fetched_at  INTEGER
    );
    CREATE INDEX IF NOT EXISTS pages_site ON pages(site);

    CREATE VIRTUAL TABLE IF NOT EXISTS pages_fts USING fts5(
      title, body, tokenize = 'porter unicode61'
    );

    CREATE TABLE IF NOT EXISTS links (
      src_id  INTEGER NOT NULL,
      dst_url TEXT NOT NULL,
      anchor  TEXT,
      content INTEGER NOT NULL DEFAULT 1, -- 1 if the link is in the page's main text, 0 if nav/footer chrome
      PRIMARY KEY (src_id, dst_url)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS links_dst ON links(dst_url);

    CREATE TABLE IF NOT EXISTS frontier (
      url      TEXT PRIMARY KEY,
      site     TEXT NOT NULL,
      hops     INTEGER NOT NULL,
      via      TEXT,
      boost    INTEGER NOT NULL DEFAULT 0,  -- bumped when people click through to the linking page
      content  INTEGER NOT NULL DEFAULT 1,  -- discovered in a page's main text (vs. navigation)
      added_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS frontier_order ON frontier(boost DESC, hops, content DESC, added_at);
    CREATE INDEX IF NOT EXISTS frontier_site_order ON frontier(site, boost DESC, hops, content DESC, added_at);

    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
    -- Local places imported from Overture Maps (see places.ts).

    CREATE TABLE IF NOT EXISTS places (
      id         TEXT PRIMARY KEY,         -- Overture GERS id, stable across releases
      name       TEXT NOT NULL,
      category   TEXT,                     -- e.g. coffee_shop
      hierarchy  TEXT,                     -- e.g. "food_and_drink > cafe > coffee_shop"
      address    TEXT,
      locality   TEXT,
      website    TEXT,
      phone      TEXT,
      lon        REAL NOT NULL,
      lat        REAL NOT NULL,
      confidence REAL NOT NULL,            -- Overture's 0..1 confidence that the place exists
      area       TEXT,                     -- label of the import it came from
      release    TEXT
    );
    CREATE INDEX IF NOT EXISTS places_area ON places(area);
    CREATE VIRTUAL TABLE IF NOT EXISTS places_fts USING fts5(
      name, category, address, tokenize = 'porter unicode61 remove_diacritics 2'
    );
  `);
  migrate(db);
  return db;
}

/** Add columns introduced after a database was created. */
function migrate(db: DB) {
  const has = (table: string, col: string) =>
    (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((c) => c.name === col);
  // hub: crawl the seed's pages for links but don't index them (e.g. news.ycombinator.com)
  if (!has('seeds', 'hub')) db.exec('ALTER TABLE seeds ADD COLUMN hub INTEGER NOT NULL DEFAULT 0');
  // only: regex on the URL path (plus query); same-site pages that don't match are never fetched
  if (!has('seeds', 'only')) db.exec('ALTER TABLE seeds ADD COLUMN only TEXT');
  // list: the imported list a seed came from (null = picked by hand); a list's weight is shared by its sites
  if (!has('seeds', 'list')) db.exec('ALTER TABLE seeds ADD COLUMN list TEXT');
  // priority: how much trust stands behind a queued URL (the linking page's trust, or the
  // seed's weight). The crawler takes high-priority URLs first, so hand-picked seeds and
  // what they link to aren't crowded out by a 47,000-site list.
  if (!has('frontier', 'priority')) {
    db.exec('ALTER TABLE frontier ADD COLUMN priority REAL NOT NULL DEFAULT 0');
    db.exec(`UPDATE frontier SET priority = coalesce(
      (SELECT min(s.weight, 1) FROM seeds s WHERE s.site = frontier.site AND frontier.hops = 0 AND frontier.via IS NULL),
      (SELECT p.trust FROM pages p WHERE p.url = frontier.via), 0)`);
  }
  db.exec('CREATE INDEX IF NOT EXISTS frontier_site_priority ON frontier(site, boost DESC, priority DESC, hops, content DESC, added_at)');
  db.exec('DROP INDEX IF EXISTS frontier_site_order');

  // Feeds of trusted sites, polled for new posts (see feeds.ts).
  db.exec(`
    CREATE TABLE IF NOT EXISTS feeds (
      url           TEXT PRIMARY KEY,
      site          TEXT NOT NULL,
      etag          TEXT,
      last_modified TEXT,
      polled_at     INTEGER,
      failures      INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS feeds_site ON feeds(site);
    CREATE TABLE IF NOT EXISTS posts (
      url       TEXT PRIMARY KEY,
      site      TEXT NOT NULL,
      title     TEXT NOT NULL,
      published INTEGER NOT NULL,        -- ms since epoch, from the feed
      feed      TEXT,
      added_at  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS posts_published ON posts(published DESC);
  `);
  // Preview images (og:image, feed thumbnails), served to the homepage through teia's image proxy.
  if (!has('pages', 'image')) db.exec('ALTER TABLE pages ADD COLUMN image TEXT');
  if (!has('posts', 'image')) db.exec('ALTER TABLE posts ADD COLUMN image TEXT');
  db.exec(`CREATE INDEX IF NOT EXISTS pages_image ON pages(image) WHERE image IS NOT NULL;
           CREATE INDEX IF NOT EXISTS posts_image ON posts(image) WHERE image IS NOT NULL;`);
  if (!has('seeds', 'feed_checked')) db.exec('ALTER TABLE seeds ADD COLUMN feed_checked INTEGER NOT NULL DEFAULT 0');
}

export function siteOf(url: string | URL): string {
  const host = (typeof url === 'string' ? new URL(url) : url).hostname.toLowerCase();
  return host.startsWith('www.') ? host.slice(4) : host;
}

export function tx<T>(db: DB, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
