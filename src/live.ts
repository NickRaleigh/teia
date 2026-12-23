import { type DB, siteOf } from './db.ts';
import { type Politeness, USER_AGENT } from './fetch.ts';
import { expandQuery, guideAvailable, guideModel, pickLinks, type LinkCandidate } from './guide.ts';
import type { Indexer } from './indexer.ts';
import { escapeHtml, search, type Result } from './search.ts';
import { skipSite } from './extract.ts';
import { marginalia, SOURCE_LABELS, sourceEnabled, wiby, type SourceName, type SourceResult } from './sources.ts';

export type LiveEvent =
  | { type: 'status'; text: string }
  | { type: 'terms'; terms: string[]; model: string }
  | { type: 'results'; source: 'related' | 'fetched' | SourceName; label: string; results: LiveResult[] }
  | { type: 'done'; ms: number };

export type LiveResult = Pick<Result, 'url' | 'title' | 'snippet' | 'site'> & Partial<Result>;

/**
 * Everything that happens after the instant index results are shown:
 * widen the query, ask Wikipedia, and fetch promising unexplored outlinks of the
 * top results. Every page fetched here is indexed, so the index grows where people search.
 */
export async function* live(
  db: DB, indexer: Indexer, polite: Politeness, q: string, shown: Set<string>, signal: AbortSignal,
): AsyncGenerator<LiveEvent> {
  const t0 = Date.now();
  const fresh = (rs: LiveResult[]) => rs.filter((r) => !shown.has(r.url) && shown.add(r.url));

  const hasModel = await guideAvailable();
  const termsP = hasModel ? expandQuery(q) : Promise.resolve([]);
  const wikiP = sourceEnabled('wikipedia') ? wikipedia(q).catch(() => []) : Promise.resolve([]);
  // Other independent engines, asked in parallel. Each sees the query; each can be turned off.
  const others = ([['wiby', wiby], ['marginalia', marginalia]] as const)
    .filter(([name]) => sourceEnabled(name))
    .map(([name, fn]) => fn(q).then(
      (results) => ({ name, results, error: null as string | null }),
      (err: Error) => ({ name, results: [] as SourceResult[], error: err.message }),
    ));

  // 1. Wikipedia's own search. The top articles are indexed right away, so their
  //    external links (references, "External links") can be followed in step 3.
  const wikiAll = await wikiP;
  const wiki = fresh(wikiAll);
  if (signal.aborted) return;
  if (wiki.length) yield { type: 'results', source: 'wikipedia', label: 'From Wikipedia', results: wiki };
  const wikiCrawls = wikiAll.slice(0, 3).map((w) => indexer.crawl(w.url, 0, null, polite).catch(() => null));
  for (const w of wikiAll.slice(3)) void indexer.crawl(w.url, 0, null, polite).catch(() => {});

  // 1b. Wiby and Marginalia. Their pages get indexed, but another engine's opinion is not a
  //     vouch: they start with no trust and are crawled no further, so they only rise if a
  //     site you trust links to them.
  for (const src of await Promise.all(others)) {
    if (signal.aborted) return;
    if (src.error === 'rate limited') yield { type: 'status', text: `${src.name} is rate-limited right now (shared public key).` };
    const results = fresh(src.results);
    if (results.length) yield { type: 'results', source: src.name, label: SOURCE_LABELS[src.name], results };
    for (const r of src.results) void indexer.crawl(r.url, indexer.opts.maxHops, null, polite).catch(() => {});
  }

  // 2. Related terms from the local model, re-run against the index. On a slow machine the
  //    model can take ~20s, so don't hold everything else up: wait briefly, and if the terms
  //    aren't ready, carry on and add them at the end.
  if (hasModel) yield { type: 'status', text: `Asking ${guideModel()} for related terms…` };
  let terms: string[] = [];
  let termsShown = false;
  const showTerms = function* (t: string[]): Generator<LiveEvent> {
    termsShown = true;
    if (!t.length) return;
    yield { type: 'terms', terms: t, model: guideModel()! };
    const related = fresh(search(db, q, { extraTerms: t, limit: 10 }));
    if (related.length) yield { type: 'results', source: 'related', label: `Also matching ${t.join(', ')}`, results: related };
  };
  const early = await Promise.race([termsP, new Promise<null>((r) => setTimeout(() => r(null), 6000))]);
  if (signal.aborted) return;
  if (early) {
    terms = early;
    yield* showTerms(terms);
  }

  if (wikiCrawls.length) yield { type: 'status', text: 'Reading the top Wikipedia articles for their sources…' };
  await Promise.race([Promise.all(wikiCrawls), new Promise((r) => setTimeout(r, 6000))]);
  if (signal.aborted) return;
  const wikiIds = wikiAll.slice(0, 3).flatMap((w) => {
    const row = db.prepare('SELECT id FROM pages WHERE url = ?').get(w.url) as { id: number } | undefined;
    return row ? [row.id] : [];
  });

  // 3. Follow unexplored outlinks from the best index results and those Wikipedia articles.
  const top = search(db, q, { extraTerms: terms, limit: 10 });
  const candidates = outlinkCandidates(db, [...wikiIds, ...top.map((r) => r.id)], indexer.seeds);
  if (candidates.length === 0) {
    if (!termsShown && hasModel) yield* showTerms(await Promise.race([termsP, new Promise<string[]>((r) => setTimeout(() => r([]), 30_000))]));
    yield { type: 'done', ms: Date.now() - t0 };
    return;
  }

  const modelPicks = hasModel && (process.env.TEIA_OLLAMA_TASKS ?? 'terms,links').includes('links');
  yield { type: 'status', text: modelPicks ? `Asking ${guideModel()} which of ${candidates.length} unexplored links to follow…` : `Choosing from ${candidates.length} unexplored links…` };
  const { picks, by } = await pickLinks(q, candidates, 8);
  if (signal.aborted) return;
  yield { type: 'status', text: `Fetching ${picks.length} pages${by === 'model' ? ` picked by ${guideModel()}` : ''}…` };

  const crawls = picks.map((c) =>
    indexer.crawl(c.url, indexer.hopsFor(c.url, c.fromHops, c.fromSite), c.via, polite).catch(() => null),
  );
  // Show whatever arrives within the budget. Slower fetches still finish and get indexed for next time.
  const settled = await Promise.race([
    Promise.all(crawls),
    new Promise<null>((r) => setTimeout(() => r(null), 12_000)),
  ]);
  if (signal.aborted) return;
  const ids = (settled ?? []).flatMap((r) => (r?.indexed && r.id ? [r.id] : []));
  if (settled === null) yield { type: 'status', text: 'Some pages are still loading; they will be in the index next time.' };

  const fetched = ids.length ? fresh(search(db, q, { ids, extraTerms: terms, limit: 10 })) : [];
  if (fetched.length) yield { type: 'results', source: 'fetched', label: 'Fetched just now', results: fetched };
  else yield { type: 'status', text: `Fetched ${ids.length} new pages; none matched closely enough.` };

  // Terms that weren't ready earlier.
  if (!termsShown && hasModel && !signal.aborted) {
    yield* showTerms(await Promise.race([termsP, new Promise<string[]>((r) => setTimeout(() => r([]), 30_000))]));
  }
  yield { type: 'done', ms: Date.now() - t0 };
}

type Candidate = LinkCandidate & { via: string; fromHops: number; fromSite: string };

function outlinkCandidates(db: DB, ids: number[], seeds: Map<string, number>): Candidate[] {
  if (ids.length === 0) return [];
  const rows = db.prepare(`
    SELECT l.dst_url AS url, coalesce(l.anchor, '') AS anchor, coalesce(p.title, p.url) AS fromTitle,
           p.url AS via, p.hops AS fromHops, p.site AS fromSite
    FROM links l JOIN pages p ON p.id = l.src_id
    WHERE l.src_id IN (${ids.map(Number).join(',')})
      AND NOT EXISTS (SELECT 1 FROM pages x WHERE x.url = l.dst_url)
    -- links in article text first, and links to other sites before internal ones
    ORDER BY (l.dst_url NOT LIKE 'https://' || p.site || '%' AND l.dst_url NOT LIKE 'https://www.' || p.site || '%') DESC, l.content DESC
    LIMIT 2000`).all() as unknown as Candidate[];
  const seen = new Set<string>();
  return rows.filter((r) => {
    if (seen.has(r.url)) return false;
    seen.add(r.url);
    const site = siteOf(r.url);
    r.external = site !== r.fromSite;
    return !skipSite(site, seeds);
  });
}

async function wikipedia(q: string): Promise<LiveResult[]> {
  const api = new URL('https://en.wikipedia.org/w/api.php');
  api.search = new URLSearchParams({ action: 'query', list: 'search', srsearch: q, srlimit: '5', format: 'json' }).toString();
  const res = await fetch(api, { headers: { 'user-agent': USER_AGENT }, signal: AbortSignal.timeout(6000) });
  const json = (await res.json()) as { query?: { search?: { title: string; snippet: string }[] } };
  return (json.query?.search ?? []).map((s) => ({
    url: `https://en.wikipedia.org/wiki/${encodeURIComponent(s.title.replaceAll(' ', '_'))}`,
    title: s.title,
    site: 'en.wikipedia.org',
    // Wikipedia marks matches with <span class="searchmatch">; keep only those, as <mark>.
    snippet: escapeHtml(
      s.snippet
        .replace(/<span class="searchmatch">(.*?)<\/span>/g, '\u0001$1\u0002')
        .replace(/<[^>]*>/g, '')
        .replace(/&quot;/g, '"').replace(/&#039;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'),
    ).replaceAll('\u0001', '<mark>').replaceAll('\u0002', '</mark>') + '…',
  }));
}
