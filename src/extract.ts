import { parseHTML } from 'linkedom';
import { Readability } from '@mozilla/readability';

export interface Extracted {
  title: string;
  description: string;
  image: string | null;  // og:image / twitter:image, for previews
  feeds: string[];   // RSS/Atom feeds the page advertises (<link rel="alternate">)
  body: string;
  // content: inside the main article, not nav/footer. nofollow: the page doesn't vouch for it (rel=nofollow/ugc).
  links: { url: string; anchor: string; content: boolean; nofollow: boolean }[];
  trackers: number;
  noindex: boolean;
  nofollow: boolean;
}

// Third-party ad/analytics hosts. Pages loading many of these get a small ranking penalty.
const TRACKERS = [
  'google-analytics.com', 'googletagmanager.com', 'doubleclick.net', 'googlesyndication.com',
  'googleadservices.com', 'adservice.google', 'facebook.net', 'connect.facebook', 'hotjar.com',
  'segment.com', 'segment.io', 'scorecardresearch.com', 'taboola.com', 'outbrain.com',
  'amazon-adsystem.com', 'criteo.', 'quantserve.com', 'mixpanel.com', 'chartbeat.com',
  'adnxs.com', 'pubmatic.com', 'rubiconproject.com', 'moatads.com', 'tiktok.com/i18n/pixel',
  'snap.licdn.com', 'bat.bing.com', 'clarity.ms', 'fullstory.com', 'optimizely.com',
];

const SKIP_EXT = /\.(pdf|jpe?g|png|gif|webp|svg|ico|mp[34]|m4a|mov|avi|webm|zip|gz|tgz|rar|7z|exe|dmg|iso|css|js|json|xml|rss|atom|woff2?|ttf|epub|mobi)$/i;

// Sites whose pages are rarely useful search results (social profiles, share links, stores).
export const SKIP_SITES = /(^|\.)(twitter\.com|x\.com|facebook\.com|instagram\.com|linkedin\.com|tiktok\.com|pinterest\.com|reddit\.com|t\.co|bsky\.app|threads\.net|youtube\.com|youtu\.be|web\.archive\.org|archive\.ph|patreon\.com|ko-fi\.com|buymeacoffee\.com|amazon\.[a-z.]+|google\.[a-z.]+|apple\.com|discord\.(gg|com)|mastodon\.social|w3c\.social|fosstodon\.org|hachyderm\.io)$/;

// Wikimedia sister projects and other-language editions: skipped unless seeded themselves.
const WIKI_FAMILY = /(^|\.)(wikipedia|wiktionary|wikiquote|wikisource|wikimedia|wikidata|wikibooks|wikinews|wikiversity|wikivoyage|wikifunctions|mediawiki)\.org$/;

export function skipSite(site: string, seeds: { has(site: string): boolean }): boolean {
  return SKIP_SITES.test(site) || (WIKI_FAMILY.test(site) && !seeds.has(site));
}

// Pages that are never useful results: account flows, edit/history views, wiki meta namespaces, feeds.
const JUNK = /\/(login|log-in|signin|sign-in|signup|sign-up|register|logout|account|cart|checkout|share|feed)(\/|$|\?)|[?&](action=(edit|history|raw)|oldid=|diff=|replytocom=|share=)|\/wiki\/(Special|Talk|User|User_talk|Wikipedia|Wikipedia_talk|Template|Template_talk|Help|Portal|Category|File|Draft|Module):|\/w\/index\.php/i;

/** An absolute http(s) image URL, or null. SVGs are excluded: they can carry scripts. */
export function imageUrl(raw: string | null | undefined, base: string): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw.trim(), base);
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || /\.svgz?$/i.test(u.pathname)) return null;
    return u.href.length <= 1000 ? u.href : null;
  } catch {
    return null;
  }
}

export function normalizeUrl(href: string, base: string): string | null {
  let u: URL;
  try {
    u = new URL(href, base);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (SKIP_EXT.test(u.pathname) || JUNK.test(u.pathname + u.search)) return null;
  u.hash = '';
  u.username = '';
  u.password = '';
  for (const key of [...u.searchParams.keys()]) {
    if (/^(utm_|fbclid|gclid|mc_|ref$|ref_src)/i.test(key)) u.searchParams.delete(key);
  }
  u.hostname = u.hostname.toLowerCase();
  return u.href;
}

export function extract(html: string, pageUrl: string): Extracted {
  const { document } = parseHTML(html);

  const robotsMeta = (document.querySelector('meta[name="robots" i]')?.getAttribute('content') ?? '').toLowerCase();
  const feeds = [...document.querySelectorAll('link[rel~="alternate"][href]')]
    .filter((l) => /(rss|atom)\+xml|application\/feed\+json/i.test(l.getAttribute('type') ?? ''))
    // Skip comment feeds and wiki change feeds (Special:RecentChanges, ?feedformat=…): not posts.
    .filter((l) => !/comment|Special:|feedformat|action=history/i.test((l.getAttribute('href') ?? '') + (l.getAttribute('title') ?? '')))
    .flatMap((l) => { try { return [new URL(l.getAttribute('href')!, pageUrl).href]; } catch { return []; } })
    .slice(0, 3);
  const baseHref = document.querySelector('base[href]')?.getAttribute('href');
  const base = baseHref ? (normalizeUrl(baseHref, pageUrl) ?? pageUrl) : pageUrl;

  const seen = new Map<string, { anchor: string; nofollow: boolean }>();
  for (const a of document.querySelectorAll('a[href]')) {
    const rel = (a.getAttribute('rel') ?? '').toLowerCase();
    if (/\bsponsored\b/.test(rel)) continue;
    const nofollow = /\b(nofollow|ugc)\b/.test(rel);
    const url = normalizeUrl(a.getAttribute('href') ?? '', base);
    if (!url || url === pageUrl) continue;
    const anchor = clean(a.textContent ?? '').slice(0, 200);
    const prev = seen.get(url);
    if (!prev) seen.set(url, { anchor, nofollow });
    else seen.set(url, { anchor: prev.anchor || anchor, nofollow: prev.nofollow && nofollow });
  }

  const scriptSrcs = [...document.querySelectorAll('script[src], iframe[src], img[src]')]
    .map((el) => el.getAttribute('src') ?? '');
  const inline = [...document.querySelectorAll('script:not([src])')].map((s) => s.textContent ?? '').join('\n');
  const trackers = TRACKERS.filter((t) => scriptSrcs.some((s) => s.includes(t)) || inline.includes(t)).length;

  const title = clean(
    document.querySelector('meta[property="og:title"]')?.getAttribute('content') ||
      document.querySelector('title')?.textContent || '',
  ).slice(0, 300);
  const imageRaw =
    document.querySelector('meta[property="og:image" i], meta[property="og:image:url" i], meta[property="og:image:secure_url" i]')?.getAttribute('content') ||
    document.querySelector('meta[name="twitter:image" i], meta[name="twitter:image:src" i], meta[property="twitter:image" i]')?.getAttribute('content') ||
    document.querySelector('link[rel="image_src"]')?.getAttribute('href') || '';
  const image = imageUrl(imageRaw, pageUrl);
  const description = clean(
    document.querySelector('meta[name="description" i]')?.getAttribute('content') ||
      document.querySelector('meta[property="og:description"]')?.getAttribute('content') || '',
  ).slice(0, 500);

  let body = '';
  const contentLinks = new Set<string>();
  try {
    // Readability mutates the DOM, so it runs after link/tracker extraction.
    const article = new Readability(document as unknown as Document).parse();
    body = article?.textContent ?? '';
    for (const m of (article?.content ?? '').matchAll(/href="([^"]+)"/g)) {
      const url = normalizeUrl(m[1].replace(/&amp;/g, '&'), base);
      if (url) contentLinks.add(url);
    }
  } catch {
    // fall through to raw body text
  }
  if (body.trim().length < 200) {
    for (const el of document.querySelectorAll('script, style, noscript, nav, footer, header')) el.remove();
    body = document.body?.textContent ?? '';
  }

  return {
    title,
    description,
    body: clean(body).slice(0, 100_000),
    // If Readability found no article, treat every link as content rather than none.
    links: [...seen].map(([url, l]) => ({ url, anchor: l.anchor, nofollow: l.nofollow, content: contentLinks.size === 0 || contentLinks.has(url) })),
    trackers,
    feeds,
    image,
    noindex: robotsMeta.includes('noindex'),
    nofollow: robotsMeta.includes('nofollow'),
  };
}

const clean = (s: string) => s.replace(/\s+/g, ' ').trim();
