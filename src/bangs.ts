import { readFileSync, statSync } from 'node:fs';

/**
 * DuckDuckGo-style bangs: "!w spider silk" or "spider silk !w" jumps straight to Wikipedia.
 * Definitions live in bangs.txt (TEIA_BANGS), re-read whenever the file changes.
 */

const FILE = process.env.TEIA_BANGS ?? 'bangs.txt';

export interface Bang { names: string[]; url: string; description: string }

let cache: { mtime: number; bangs: Map<string, Bang>; list: Bang[] } | null = null;

function load(): { bangs: Map<string, Bang>; list: Bang[] } {
  let mtime = 0;
  try {
    mtime = statSync(FILE).mtimeMs;
  } catch {
    return { bangs: new Map(), list: [] };
  }
  if (cache && cache.mtime === mtime) return cache;
  const bangs = new Map<string, Bang>();
  const list: Bang[] = [];
  for (const raw of readFileSync(FILE, 'utf8').split('\n')) {
    const [entry, description = ''] = raw.split(/\s#\s?/).map((s) => s.trim());
    if (!entry || entry.startsWith('#')) continue;
    const [namesPart, url] = entry.split(/\s+/);
    if (!url || !url.includes('{q}') || !/^https?:\/\//.test(url)) continue;
    const bang = { names: namesPart.toLowerCase().split(','), url, description };
    list.push(bang);
    for (const n of bang.names) bangs.set(n, bang);
  }
  cache = { mtime, bangs, list };
  return cache;
}

export function listBangs(): Bang[] {
  return load().list;
}

/**
 * If the query contains a known !bang, return where to send the searcher.
 * "!" alone means "take me to teia's top result" and is reported as { lucky: true }.
 */
export function resolveBang(q: string): { url: string; bang: string; query: string } | { lucky: true; query: string } | null {
  const tokens = q.trim().split(/\s+/);
  const idx = tokens.findIndex((t) => /^!\S*$/.test(t));
  if (idx < 0) return null;
  const name = tokens[idx].slice(1).toLowerCase();
  const rest = tokens.filter((_, i) => i !== idx).join(' ');
  if (name === '') return rest ? { lucky: true, query: rest } : null;
  const bang = load().bangs.get(name);
  if (!bang) return null;
  // No search terms: go to the site itself.
  if (!rest) return { url: new URL(bang.url.replace('{q}', '')).origin + '/', bang: name, query: '' };
  return { url: bang.url.replace('{q}', encodeURIComponent(rest)), bang: name, query: rest };
}
