import { type DB, tx } from './db.ts';

export interface TrustOptions {
  damping: number;       // probability of following a link vs. jumping back to a seed
  iterations: number;
  sameSiteWeight: number; // links within a site count for less, so sites can't inflate themselves
  chromeWeight: number;   // nav/footer links count for less than links in the article text
}

/**
 * TrustRank (Gyöngyi, Garcia-Molina & Pedersen, 2004): PageRank where the
 * random surfer only ever teleports back to the hand-picked seed sites.
 * Trust decays with every hop away from them.
 */
export function computeTrust(db: DB, opts: Partial<TrustOptions> = {}): { pages: number; links: number } {
  const { damping = 0.85, iterations = 40, sameSiteWeight = 0.3, chromeWeight = 0.3 } = opts;

  const pages = db.prepare(
    'SELECT id, url, site, hops FROM pages WHERE status BETWEEN 200 AND 299',
  ).all() as { id: number; url: string; site: string; hops: number }[];
  const n = pages.length;
  if (n === 0) return { pages: 0, links: 0 };

  const idx = new Map<string, number>();
  const idIdx = new Map<number, number>();
  pages.forEach((p, i) => { idx.set(p.url, i); idIdx.set(p.id, i); });

  // Teleport vector: each seed site's weight is spread across its pages.
  const seedWeights = new Map(
    (db.prepare('SELECT site, weight FROM seeds').all() as { site: string; weight: number }[]).map((s) => [s.site, s.weight]),
  );
  const perSite = new Map<string, number>();
  for (const p of pages) if (seedWeights.has(p.site)) perSite.set(p.site, (perSite.get(p.site) ?? 0) + 1);
  const teleport = new Float64Array(n);
  let total = 0;
  pages.forEach((p, i) => {
    const w = seedWeights.get(p.site);
    if (w) { teleport[i] = w / perSite.get(p.site)!; total += teleport[i]; }
  });
  if (total === 0) return { pages: n, links: 0 };
  for (let i = 0; i < n; i++) teleport[i] /= total;

  // Weighted edge list between crawled pages.
  const src: number[] = [];
  const dst: number[] = [];
  const w: number[] = [];
  const outWeight = new Float64Array(n);
  for (const l of db.prepare('SELECT src_id, dst_url, content FROM links').iterate() as Iterable<{ src_id: number; dst_url: string; content: number }>) {
    const s = idIdx.get(l.src_id);
    const d = idx.get(l.dst_url);
    if (s === undefined || d === undefined || s === d) continue;
    const weight = (pages[s].site === pages[d].site ? sameSiteWeight : 1) * (l.content ? 1 : chromeWeight);
    src.push(s); dst.push(d); w.push(weight);
    outWeight[s] += weight;
  }

  let t = Float64Array.from(teleport);
  for (let it = 0; it < iterations; it++) {
    const next = new Float64Array(n);
    let leaked = 0;  // mass from pages with no crawled outlinks returns to the seeds
    for (let i = 0; i < n; i++) if (outWeight[i] === 0) leaked += t[i];
    for (let e = 0; e < src.length; e++) next[dst[e]] += (damping * t[src[e]] * w[e]) / outWeight[src[e]];
    for (let i = 0; i < n; i++) next[i] += ((1 - damping) + damping * leaked) * teleport[i];
    t = next;
  }

  // Scores span orders of magnitude; store a log-scaled 0..1 value.
  let max = 0;
  let min = Infinity;
  for (const v of t) if (v > 0) { max = Math.max(max, v); min = Math.min(min, v); }
  const lo = Math.log(min);
  const span = Math.log(max) - lo || 1;

  tx(db, () => {
    db.prepare('UPDATE pages SET trust = 0').run();
    const upd = db.prepare('UPDATE pages SET trust = ? WHERE id = ?');
    pages.forEach((p, i) => upd.run(t[i] > 0 ? (Math.log(t[i]) - lo) / span : 0, p.id));
  });
  return { pages: n, links: src.length };
}
