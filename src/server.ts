import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import type { DB } from './db.ts';
import { Politeness } from './fetch.ts';
import { guideAvailable, guideModel, warmUp } from './guide.ts';
import { Indexer } from './indexer.ts';
import { live } from './live.ts';
import { explain, RANKING_FORMULA, search } from './search.ts';
import { activeArea, ATTRIBUTION, NEAREST_FORMULA, commitPreview, deleteArea, findAreas, listAreas, PLACES_FORMULA, placeStats, previewPlaces, searchPlaces, setActiveArea, type BBox } from './places.ts';
import { addSeed, listSeedLists, listSeeds, parseSite, quickCrawl, removeSeed, removeSeedList } from './seeds.ts';
import { computeTrust } from './trust.ts';
import type { IncomingMessage } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { listBangs, resolveBang } from './bangs.ts';
import { FRESH_FORMULA, freshPosts, justIndexed } from './feeds.ts';
import { imageKnown, proxyImage } from './images.ts';

// Changing the seed list or importing places is allowed from this machine, or anywhere with TEIA_ADMIN_TOKEN.
const ADMIN_TOKEN = process.env.TEIA_ADMIN_TOKEN;
const LOCAL_NAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * "From this machine" isn't enough on its own: any website open in your browser can also
 * send requests to localhost. So the request must also be addressed to localhost (stops DNS
 * rebinding) and, when the browser says where it came from, come from teia's own page.
 */
/** The request came from teia's own page (or no page at all), not from another website. */
function fromOwnPage(req: IncomingMessage): boolean {
  const host = req.headers.host ?? '';
  const origin = req.headers.origin;
  if (origin && origin !== `http://${host}` && origin !== `https://${host}`) return false;
  const site = req.headers['sec-fetch-site'];
  return !site || site === 'same-origin' || site === 'none';
}

function sameSiteRequest(req: IncomingMessage): boolean {
  const hostname = (req.headers.host ?? '').replace(/:\d+$/, '');
  return LOCAL_NAMES.has(hostname) && fromOwnPage(req);
}

function tokenMatches(given: unknown): boolean {
  if (!ADMIN_TOKEN || typeof given !== 'string') return false;
  const a = Buffer.from(given);
  const b = Buffer.from(ADMIN_TOKEN);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * With TEIA_ADMIN_TOKEN set (e.g. on a home server), editing needs the token, sent as a
 * custom header, which other websites can't attach. Without it, only this machine can edit.
 */
function canEdit(req: IncomingMessage): boolean {
  if (ADMIN_TOKEN) return tokenMatches(req.headers['x-teia-token']);
  const ip = req.socket.remoteAddress ?? '';
  const loopback = ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
  return loopback && sameSiteRequest(req);
}

/** The address people reach teia at, for OpenSearch links (works behind a reverse proxy). */
function baseUrl(req: IncomingMessage): string {
  const proto = String(req.headers['x-forwarded-proto'] ?? 'http').split(',')[0].trim();
  return `${proto === 'https' ? 'https' : 'http'}://${req.headers['x-forwarded-host'] ?? req.headers.host ?? 'localhost'}`;
}

const xml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!);

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  // Requiring JSON means a cross-site form or no-cors fetch (text/plain) can't reach these handlers.
  if (!(req.headers['content-type'] ?? '').startsWith('application/json')) throw new Error('expected application/json');
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 10_000) throw new Error('body too large');
  }
  return body ? JSON.parse(body) : {};
}

const PAGE = new URL('../public/index.html', import.meta.url);

export function serve(db: DB, port: number, host = process.env.TEIA_HOST ?? '127.0.0.1') {
  const indexer = new Indexer(db);
  const polite = new Politeness(1000);
  const html = () => readFileSync(PAGE);  // re-read each time so UI edits show up on reload
  const crawling = new Map<string, string>(); // site -> status of its first quick crawl

  // After a bang redirect, do the same "look further out" work a normal search would, in the
  // background, so the index still grows toward what you search for. At most two at once.
  let backgroundJobs = 0;
  const indexInBackground = (q: string) => {
    if (process.env.TEIA_BANG_INDEXING === 'off' || backgroundJobs >= 2 || !q.trim()) return;
    backgroundJobs++;
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 90_000);
    void (async () => {
      try {
        for await (const _ of live(db, indexer, polite, q, new Set(), abort.signal)) { /* results aren't shown to anyone */ }
      } catch {
        // background work is best-effort
      } finally {
        clearTimeout(timer);
        backgroundJobs--;
      }
    })();
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    };

    try {
      // Bangs redirect before any page loads, so "!w foo" from the address bar is instant.
      if ((url.pathname === '/' || url.pathname === '/search') && url.searchParams.get('q')) {
        const q = url.searchParams.get('q')!.slice(0, 500);
        const bang = resolveBang(q);
        if (bang && 'url' in bang) {
          res.writeHead(302, { location: bang.url, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
          res.end();
          if (bang.query) indexInBackground(bang.query);
          return;
        }
        if (bang && 'lucky' in bang) {
          const top = search(db, bang.query, { limit: 1 })[0];
          res.writeHead(302, { location: top ? top.url : `/?q=${encodeURIComponent(bang.query)}`, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
          res.end();
          if (top) indexInBackground(bang.query);
          return;
        }
      }

      if (url.pathname === '/opensearch.xml') {
        const base = baseUrl(req);
        res.writeHead(200, { 'content-type': 'application/opensearchdescription+xml; charset=utf-8' });
        res.end(`<?xml version="1.0" encoding="UTF-8"?>
<OpenSearchDescription xmlns="http://a9.com/-/spec/opensearch/1.1/" xmlns:moz="http://www.mozilla.org/2006/browser/search/">
  <ShortName>teia</ShortName>
  <Description>A web search grown from trusted sites</Description>
  <InputEncoding>UTF-8</InputEncoding>
  <Image width="16" height="16" type="image/svg+xml">${xml(base)}/favicon.svg</Image>
  <Url type="text/html" method="get" template="${xml(base)}/?q={searchTerms}"/>
  <Url type="application/x-suggestions+json" method="get" template="${xml(base)}/api/suggest?q={searchTerms}"/>
  <moz:SearchForm>${xml(base)}/</moz:SearchForm>
</OpenSearchDescription>`);
        return;
      }

      if (url.pathname === '/favicon.svg' || url.pathname === '/favicon.ico') {
        res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'max-age=86400' });
        res.end(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><text y=".9em" font-size="90">🕸️</text></svg>`);
        return;
      }

      // Search suggestions for the browser's address bar: titles of indexed pages that start with what's typed.
      // Nothing is logged; suggestions come only from the index.
      if (url.pathname === '/api/suggest') {
        const q = (url.searchParams.get('q') ?? '').slice(0, 100);
        const words = q.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
        let titles: string[] = [];
        if (words.length && !q.trim().startsWith('!')) {
          const match = `title : (${words.map((w, i) => `"${w}"${i === words.length - 1 ? '*' : ''}`).join(' ')})`;
          titles = (db.prepare(`SELECT DISTINCT p.title FROM pages_fts JOIN pages p ON p.id = pages_fts.rowid
            WHERE pages_fts MATCH ? AND p.title != '' ORDER BY p.trust DESC LIMIT 8`).all(match) as { title: string }[])
            .map((r) => r.title.replace(/\s+[-–|·]\s+[^-–|·]+$/, '').slice(0, 90));
        }
        res.writeHead(200, { 'content-type': 'application/x-suggestions+json; charset=utf-8' });
        res.end(JSON.stringify([q, [...new Set(titles)]]));
        return;
      }

      // Preview images, fetched by teia so the sites behind them never see the viewer.
      if (url.pathname === '/img') {
        const src = url.searchParams.get('u') ?? '';
        const img = src && imageKnown(db, src) ? await proxyImage(src) : null;
        if (!img) {
          res.writeHead(404, { 'cache-control': 'max-age=3600' }).end();
          return;
        }
        res.writeHead(200, {
          'content-type': img.type,
          'cache-control': 'public, max-age=604800, immutable',
          'x-content-type-options': 'nosniff',
          'content-security-policy': "default-src 'none'; sandbox",
        });
        res.end(img.body);
        return;
      }

      if (url.pathname === '/api/feed') {
        const kind = url.searchParams.get('kind') === 'indexed' ? 'indexed' : 'fresh';
        json(200, kind === 'fresh'
          ? { kind, entries: freshPosts(db), formula: FRESH_FORMULA }
          : { kind, entries: justIndexed(db) });
        return;
      }

      if (url.pathname === '/api/bangs') {
        json(200, { bangs: listBangs() });
        return;
      }

      if (url.pathname === '/api/whoami') {
        json(200, { canEdit: canEdit(req), tokenRequired: !!ADMIN_TOKEN });
        return;
      }

      if (url.pathname === '/' || url.pathname === '/search' || url.pathname === '/trusted') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(html());
        return;
      }

      if (url.pathname === '/api/search') {
        const q = (url.searchParams.get('q') ?? '').slice(0, 300);
        const t0 = performance.now();
        const results = search(db, q);
        // Optional "near=lat,lon" comes from the searcher's browser and is used for this request only.
        const nearRaw = (url.searchParams.get('near') ?? '').split(',').map(Number);
        const near = nearRaw.length === 2 && nearRaw.every(Number.isFinite) && Math.abs(nearRaw[0]) <= 90 && Math.abs(nearRaw[1]) <= 180
          ? (nearRaw as [number, number]) : null;
        const { places, total: placesTotal, pins: placePins, sort: placesSort } = searchPlaces(db, q, {
          near, sort: url.searchParams.get('sort') === 'best' ? 'best' : 'near',
        });
        json(200, {
          q, results, places, ms: Math.round(performance.now() - t0), formula: RANKING_FORMULA,
          placesFormula: PLACES_FORMULA, attribution: places.length ? ATTRIBUTION : null,
          placesTotal, placePins, placesArea: activeArea(db), placeAreas: places.length ? listAreas(db).map((a) => a.area) : [],
          placesSort, nearestFormula: NEAREST_FORMULA,
        });
        return;
      }

      if (url.pathname === '/api/live') {
        const q = (url.searchParams.get('q') ?? '').slice(0, 300);
        const shown = new Set((url.searchParams.get('shown') ?? '').split('\n').filter(Boolean));
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
        const abort = new AbortController();
        req.on('close', () => abort.abort());
        for await (const ev of live(db, indexer, polite, q, shown, abort.signal)) {
          if (abort.signal.aborted) break;
          res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
        }
        res.end();
        return;
      }

      if (url.pathname === '/api/click' && req.method === 'POST' && fromOwnPage(req)) {
        // No user, session or query is stored. Only the clicked page's outlinks get a crawl boost.
        const target = url.searchParams.get('url') ?? '';
        json(200, { queued: indexer.boostOutlinksOf(target) });
        return;
      }

      if (url.pathname === '/api/seeds') {
        if (req.method === 'GET' && url.searchParams.has('site')) {
          const site = url.searchParams.get('site')!;
          const seed = listSeeds(db).find((s) => s.site === site) ?? null;
          const pages = db.prepare(`SELECT url, title FROM pages WHERE site = ? AND status BETWEEN 200 AND 299
            ORDER BY fetched_at LIMIT 12`).all(site);
          json(200, { seed: seed && { ...seed, status: crawling.get(site) ?? null }, pages, busy: crawling.get(site)?.endsWith('…') ?? false });
          return;
        }
        if (req.method === 'GET') {
          json(200, {
            canEdit: canEdit(req),
            seeds: listSeeds(db).map((s) => ({ ...s, status: crawling.get(s.site) ?? null })),
            lists: listSeedLists(db),
          });
          return;
        }
        if (!canEdit(req)) {
          json(403, { error: ADMIN_TOKEN ? 'Sign in with the admin token to change trusted sites.' : 'Trusted sites can only be changed from the computer teia runs on.', signIn: !!ADMIN_TOKEN });
          return;
        }
        if (req.method === 'POST') {
          const body = await readJson(req);
          let seed;
          let wasTrusted = false;
          try {
            const { site } = parseSite(String(body.site ?? ''));
            wasTrusted = listSeeds(db).some((s) => s.site === site);
            seed = addSeed(db, indexer, String(body.site ?? ''), Number(body.weight ?? 1), body.note ? String(body.note).slice(0, 120) : null);
          } catch (err) {
            json(400, { error: (err as Error).message });
            return;
          }
          if (wasTrusted && seed.pages > 0) {
            json(200, { seed, wasTrusted });
            return;
          }
          crawling.set(seed.site, 'fetching its first pages…');
          void quickCrawl(db, indexer, polite, seed.site)
            .then((n) => crawling.set(seed.site, `${n} pages indexed just now`))
            .catch((err) => crawling.set(seed.site, `crawl failed: ${(err as Error).message}`));
          json(200, { seed, wasTrusted });
          return;
        }
        if (req.method === 'DELETE' && url.searchParams.has('list')) {
          const n = removeSeedList(db, indexer, url.searchParams.get('list') ?? '');
          if (n) setImmediate(() => computeTrust(db));
          json(n ? 200 : 404, { removed: n });
          return;
        }
        if (req.method === 'DELETE') {
          const site = url.searchParams.get('site') ?? '';
          const ok = removeSeed(db, indexer, site);
          if (ok) setImmediate(() => computeTrust(db));
          json(ok ? 200 : 404, { removed: ok });
          return;
        }
      }

      if (url.pathname === '/api/places/imported' && req.method === 'GET') {
        json(200, { areas: listAreas(db), canEdit: canEdit(req) });
        return;
      }

      if (url.pathname.startsWith('/api/places/')) {
        if (!canEdit(req)) {
          json(403, { error: ADMIN_TOKEN ? 'Sign in with the admin token to import places.' : 'Places can only be imported from the computer teia runs on.', signIn: !!ADMIN_TOKEN });
          return;
        }
        try {
          if (url.pathname === '/api/places/areas') {
            json(200, { areas: await findAreas((url.searchParams.get('q') ?? '').slice(0, 200)) });
            return;
          }
          if (url.pathname === '/api/places/preview' && req.method === 'POST') {
            const body = await readJson(req);
            json(200, await previewPlaces(body.bbox as BBox, String(body.area ?? 'local').slice(0, 120)));
            return;
          }
          if (url.pathname === '/api/places/active' && req.method === 'POST') {
            const body = await readJson(req);
            const area = String(body.area ?? '');
            if (!listAreas(db).some((a) => a.area === area)) throw new Error(`No imported area called "${area}"`);
            setActiveArea(db, area);
            json(200, { active: area });
            return;
          }
          if (url.pathname === '/api/places/area' && req.method === 'DELETE') {
            json(200, { deleted: deleteArea(db, url.searchParams.get('area') ?? '') });
            return;
          }
          if (url.pathname === '/api/places/import' && req.method === 'POST') {
            const body = await readJson(req);
            json(200, commitPreview(db, String(body.id), {
              groups: (body.groups as string[]) ?? [],
              minConfidence: Number(body.minConfidence ?? 0.6),
              queueWebsites: !!body.queueWebsites,
            }));
            return;
          }
        } catch (err) {
          console.error(err);
          json(400, { error: (err as Error).message });
          return;
        }
      }

      if (url.pathname === '/api/why') {
        const info = explain(db, url.searchParams.get('url') ?? '');
        info ? json(200, info) : json(404, { error: 'not in index' });
        return;
      }

      if (url.pathname === '/api/stats') {
        const one = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
        const places = placeStats(db);
        json(200, {
          places: places.places,
          placeArea: places.area,
          pages: one('SELECT count(*) AS n FROM pages_fts'),
          sites: one('SELECT count(DISTINCT site) AS n FROM pages WHERE status BETWEEN 200 AND 299'),
          seeds: one('SELECT count(*) AS n FROM seeds'),
          queued: one('SELECT count(*) AS n FROM frontier'),
          guide: (await guideAvailable()) ? guideModel() : null,
          formula: RANKING_FORMULA,
        });
        return;
      }

      res.writeHead(404).end('not found');
    } catch (err) {
      console.error(err);
      if (!res.headersSent) json(500, { error: (err as Error).message });
      else res.end();
    }
  });

  server.listen(port, host, () => console.log(`teia listening on http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`));
  void warmUp();
  return server;
}
