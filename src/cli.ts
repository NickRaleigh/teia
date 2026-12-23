import { parseArgs } from 'node:util';
import { crawl, importSeedList, loadSeeds } from './crawl.ts';
import { existsSync, readFileSync } from 'node:fs';
import { LOCAL_SEEDS_FILE, SEEDS_FILE } from './seeds.ts';
import { openDb } from './db.ts';
import { computeTrust } from './trust.ts';
import { search } from './search.ts';
import { serve } from './server.ts';
import { importPlaces } from './places.ts';
import { pollFeeds } from './feeds.ts';
import { Politeness } from './fetch.ts';

const HELP = `teia: a small search engine grown from trusted sites

usage: npm run teia -- <command> [options]

  seed [file]        load trusted sites (default: seeds.txt, then seeds.local.txt) and queue them
  import-list <file|url>   import a long list of sites as seeds sharing one weight
      --name NAME        list name                                 (required)
      --weight N         total trust for the whole list            (default 3)
      --cap N            max pages per site in the list            (default 10)
      e.g. import-list https://raw.githubusercontent.com/kagisearch/smallweb/main/smallweb.txt --name "Kagi Small Web"
  crawl              crawl the queue
      --max-pages N      stop after N fetches            (default 500)
      --concurrency N    hosts fetched in parallel       (default 8)
      --max-hops N       cross-site hops from a seed     (default 1)
      --seed-cap N       max pages per seed site         (default 150)
      --site-cap N       max pages per other site        (default 15)
      --delay MS         min delay per host              (default 1000)
  trust              recompute TrustRank over the link graph
  poll-feeds         check trusted sites' RSS/Atom feeds for new posts   --limit N (default 5000)
  search <query>     search from the terminal
  serve              start the web UI   --port N (default 3000)
  places             import local places from Overture Maps
      --bbox=W,S,E,N     area to import, in degrees (required); find one at https://bboxfinder.com
      --area NAME        label for this area                  (default "local")
      --min-confidence N skip places Overture is unsure of    (default 0.6)
      --queue-websites   add places' websites to the crawl queue
  stats              index counts

env: TEIA_DB (default data/teia.db), TEIA_OLLAMA_MODEL (default gemma3:4b),
     TEIA_OLLAMA_URL, TEIA_OLLAMA=off to disable the local guide model`;

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    'max-pages': { type: 'string' },
    concurrency: { type: 'string' },
    'max-hops': { type: 'string' },
    'seed-cap': { type: 'string' },
    'site-cap': { type: 'string' },
    delay: { type: 'string' },
    port: { type: 'string' },
    bbox: { type: 'string' },
    area: { type: 'string' },
    'min-confidence': { type: 'string' },
    'queue-websites': { type: 'boolean' },
    name: { type: 'string' },
    weight: { type: 'string' },
    cap: { type: 'string' },
    limit: { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  },
});

const num = (v: string | undefined, d: number) => (v === undefined ? d : Number(v));
const [cmd, ...rest] = positionals;
const db = openDb();

switch (cmd) {
  case 'seed': {
    const files = rest[0] ? [rest[0]] : [...new Set([SEEDS_FILE, LOCAL_SEEDS_FILE])].filter((f) => existsSync(f));
    for (const f of files) console.log(`loaded ${loadSeeds(db, f)} seeds from ${f}`);
    break;
  }
  case 'import-list': {
    const src = rest[0];
    if (!src || !values.name) {
      console.error('usage: import-list <file|url> --name NAME [--weight 3] [--cap 10]');
      process.exit(1);
    }
    const text = /^https?:\/\//.test(src)
      ? await fetch(src, { signal: AbortSignal.timeout(60000) }).then((r) => r.text())
      : readFileSync(src, 'utf8');
    const r = importSeedList(db, text.split('\n'), values.name, num(values.weight, 3), num(values.cap, 10));
    console.log(`imported ${r.sites} sites as "${values.name}" (sharing weight ${num(values.weight, 3)})`);
    console.log(`skipped ${r.platforms.length} platforms listed 3+ times: ${r.platforms.slice(0, 12).join(', ')}${r.platforms.length > 12 ? ', …' : ''}`);
    if (r.skippedHandPicked) console.log(`left ${r.skippedHandPicked} already hand-picked sites as they were`);
    break;
  }
  case 'crawl': {
    const t0 = Date.now();
    const r = await crawl(db, {
      maxPages: num(values['max-pages'], 500),
      concurrency: num(values.concurrency, 8),
      maxHops: num(values['max-hops'], 1),
      seedCap: num(values['seed-cap'], 150),
      siteCap: num(values['site-cap'], 15),
      delayMs: num(values.delay, 1000),
      log: (line) => console.log(line),
    });
    console.log(`\nfetched ${r.fetched}, indexed ${r.indexed} in ${((Date.now() - t0) / 1000).toFixed(0)}s`);
    const t = computeTrust(db);
    console.log(`trust recomputed over ${t.pages} pages / ${t.links} links`);
    break;
  }
  case 'poll-feeds': {
    const t0 = Date.now();
    const keepAlive = setInterval(() => {}, 1000);
    const r = await pollFeeds(db, new Politeness(1000), { limit: num(values.limit, 5000), log: (s) => console.log(s) });
    clearInterval(keepAlive);
    console.log(`feeds: polled ${r.polled} (${r.changed} changed, ${r.failed} failed), ${r.newPosts} new posts, ${r.discovered} feeds discovered, in ${((Date.now() - t0) / 1000).toFixed(0)}s`);
    break;
  }
  case 'trust': {
    const t = computeTrust(db);
    console.log(`trust recomputed over ${t.pages} pages / ${t.links} links`);
    break;
  }
  case 'search': {
    for (const r of search(db, rest.join(' '), { limit: 10 })) {
      console.log(`${r.score.toFixed(2).padStart(6)}  ${r.title}\n        ${r.url}\n        trust ${r.trust.toFixed(2)} · ${r.hops} hop(s) · ${r.trackers} trackers\n`);
    }
    break;
  }
  case 'places': {
    const bbox = (values.bbox ?? '').split(',').map(Number);
    if (bbox.length !== 4 || bbox.some(Number.isNaN)) {
      console.error('--bbox=W,S,E,N is required, e.g. --bbox=-9.23,38.69,-9.09,38.80');
      process.exit(1);
    }
    const r = await importPlaces(db, {
      bbox: bbox as [number, number, number, number],
      area: values.area ?? 'local',
      minConfidence: num(values['min-confidence'], 0.6),
      queueWebsites: !!values['queue-websites'],
      log: (s) => console.log(s),
    });
    console.log(`imported ${r.places} places from Overture ${r.release}${r.queued ? `, queued ${r.queued} websites for crawling` : ''}`);
    break;
  }
  case 'serve':
    serve(db, num(values.port, 3000));
    break;
  case 'stats': {
    const one = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
    console.log({
      indexed: one('SELECT count(*) AS n FROM pages_fts'),
      fetched: one('SELECT count(*) AS n FROM pages'),
      sites: one('SELECT count(DISTINCT site) AS n FROM pages WHERE status BETWEEN 200 AND 299'),
      links: one('SELECT count(*) AS n FROM links'),
      queued: one('SELECT count(*) AS n FROM frontier'),
    });
    break;
  }
  default:
    console.log(HELP);
}
