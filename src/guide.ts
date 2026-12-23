/**
 * An optional local model (via Ollama) that *guides* search but never ranks results:
 *   1. suggests a few related terms, shown to the user, to widen the query
 *   2. picks which unexplored outlinks are worth fetching during live search
 * If Ollama isn't running, both fall back to simple lexical heuristics.
 */

const OLLAMA_URL = process.env.TEIA_OLLAMA_URL ?? 'http://localhost:11434';
const MODEL = process.env.TEIA_OLLAMA_MODEL ?? 'gemma3:4b';
const DISABLED = process.env.TEIA_OLLAMA === 'off';
// Which jobs the model does: "terms" (related terms) and/or "links" (choosing links to follow).
// On a slow CPU, "terms" alone keeps searches snappy: link choice needs a long prompt.
const TASKS = new Set((process.env.TEIA_OLLAMA_TASKS ?? 'terms,links').split(',').map((t) => t.trim()));
// Multiply timeouts on slow machines (e.g. 3 for an older CPU-only server).
const TIMEOUT_SCALE = Number(process.env.TEIA_OLLAMA_TIMEOUT_SCALE ?? 1) || 1;

// Availability is re-checked rather than remembered forever: the model may live on another
// machine (e.g. a desktop on the LAN) that comes and goes.
let available: { result: Promise<boolean>; until: number } | null = null;
const RECHECK_MS = 60_000;
const BACKOFF_MS = 5 * 60_000;  // after a failed or too-slow call, leave the model alone for a while

export function guideModel(): string | null {
  return DISABLED ? null : MODEL;
}

export function guideAvailable(): Promise<boolean> {
  if (DISABLED) return Promise.resolve(false);
  if (!available || Date.now() > available.until) {
    available = {
      until: Date.now() + RECHECK_MS,
      result: fetch(`${OLLAMA_URL}/api/tags`, { signal: AbortSignal.timeout(1500) })
        .then((r) => r.json() as Promise<{ models: { name: string }[] }>)
        .then((j) => j.models.some((m) => m.name === MODEL || m.name === `${MODEL}:latest`))
        .catch(() => false),
    };
  }
  return available.result;
}

function backOff() {
  available = { result: Promise.resolve(false), until: Date.now() + BACKOFF_MS };
}

async function ask<T>(system: string, user: string, schema: object, timeoutMs: number, maxTokens = 64): Promise<T | null> {
  if (!(await guideAvailable())) return null;
  try {
    const res = await fetch(`${OLLAMA_URL}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: AbortSignal.timeout(timeoutMs * TIMEOUT_SCALE),
      body: JSON.stringify({
        model: MODEL,
        stream: false,
        format: schema,
        keep_alive: '30m',
        options: { temperature: 0.1, num_predict: maxTokens },
        messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
      }),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { message?: { content?: string } };
    return JSON.parse(body.message?.content ?? 'null') as T;
  } catch (err) {
    // Unreachable or too slow: stop making searches wait on it for a few minutes.
    if ((err as Error).name === 'TimeoutError' || (err as Error).name === 'TypeError') backOff();
    return null;
  }
}

/** Load the model into memory so the first search isn't slow. */
export async function warmUp(): Promise<void> {
  if (!(await guideAvailable())) return;
  await fetch(`${OLLAMA_URL}/api/generate`, {
    method: 'POST',
    body: JSON.stringify({ model: MODEL, keep_alive: '30m' }),
  }).catch(() => {});
}

/** Up to 4 related search terms (synonyms, the formal name, a key concept). */
export async function expandQuery(q: string): Promise<string[]> {
  if (!TASKS.has('terms')) return [];
  const out = await ask<{ terms: string[] }>(
    'You help a small keyword search engine. Given a query, return up to 4 short alternative keywords or phrases ' +
      'that relevant documents are likely to contain but the query does not: synonyms, formal names, closely related ' +
      'technical terms. Do not repeat query words. No commentary.',
    q,
    { type: 'object', properties: { terms: { type: 'array', items: { type: 'string' }, maxItems: 4 } }, required: ['terms'] },
    15000,
    48,
  );
  const qWords = new Set(q.toLowerCase().split(/\s+/));
  return (out?.terms ?? [])
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t && t.length < 40 && !qWords.has(t))
    .slice(0, 4);
}

export interface LinkCandidate { url: string; anchor: string; fromTitle: string; external: boolean }

/** Choose the k outlinks most likely to lead to pages about the query. */
export async function pickLinks<T extends LinkCandidate>(q: string, candidates: T[], k: number): Promise<{ picks: T[]; by: 'model' | 'heuristic' }> {
  if (candidates.length <= k) return { picks: candidates, by: 'heuristic' };
  const shortlist = lexicalRank(q, candidates).slice(0, 30);
  if (!TASKS.has('links')) return { picks: shortlist.slice(0, k), by: 'heuristic' };

  const listing = shortlist
    .map((c, i) => `${i}. "${c.anchor || '(no text)'}" → ${c.url}  [linked from: ${c.fromTitle.slice(0, 60)}]`)
    .join('\n');
  const out = await ask<{ picks: number[] }>(
    `You decide which links a search crawler should follow. Return the numbers of the ${k} links most likely to lead ` +
      'to a substantive page about the query. Prefer specific articles over home pages, tag pages, logins or social media.',
    `Query: ${q}\n\nLinks:\n${listing}`,
    { type: 'object', properties: { picks: { type: 'array', items: { type: 'integer' }, maxItems: k } }, required: ['picks'] },
    20000,
    40,
  );
  const picks = [...new Set(out?.picks ?? [])].filter((i) => i >= 0 && i < shortlist.length).map((i) => shortlist[i]);
  if (picks.length === 0) return { picks: shortlist.slice(0, k), by: 'heuristic' };
  return { picks: picks.slice(0, k), by: 'model' };
}

function lexicalRank<T extends LinkCandidate>(q: string, candidates: T[]): T[] {
  const terms = q.toLowerCase().split(/\W+/).filter((t) => t.length > 2);
  const score = (c: LinkCandidate) => {
    const hay = `${c.anchor} ${safeDecode(c.url)}`.toLowerCase();
    let s = terms.reduce((acc, t) => acc + (hay.includes(t) ? 2 : 0), 0);
    if (c.external) s += 2;                               // a page's sources beat its internal navigation
    if (c.anchor.split(' ').length >= 3) s += 1;          // descriptive anchors beat "here"
    if (new URL(c.url).pathname.length <= 1) s -= 1;      // bare home pages are rarely the answer
    return s;
  };
  return candidates.map((c) => ({ c, s: score(c) })).sort((a, b) => b.s - a.s).map((x) => x.c);
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}
