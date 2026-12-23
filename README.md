# 🕸️ teia

*teia* is Portuguese for "web". This is a small, non-commercial search engine grown outward from hand-picked trusted sites.

- **Index**: SQLite FTS5 (Node's built-in `node:sqlite`, no native deps)
- **Trust**: TrustRank. Trust starts at the seed sites and flows through their links, losing some at each hop. Links in an article's text count for more than navigation links, and links within the same site count for less.
- **Ranking**: `relevance × (0.25 + 0.75 × trust) ÷ (1 + 0.15 × trackers)`, max 2 results per site. Every result has a "why is this here?" link.
- **Live search**: after the instant results, teia asks Wikipedia, reads the top articles' citations, and fetches promising unexplored outlinks. Everything it fetches gets indexed, so the index grows where people search.
- **Local guide model** (optional, Ollama): suggests related terms and picks which links to follow. It never ranks results.
- **Places**: local businesses and points of interest from [Overture Maps](https://overturemaps.org) open data, imported once per area. They appear above web results, ranked by text match × Overture's confidence score.
- **Fresh posts**: teia polls trusted sites' RSS/Atom feeds every few hours (the Kagi list is feed URLs; hand-picked seeds' feeds are discovered from their pages). The homepage lists new posts ranked by trust and age, not votes: `trust ÷ (hours old + 2)^1.4`, one per site. New posts also jump the crawl queue. Run it by hand with `npm run teia -- poll-feeds`.
- **Clicks**: clicking a result moves that page's outlinks up the crawl queue. Nothing about the user or the query is stored.

```sh
npm install
npm run seed                      # load seeds.txt
npm run crawl -- --max-pages 2000 # crawl, then recompute trust
npm run serve                     # http://localhost:3000
```

Import places for an area (W,S,E,N in degrees; https://bboxfinder.com helps):

```sh
npm run teia -- places --bbox=-9.23,38.69,-9.09,38.80 --area Lisbon [--queue-websites]
```

Requires Node ≥ 22.18 (runs the TypeScript directly, no build step). Run `npm run teia` for all commands and options.

## Seeds

`seeds.txt` holds the shared default list; your own additions go in `seeds.local.txt` (git-ignored), which is also where sites added from the web UI are saved. Each holds one site per line, with an optional trust weight and an optional page cap:

```
en.wikipedia.org 2 cap=3000   # note
danluu.com
```

Options on a seed line:

- **weight** (a bare number): how much trust starts there. Default 1.
- **cap=N**: maximum pages to index from the site.
- **hub**: crawl the site's pages for links but never show them as results. Use this for link aggregators.
- **only=REGEX**: same-site URLs (path + query) that don't match are never fetched. Hacker News uses `only=^/(news|best|front)?(\?.*)?$` so teia follows the front pages to the stories they link to, never the comment threads.

Long lists of sites can be imported as one list whose weight is *shared*, so 47,000 blogs count as much as a few hand-picked seeds, not 47,000:

```sh
npm run teia -- import-list https://raw.githubusercontent.com/kagisearch/smallweb/main/smallweb.txt --name "Kagi Small Web" --weight 3 --cap 10
```

Hosts listed three or more times (feed services, blogging platforms) are skipped, since seeding them would trust everyone on them. Lists show as one line on the Trusted sites page and can be removed there.

teia always follows robots.txt, including crawl delays. Some sites (e.g. lobste.rs) allow only named search engines; they're left out.

You can also add and remove trusted sites at `/trusted` in the web UI, or with the "Trust this site" button in any result's "why is this here?" panel. Changes are written back to `seeds.txt`. Editing is allowed only from localhost unless `TEIA_ADMIN_TOKEN` is set; the server binds to 127.0.0.1 unless `TEIA_HOST` says otherwise.

Seed sites vouch for everything they link to, including `rel=nofollow` links (Wikipedia marks every citation nofollow). Ordinary sites' nofollow links are ignored.

## Running it on a server (Docker)

```sh
cp .env.example .env          # set TEIA_ADMIN_TOKEN (openssl rand -base64 24) and TEIA_PORT
mkdir -p data && cp seeds.txt bangs.txt data/   # or copy an existing data/ folder over
docker compose up -d --build
```

Two containers share `./data`:

- **teia**: the web server, at `http://<server>:<TEIA_PORT>/`
- **crawler**: crawls `CRAWL_PAGES` pages every `CRAWL_EVERY` (default 3,000 every 3 hours), then recomputes trust

On a server, editing (trusted sites, places) needs the admin token: open **trusted sites** and sign in once per browser. `seeds.txt` and `bangs.txt` live in `data/` and can be edited directly.

Run any CLI command in the container: `docker compose run --rm teia stats`, `… teia import-list …`, etc.

## Default search engine and !bangs

teia publishes an OpenSearch description, so browsers can find it:

- **Firefox**: visit teia, then Settings → Search → *Search Shortcuts* → **Add** (or right-click the address bar → *Add "teia"*), and pick it as the default.
- **Chrome / Chromium / Brave**: visit teia and run one search, then Settings → Search engine → *Manage search engines* → teia → **Make default**. If it isn't listed, **Add** with URL `http://<server>:<port>/?q=%s`.

`!bangs` work anywhere in a search (`!w spider silk`, `fstab !aw`). A lone `!` jumps to teia's top result. teia redirects instantly, then indexes around the query in the background. The list is in `data/bangs.txt` (or `bangs.txt` when running without Docker). Click **!bangs** in the footer to see it.

## License

[AGPL-3.0-or-later](LICENSE). You're free to use, study, change and share teia. If you run a modified version as a service for others, you must offer them its source code.
