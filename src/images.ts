import type { DB } from './db.ts';
import { publicFetch, USER_AGENT } from './fetch.ts';

/**
 * Preview images (og:image, feed thumbnails) are passed through teia on their way to the
 * browser, so opening the homepage doesn't tell dozens of sites and image CDNs your IP
 * address. Nothing is saved: each image is fetched and streamed straight on, and the
 * browser caches it as usual. Only image URLs teia found while crawling are served, so
 * this isn't an open proxy.
 */

const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif']);  // no SVG: it can carry scripts

export interface ProxiedImage { body: Buffer; type: string }

export function imageKnown(db: DB, url: string): boolean {
  return !!(db.prepare('SELECT 1 FROM posts WHERE image = ? LIMIT 1').get(url) ??
    db.prepare('SELECT 1 FROM pages WHERE image = ? LIMIT 1').get(url));
}

// Recently failed URLs, remembered briefly (in memory only) so a broken image isn't re-fetched on every page view.
const failed = new Map<string, number>();

export async function proxyImage(url: string): Promise<ProxiedImage | null> {
  const until = failed.get(url);
  if (until && until > Date.now()) return null;
  try {
    const res = await publicFetch(url, {
      headers: { 'user-agent': USER_AGENT, accept: 'image/avif,image/webp,image/png,image/jpeg,image/gif;q=0.8' },
      signal: AbortSignal.timeout(10000),
    });
    const type = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    if (!res.ok || !TYPES.has(type) || Number(res.headers.get('content-length') ?? 0) > MAX_IMAGE_BYTES) {
      await res.body?.cancel().catch(() => {});
      throw new Error('not a usable image');
    }
    const body = Buffer.from(await res.arrayBuffer());
    if (body.length > MAX_IMAGE_BYTES) throw new Error('too large');
    return { body, type };
  } catch {
    if (failed.size > 5000) failed.clear();
    failed.set(url, Date.now() + 3600_000);
    return null;
  }
}
