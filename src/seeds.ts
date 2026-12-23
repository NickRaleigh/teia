import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { type DB, siteOf, tx } from './db.ts';
import type { Politeness } from './fetch.ts';
import type { Indexer } from './indexer.ts';
import { computeTrust } from './trust.ts';

/**
 * Managing trusted seed sites at runtime (from the web UI). The database is
 * what the engine uses; seeds.txt is kept in sync so the list survives a rebuild.
 */

// seeds.txt holds the shared defaults; your own additions go to seeds.local.txt (git-ignored).
// In Docker, TEIA_SEEDS points at a single private copy in /data, used for both.
export const SEEDS_FILE = process.env.TEIA_SEEDS ?? 'seeds.txt';
export const LOCAL_SEEDS_FILE = process.env.TEIA_SEEDS ?? 'seeds.local.txt';

export interface SeedInfo { site: string; weight: number; cap: number | null; note: string | null; hub?: number; pages: number }

/** Hand-picked seeds (imported lists are summarised separately by listSeedLists). */
export function listSeeds(db: DB): SeedInfo[] {
  return db.prepare(`
    SELECT s.site, s.weight, s.cap, s.note, s.hub,
           (SELECT count(*) FROM pages p WHERE p.site = s.site AND p.status BETWEEN 200 AND 299) AS pages
    FROM seeds s WHERE s.list IS NULL ORDER BY s.site`).all() as unknown as SeedInfo[];
}

export function listSeedLists(db: DB): { list: string; sites: number; weight: number; pages: number }[] {
  return db.prepare(`
    SELECT s.list, count(*) AS sites, sum(s.weight) AS weight,
           (SELECT count(*) FROM pages p JOIN seeds x ON x.site = p.site
            WHERE x.list = s.list AND p.status BETWEEN 200 AND 299) AS pages
    FROM seeds s WHERE s.list IS NOT NULL GROUP BY s.list ORDER BY s.list`).all() as never;
}

export function removeSeedList(db: DB, indexer: Indexer, list: string): number {
  const n = tx(db, () => {
    db.prepare('UPDATE pages SET hops = 1 WHERE site IN (SELECT site FROM seeds WHERE list = ?)').run(list);
    db.prepare('DELETE FROM frontier WHERE hops = 0 AND site IN (SELECT site FROM seeds WHERE list = ?)').run(list);
    return Number(db.prepare('DELETE FROM seeds WHERE list = ?').run(list).changes);
  });
  indexer.reloadSeeds();
  return n;
}

export function parseSite(input: string): { site: string; url: string } {
  const raw = input.trim();
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    url = new URL('https://invalid');
  }
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(url.hostname)) throw new Error(`"${input}" doesn't look like a website address, e.g. example.org`);
  return { site: siteOf(url), url: `${url.origin}/` };
}

export function addSeed(db: DB, indexer: Indexer, input: string, weight = 1, note: string | null = null): SeedInfo {
  const { site, url } = parseSite(input);
  weight = Math.min(Math.max(Number(weight) || 1, 0.1), 5);
  tx(db, () => {
    // Adding a site by hand promotes it out of any imported list it was part of.
    db.prepare(`INSERT INTO seeds (site, weight, note) VALUES (?, ?, ?)
      ON CONFLICT(site) DO UPDATE SET weight = excluded.weight,
        note = coalesce(excluded.note, CASE WHEN list IS NOT NULL THEN NULL ELSE note END),  -- a list's name isn't a note
        cap = CASE WHEN list IS NOT NULL THEN NULL ELSE cap END, list = NULL`).run(site, weight, note);
    db.prepare('UPDATE pages SET hops = 0 WHERE site = ?').run(site);
    db.prepare(`INSERT INTO frontier (url, site, hops, via, content, priority, added_at) VALUES (?, ?, 0, NULL, 1, ?, ?)
      ON CONFLICT(url) DO UPDATE SET hops = 0, priority = max(priority, excluded.priority)`).run(url, site, Math.min(weight, 1), Date.now());
    db.prepare('UPDATE frontier SET hops = 0 WHERE site = ?').run(site);
  });
  indexer.reloadSeeds();
  const saved = listSeeds(db).find((s) => s.site === site)!;
  writeSeedLine(site, `${site}${weight !== 1 ? ` ${weight}` : ''}${' '.repeat(Math.max(1, 30 - site.length))}# ${saved.note ?? 'added from the web UI'}`);
  return saved;
}

export function removeSeed(db: DB, indexer: Indexer, site: string): boolean {
  const removed = db.prepare('DELETE FROM seeds WHERE site = ?').run(site).changes > 0;
  if (!removed) return false;
  // Its pages keep what they've earned from other links at the next trust run, but lose seed status.
  db.prepare('UPDATE pages SET hops = 1 WHERE site = ?').run(site);
  indexer.reloadSeeds();
  writeSeedLine(site, null);
  return true;
}

/**
 * Replace (or remove, when line is null) a site's entry, keeping comments and order: in
 * whichever seed file already lists it, otherwise appended to the local file.
 */
function writeSeedLine(site: string, line: string | null) {
  for (const file of new Set([LOCAL_SEEDS_FILE, SEEDS_FILE])) {
    if (writeSeedLineIn(file, site, line, false)) return;
  }
  if (line !== null) writeSeedLineIn(LOCAL_SEEDS_FILE, site, line, true);
}

function writeSeedLineIn(file: string, site: string, line: string | null, append: boolean): boolean {
  const lines = existsSync(file) ? readFileSync(file, 'utf8').split('\n') : [];
  const matches = (l: string) => {
    const entry = l.split('#')[0].trim().split(/\s+/)[0];
    if (!entry) return false;
    try {
      return parseSite(entry).site === site;
    } catch {
      return false;
    }
  };
  const i = lines.findIndex(matches);
  if (i < 0 && !append) return false;
  if (i >= 0) {
    if (line === null) lines.splice(i, 1);
    else if (lines[i].split('#')[0].trim().split(/\s+/).some((t) => t.startsWith('cap='))) {
      // keep a hand-set cap= on that line, just update the weight/note
      lines[i] = line.replace(/\s+#/, ` ${lines[i].match(/cap=\d+/)![0]}  #`);
    } else lines[i] = line;
  } else if (line !== null) {
    while (lines.length && lines.at(-1) === '') lines.pop();
    lines.push(line, '');
  }
  writeFileSync(file, lines.join('\n'));
  return true;
}

/**
 * Crawl a newly trusted site a little right away (homepage plus a few of its pages)
 * so it shows up in results, then recompute trust. The CLI crawler does the rest later.
 */
export async function quickCrawl(db: DB, indexer: Indexer, polite: Politeness, site: string, pages = 10): Promise<number> {
  const next = db.prepare('SELECT url, hops, via FROM frontier WHERE site = ? ORDER BY content DESC, added_at LIMIT 1');
  const dequeue = db.prepare('DELETE FROM frontier WHERE url = ?');
  let indexed = 0;
  for (let i = 0; i < pages * 2 && indexed < pages; i++) {
    const row = next.get(site) as { url: string; hops: number; via: string | null } | undefined;
    if (!row) break;
    dequeue.run(row.url);
    const r = await indexer.crawl(row.url, row.hops, row.via, polite).catch(() => null);
    if (r?.indexed) indexed++;
  }
  computeTrust(db);
  return indexed;
}
