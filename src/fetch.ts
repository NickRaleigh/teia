import robotsParser from 'robots-parser';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export const USER_AGENT = 'teia-bot/0.1 (non-commercial search engine; respects robots.txt)';
const ROBOTS_TOKEN = 'teia-bot';

type Robots = ReturnType<typeof robotsParser>;

export interface FetchedPage {
  url: string;        // final URL after redirects
  status: number;
  html?: string;
}

/**
 * Per-process politeness: robots.txt cache plus a minimum delay between
 * requests to the same host. Shared by the crawler and live search.
 */
export class Politeness {
  private robots = new Map<string, Promise<Robots | null>>();
  private nextAt = new Map<string, number>();
  private busy = new Set<string>();
  readonly defaultDelayMs: number;

  constructor(defaultDelayMs = 1000) {
    this.defaultDelayMs = defaultDelayMs;
  }

  isFree(host: string): boolean {
    return !this.busy.has(host) && (this.nextAt.get(host) ?? 0) <= Date.now();
  }

  async allowed(url: URL): Promise<boolean> {
    const robots = await this.robotsFor(url);
    return robots ? robots.isAllowed(url.href, ROBOTS_TOKEN) !== false : false;
  }

  /** Fetch a page if robots.txt allows, waiting for the host's delay. */
  async fetch(rawUrl: string, timeoutMs = 15000): Promise<FetchedPage | null> {
    const url = new URL(rawUrl);
    if (!(await this.allowed(url))) return null;
    const host = url.host;
    while (!this.isFree(host)) await sleep(Math.max(50, (this.nextAt.get(host) ?? 0) - Date.now()));
    this.busy.add(host);
    try {
      return await fetchHtml(url.href, timeoutMs);
    } finally {
      this.busy.delete(host);
      const robots = await this.robotsFor(url);
      const delay = Math.max(this.defaultDelayMs, (robots?.getCrawlDelay(ROBOTS_TOKEN) ?? 0) * 1000);
      // Honour the site's requested delay in full; other hosts keep crawling meanwhile.
      this.nextAt.set(host, Date.now() + Math.min(delay, 3_600_000));
    }
  }

  private robotsFor(url: URL): Promise<Robots | null> {
    let p = this.robots.get(url.origin);
    if (!p) {
      p = loadRobots(url.origin);
      this.robots.set(url.origin, p);
    }
    return p;
  }
}

/**
 * The crawler follows links written by strangers, so it must never be pointed at this
 * machine or the local network (a blog linking to http://192.168.1.1/ would otherwise
 * get your router's admin page fetched and indexed).
 */
export function isPrivateAddress(ip: string): boolean {
  const v4 = ip.startsWith('::ffff:') ? ip.slice(7) : ip;
  if (isIP(v4) === 4) {
    const [a, b] = v4.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||  // carrier-grade NAT
      (a === 169 && b === 254) ||            // link-local / cloud metadata
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19));
  }
  const v6 = ip.toLowerCase();
  return v6 === '::' || v6 === '::1' || /^f[cd]/.test(v6) || /^fe[89ab]/.test(v6) || v6.startsWith('ff');
}

async function assertPublic(url: URL): Promise<void> {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('only http(s) is crawled');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error('refusing to fetch a local hostname');
  }
  const addrs = isIP(host) ? [{ address: host }] : await lookup(host, { all: true });
  if (addrs.some((a) => isPrivateAddress(a.address))) throw new Error('refusing to fetch a private network address');
}

/** fetch() that checks every hop of a redirect chain against private addresses. */
export async function publicFetch(url: string, init: RequestInit, maxRedirects = 5): Promise<Response> {
  let current = url;
  for (let i = 0; i <= maxRedirects; i++) {
    await assertPublic(new URL(current));
    const res = await fetch(current, { ...init, redirect: 'manual' });
    const location = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && location) {
      await res.body?.cancel();
      current = new URL(location, current).href;
      continue;
    }
    // Response.url is empty for manual redirects; record where we ended up.
    Object.defineProperty(res, 'url', { value: current });
    return res;
  }
  throw new Error('too many redirects');
}

async function loadRobots(origin: string): Promise<Robots | null> {
  const robotsUrl = `${origin}/robots.txt`;
  try {
    const res = await publicFetch(robotsUrl, {
      headers: { 'user-agent': USER_AGENT },
      signal: AbortSignal.timeout(8000),
    });
    // RFC 9309: 4xx means no restrictions; 5xx/unreachable means assume full disallow.
    if (res.status >= 400 && res.status < 500) return robotsParser(robotsUrl, '');
    if (!res.ok) return null;
    return robotsParser(robotsUrl, (await res.text()).slice(0, 500_000));
  } catch {
    return null;
  }
}

export async function fetchHtml(url: string, timeoutMs = 15000, maxBytes = 3_000_000): Promise<FetchedPage> {
  const res = await publicFetch(url, {
    headers: { 'user-agent': USER_AGENT, accept: 'text/html,application/xhtml+xml' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const type = res.headers.get('content-type') ?? '';
  if (!res.ok || !/html/i.test(type) || !res.body) {
    await res.body?.cancel();
    return { url: res.url || url, status: res.ok ? 415 : res.status };
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      break;
    }
    chunks.push(value);
  }
  return { url: res.url || url, status: res.status, html: Buffer.concat(chunks).toString('utf8') };
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
