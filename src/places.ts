import { execFile } from 'node:child_process';
import { type DB, siteOf, tx } from './db.ts';
import { normalizeUrl } from './extract.ts';
import { escapeHtml } from './search.ts';

/**
 * Local places from Overture Maps (https://overturemaps.org): open POI data,
 * published monthly as GeoParquet. DuckDB reads only the row groups whose
 * bounding boxes overlap the requested area, so a city imports in seconds.
 */

const WORKER = new URL('./places-worker.ts', import.meta.url).pathname;
const BUCKET = 'https://overturemaps-us-west-2.s3.us-west-2.amazonaws.com';
export const ATTRIBUTION = 'Places data © Overture Maps Foundation';

export async function latestRelease(): Promise<string> {
  const res = await fetch(`${BUCKET}/?list-type=2&prefix=release/&delimiter=/`, { signal: AbortSignal.timeout(15000) });
  const releases = [...(await res.text()).matchAll(/<Prefix>release\/([^<]+)\/<\/Prefix>/g)].map((m) => m[1]).sort();
  if (!releases.length) throw new Error('could not list Overture releases');
  return releases.at(-1)!;
}

export type BBox = [number, number, number, number]; // minLon (W), minLat (S), maxLon (E), maxLat (N)

/** Areas larger than this (in square degrees, roughly a large county) are refused: too much to download. */
export const MAX_AREA_DEG2 = 1.5;

export interface PlaceRow {
  id: string; name: string; category: string | null; hierarchy: string | null; group: string | null;
  address: string | null; locality: string | null; website: string | null; phone: string | null;
  lon: number; lat: number; confidence: number;
}

/** Read the places inside a bounding box straight from Overture's public GeoParquet files. */
export async function fetchPlaces(bbox: BBox, minConfidence: number, release?: string): Promise<{ rows: PlaceRow[]; release: string; ms: number }> {
  const [x0, y0, x1, y1] = bbox.map(Number);
  if (![x0, y0, x1, y1].every(Number.isFinite) || !(x0 < x1 && y0 < y1)) throw new Error('bbox must be W,S,E,N with W < E and S < N');
  if ((x1 - x0) * (y1 - y0) > MAX_AREA_DEG2) throw new Error('That area is too large to import at once. Try a city or county.');
  release ??= await latestRelease();

  const t0 = Date.now();
  const raw = await new Promise<string>((resolve, reject) => {
    execFile(process.execPath, ['--disable-warning=ExperimentalWarning', WORKER, JSON.stringify({ bbox: [x0, y0, x1, y1], minConfidence, release })],
      { maxBuffer: 512 * 1024 * 1024, timeout: 10 * 60_000 },
      (err, stdout, stderr) => {
        if (err && (err as { signal?: string }).signal === 'SIGILL' || /Illegal instruction/.test(stderr)) {
          reject(new Error("This server's CPU can't run DuckDB (it needs AVX2), so places can't be imported here. Import them on a newer machine."));
        } else if (err) {
          reject(new Error(stderr.split('\n').find((l) => /Error/.test(l))?.trim() || err.message));
        } else resolve(stdout);
      });
  });
  const rows = (JSON.parse(raw) as PlaceRow[]).map((r) => ({
    ...r, lon: Number(r.lon), lat: Number(r.lat), confidence: Number(r.confidence),
  }));
  return { rows, release, ms: Date.now() - t0 };
}

/** Save places into the index. With queueWebsites, their homepages join the crawl one hop out. */
export function storePlaces(db: DB, rows: PlaceRow[], area: string, release: string, queueWebsites: boolean): { places: number; queued: number } {
  let queued = 0;
  tx(db, () => {
    const upsert = db.prepare(`
      INSERT INTO places (id, name, category, hierarchy, address, locality, website, phone, lon, lat, confidence, area, release)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name, category = excluded.category, hierarchy = excluded.hierarchy,
        address = excluded.address, locality = excluded.locality, website = excluded.website, phone = excluded.phone,
        lon = excluded.lon, lat = excluded.lat, confidence = excluded.confidence, area = excluded.area, release = excluded.release
      RETURNING rowid`);
    const delFts = db.prepare('DELETE FROM places_fts WHERE rowid = ?');
    const insFts = db.prepare('INSERT INTO places_fts (rowid, name, category, address) VALUES (?, ?, ?, ?)');
    const enqueue = db.prepare(`INSERT OR IGNORE INTO frontier (url, site, hops, via, content, added_at)
      SELECT ?, ?, 1, NULL, 1, ? WHERE NOT EXISTS (SELECT 1 FROM pages WHERE url = ?)`);

    for (const r of rows) {
      const website = r.website ? normalizeUrl(r.website, r.website) : null;
      const { rowid } = upsert.get(
        r.id, r.name, r.category, r.hierarchy, r.address, r.locality, website, r.phone,
        r.lon, r.lat, r.confidence, area, release,
      ) as { rowid: number };
      delFts.run(rowid);
      // Categories are snake_case paths; index them as words so "coffee" finds coffee_shop.
      insFts.run(rowid, r.name, (r.hierarchy ?? r.category ?? '').replace(/_/g, ' ').replace(/>/g, ' '),
        [r.address, r.locality].filter(Boolean).join(', '));
      if (queueWebsites && website) {
        enqueue.run(website, siteOf(website), Date.now(), website);
        queued++;
      }
    }
  });
  setActiveArea(db, area);
  return { places: rows.length, queued };
}

export interface ImportOptions {
  bbox: BBox;
  area: string;
  minConfidence: number;
  release?: string;
  queueWebsites: boolean;
  log?: (s: string) => void;
}

export async function importPlaces(db: DB, opts: ImportOptions) {
  const log = opts.log ?? (() => {});
  log(`querying Overture for ${opts.area}…`);
  const { rows, release, ms } = await fetchPlaces(opts.bbox, opts.minConfidence, opts.release);
  log(`fetched ${rows.length} places from release ${release} in ${(ms / 1000).toFixed(1)}s`);
  return { ...storePlaces(db, rows, opts.area, release, opts.queueWebsites), release };
}

// ---------- the web UI's place: flow: find an area, preview its data, then import ----------

export interface AreaCandidate { label: string; kind: string; bbox: BBox; areaDeg2: number; tooBig: boolean }

const geocodeCache = new Map<string, AreaCandidate[]>();

/**
 * Turn "springfield, il" into candidate areas using OpenStreetMap's Nominatim
 * (free, non-commercial; only the typed place name is sent).
 */
export async function findAreas(q: string): Promise<AreaCandidate[]> {
  const key = q.trim().toLowerCase();
  if (geocodeCache.has(key)) return geocodeCache.get(key)!;
  const url = new URL('https://nominatim.openstreetmap.org/search');
  url.search = new URLSearchParams({ q, format: 'jsonv2', limit: '6', addressdetails: '0' }).toString();
  const res = await fetch(url, {
    headers: { 'user-agent': 'teia/0.1 (self-hosted non-commercial search engine)', 'accept-language': 'en' },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`place lookup failed (${res.status})`);
  const hits = (await res.json()) as { display_name: string; boundingbox: string[]; addresstype?: string; type?: string }[];
  const seen = new Set<string>();
  const out = hits.flatMap((h) => {
    const [s, n, w, e] = h.boundingbox.map(Number);
    const bbox: BBox = [w, s, e, n];
    const areaDeg2 = (e - w) * (n - s);
    const id = bbox.map((v) => v.toFixed(3)).join();
    if (seen.has(id) || areaDeg2 <= 0) return [];
    seen.add(id);
    return [{ label: h.display_name, kind: (h.addresstype ?? h.type ?? 'place').replace(/_/g, ' '), bbox, areaDeg2, tooBig: areaDeg2 > MAX_AREA_DEG2 }];
  });
  geocodeCache.set(key, out);
  return out;
}

interface Preview { id: string; area: string; release: string; rows: PlaceRow[]; at: number }
const previews = new Map<string, Preview>();
const PREVIEW_FLOOR = 0.3; // fetch down to this confidence so the import step can choose a cutoff

export async function previewPlaces(bbox: BBox, area: string) {
  for (const [k, p] of previews) if (Date.now() - p.at > 30 * 60_000) previews.delete(k);
  const { rows, release, ms } = await fetchPlaces(bbox, PREVIEW_FLOOR);
  const id = crypto.randomUUID();
  previews.set(id, { id, area, release, rows, at: Date.now() });

  const groups = new Map<string, { n: number; examples: Map<string, number> }>();
  for (const r of rows) {
    const g = r.group ?? 'other';
    const entry = groups.get(g) ?? { n: 0, examples: new Map() };
    entry.n++;
    if (r.category) entry.examples.set(r.category, (entry.examples.get(r.category) ?? 0) + 1);
    groups.set(g, entry);
  }
  const order = [...groups.keys()].sort((a, b) => groups.get(b)!.n - groups.get(a)!.n);
  const atLeast = (c: number) => rows.filter((r) => r.confidence >= c).length;
  return {
    // One compact [group index, confidence, has website] per place, so the UI can count any selection exactly.
    points: rows.map((r) => [order.indexOf(r.group ?? 'other'), Math.round(r.confidence * 100) / 100, r.website ? 1 : 0]),
    id, area, release, ms,
    total: rows.length,
    withWebsite: rows.filter((r) => r.website).length,
    byConfidence: Object.fromEntries([0.3, 0.5, 0.6, 0.7, 0.8, 0.9].map((c) => [c, atLeast(c)])),
    groups: order.map((group) => {
      const g = groups.get(group)!;
      return { group, n: g.n, examples: [...g.examples].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([c]) => c) };
    }),
  };
}

export function commitPreview(db: DB, id: string, opts: { groups: string[]; minConfidence: number; queueWebsites: boolean }) {
  const p = previews.get(id);
  if (!p) throw new Error('That preview has expired. Run the place: search again.');
  if (!Array.isArray(opts.groups)) throw new Error('groups must be a list of category groups');
  const groups = new Set(opts.groups.map(String));
  const rows = p.rows.filter((r) => r.confidence >= opts.minConfidence && groups.has(r.group ?? 'other'));
  const result = storePlaces(db, rows, p.area, p.release, opts.queueWebsites);
  previews.delete(id);
  return { ...result, area: p.area };
}

export interface PlaceResult {
  id: string; name: string; category: string | null; hierarchy: string | null;
  address: string | null; locality: string | null; website: string | null; phone: string | null;
  lon: number; lat: number; confidence: number; relevance: number; score: number; nameHtml: string;
  km?: number;
}

export interface PlaceSearchOptions {
  limit?: number;
  near?: [number, number] | null;  // [lat, lon] from the searcher's browser; used for this request only
  sort?: 'near' | 'best';
}

/** Among places matching at least this share of the best match's score, "nearest" sorts by distance. */
const NEAR_MIN_SHARE = 0.3;

function km(a: [number, number], lat: number, lon: number): number {
  const rad = Math.PI / 180;
  const dLat = (lat - a[0]) * rad;
  const dLon = (lon - a[1]) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * rad) * Math.cos(lat * rad) * Math.sin(dLon / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}

export const PLACES_FORMULA = 'relevance × confidence';

// Words that signal local intent but don't describe the place itself.
const LOCAL_WORDS = /\b(near|nearby|me|around|close|closest|local|open|now|in|the|best)\b/gi;

// Filler words that say nothing about a place. Without this, "set up fstab linux"
// matched UPS stores ("ups" stems to "up").
const FILLER = new Set([
  'a', 'an', 'and', 'or', 'of', 'to', 'for', 'on', 'at', 'by', 'with', 'from', 'into', 'about', 'as', 'is', 'are', 'be',
  'how', 'what', 'why', 'when', 'where', 'which', 'who', 'do', 'does', 'did', 'can', 'could', 'should', 'would', 'will',
  'i', 'my', 'we', 'our', 'you', 'your', 'it', 'its', 'this', 'that', 'these', 'those', 'there', 'here',
  'set', 'up', 'setup', 'get', 'got', 'make', 'use', 'using', 'way', 'ways', 'vs', 'versus', 'not', 'no', 'yes',
  'guide', 'tutorial', 'example', 'examples', 'help', 'tips', 'best', 'good', 'top', 'list',
  'buy', 'find', 'need', 'want', 'looking', 'hours', 'price', 'prices', 'cheap', 'nearest', 'today', 'tonight',
]);

// ---------- areas: many can be stored, one is active (searched) at a time ----------

export function activeArea(db: DB): string | null {
  const row = db.prepare(`SELECT value FROM settings WHERE key = 'active_area'`).get() as { value: string } | undefined;
  if (row && db.prepare('SELECT 1 FROM places WHERE area = ? LIMIT 1').get(row.value)) return row.value;
  // Fall back to the most recently imported area, if any.
  const latest = db.prepare('SELECT area FROM places ORDER BY rowid DESC LIMIT 1').get() as { area: string } | undefined;
  return latest?.area ?? null;
}

export function setActiveArea(db: DB, area: string) {
  db.prepare(`INSERT INTO settings (key, value) VALUES ('active_area', ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(area);
}

export function listAreas(db: DB): { area: string; places: number; active: boolean }[] {
  const active = activeArea(db);
  return (db.prepare('SELECT area, count(*) AS places FROM places GROUP BY area ORDER BY area').all() as { area: string; places: number }[])
    .map((a) => ({ ...a, active: a.area === active }));
}

export function deleteArea(db: DB, area: string): number {
  return tx(db, () => {
    db.prepare('DELETE FROM places_fts WHERE rowid IN (SELECT rowid FROM places WHERE area = ?)').run(area);
    return Number(db.prepare('DELETE FROM places WHERE area = ?').run(area).changes);
  });
}

// A map pin for every match: [lat, lon, name, category, rank] (rank is 0-based, in score order).
export type Pin = [number, number, string, string | null, number];
const MAX_PINS = 1500;

export const NEAREST_FORMULA = `nearest first, among places scoring at least ${NEAR_MIN_SHARE * 100}% of the best match`;

export function searchPlaces(db: DB, q: string, opts: PlaceSearchOptions = {}): { places: PlaceResult[]; total: number; pins: Pin[]; sort: 'near' | 'best' } {
  const limit = opts.limit ?? 30;
  const near = opts.near ?? null;
  const sort = near && opts.sort !== 'best' ? 'near' : 'best';
  const area = activeArea(db);
  if (!area) return { places: [], total: 0, pins: [], sort };
  const words = (q.replace(LOCAL_WORDS, ' ').toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}'_-]*/gu) ?? [])
    .filter((w) => !FILLER.has(w));
  if (!words.length) return { places: [], total: 0, pins: [], sort };
  // Prefix-match longer words so "dentist" also finds "dentistry" and "pediatric_dentistry".
  const term = (w: string) => (w.length >= 4 ? `"${w}"*` : `"${w}"`);
  // Every remaining word must match: places are only shown when the whole query is about them.
  const and = words.map(term).join(' ');
  const query = (match: string) => db.prepare(`
    SELECT p.id, p.name, p.category, p.hierarchy, p.address, p.locality, p.website, p.phone, p.lon, p.lat, p.confidence,
           -bm25(places_fts, 6.0, 4.0, 1.0) AS relevance,
           highlight(places_fts, 0, '\u0001', '\u0002') AS nameHtml
    FROM places_fts JOIN places p ON p.rowid = places_fts.rowid
    WHERE places_fts MATCH ? AND p.area = ?
    ORDER BY bm25(places_fts, 6.0, 4.0, 1.0) LIMIT 500`).all(match, area) as unknown as PlaceResult[];

  let rows = query(and);

  // Category expansion: find the most specific category the query is about and include
  // every place in it (and its subcategories), however the place itself is named.
  const nodes = matchCategoryNodes(db, area, words);
  if (nodes.length) {
    const seen = new Set(rows.map((r) => r.id));
    // Expanded places rank as if they matched about as well as a typical text match.
    const typical = rows.length ? rows.map((r) => r.relevance).sort((a, b) => a - b)[Math.floor(rows.length / 2)] : 1;
    const where = nodes.map(() => `(hierarchy = ? OR hierarchy LIKE ? || ' > %')`).join(' OR ');
    const extra = db.prepare(`
      SELECT id, name, category, hierarchy, address, locality, website, phone, lon, lat, confidence,
             ? AS relevance, name AS nameHtml
      FROM places WHERE area = ? AND (${where})`,
    ).all(typical * 0.9, area, ...nodes.flatMap((n) => [n, n])) as unknown as PlaceResult[];
    rows = [...rows, ...extra.filter((r) => !seen.has(r.id))];
  }

  let ranked: PlaceResult[] = rows
    .map((r) => ({ ...r, score: r.relevance * r.confidence, ...(near ? { km: km(near, r.lat, r.lon) } : {}) }))
    .sort((a, b) => b.score - a.score);
  if (sort === 'near' && ranked.length) {
    // Good matches nearest-first, then the weaker matches (also nearest-first) after them.
    const cutoff = ranked[0].score * NEAR_MIN_SHARE;
    const byKm = (a: PlaceResult, b: PlaceResult) => a.km! - b.km!;
    ranked = [...ranked.filter((r) => r.score >= cutoff).sort(byKm), ...ranked.filter((r) => r.score < cutoff).sort(byKm)];
  }
  const places = ranked.slice(0, limit).map((r) => ({
    ...r,
    nameHtml: escapeHtml(r.nameHtml).replaceAll('\u0001', '<mark>').replaceAll('\u0002', '</mark>'),
  }));
  const pins = ranked.slice(0, MAX_PINS).map((r, i): Pin => [r.lat, r.lon, r.name, r.category, i]);
  return { places, total: ranked.length, pins, sort };
}

/**
 * Overture categories form a tree ("health_care > outpatient_care_facility > dental_clinic").
 * A category path qualifies when every query word loosely matches some word along it; the
 * node chosen is the deepest one that matched, so "thai food" picks thai_restaurant (not
 * all of food_and_drink) and "dentist" picks dental_clinic. Top-level groups never qualify.
 */
const pathCache = new Map<string, { paths: string[]; at: number }>();

function matchCategoryNodes(db: DB, area: string, words: string[]): string[] {
  let cached = pathCache.get(area);
  if (!cached || Date.now() - cached.at > 60_000) {
    const paths = (db.prepare('SELECT DISTINCT hierarchy FROM places WHERE area = ? AND hierarchy IS NOT NULL')
      .all(area) as { hierarchy: string }[]).map((r) => r.hierarchy);
    cached = { paths, at: Date.now() };
    pathCache.set(area, cached);
  }
  const query = words.map((w) => ABBREVIATIONS[w] ?? w).filter((w) => w.length >= 3);
  if (!query.length) return [];

  const nodes = new Set<string>();
  for (const path of cached.paths) {
    const parts = path.split(' > ');
    let deepest = -1;
    const covered = query.every((w) => {
      const hit = parts.findLastIndex((part) => part.split('_').some((pw) => similar(w, pw)));
      if (hit > deepest) deepest = hit;
      return hit >= 0;
    });
    if (covered && deepest >= 1) nodes.add(parts.slice(0, deepest + 1).join(' > '));
  }
  // Drop nodes already covered by a broader selected node.
  return [...nodes].filter((n) => ![...nodes].some((m) => m !== n && n.startsWith(m + ' > ')));
}

// Everyday short forms that are too short to match category names on their own.
const ABBREVIATIONS: Record<string, string> = {
  vet: 'veterinarian', vets: 'veterinarian', doc: 'doctor', dr: 'doctor', er: 'emergency',
  pharma: 'pharmacy', auto: 'automotive', bike: 'bicycle', bikes: 'bicycle', cafe: 'coffee', mechanic: 'automotive', gas: 'gas_station', atm: 'atm',
};

/** Loose word match: dentist ≈ dental ≈ dentistry, orthodontist ≈ orthodontics, cafe ≈ cafes. */
function similar(a: string, b: string): boolean {
  if (a === b) return true;
  if (a.length < 3 || b.length < 3) return false;
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  const shorter = Math.min(a.length, b.length);
  return p === shorter ? shorter >= 4 : p >= 5 || (p >= 4 && p / shorter >= 0.6);
}

export function placeStats(db: DB): { places: number; area: string | null } {
  const area = activeArea(db);
  const n = area ? (db.prepare('SELECT count(*) AS n FROM places WHERE area = ?').get(area) as { n: number }).n : 0;
  return { places: n, area };
}
