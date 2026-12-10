/**
 * "Suggested for you": what was looked at on this TV, compared with what Home holds. The comparing
 * of words happens in our own little server on this computer (scripts/vectors.mjs). It gets
 * listings' texts and nothing about who looked at what. If anything is missing or fails there is
 * simply no row, and Home never waits for it.
 */
import { Bounded } from '../bounded';
import type { Product } from '../market/model';
import { categoryOf } from '../market/curate';
import { chance } from '../market/rows';
import { describe, learnable, type Looks } from './history';
import { MIN_SIGNALS, suggest, type Signal } from './rank';

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;
const BATCH = 32, DIMENSIONS = 384;
/** Compared at most, each time: those that share words with what they look at, others of those kinds, then any. */
export const MAX_COMPARED = 500;
const WORDS_SHARE = 250, ALIKE_SHARE = 420, MAX_SHOPS = 10, MAX_SIGNALS = 60;
/** How much a short look, a long one, a phone code and a saved shop's listing count. */
const WORTH = { 1: 1, 2: 1.6, 3: 3 } as const, SAVED = 0.6;
/** Not the sort of thing to show someone out of the blue. */
const NOT_WILD = new Set(['other', 'services', 'digital', 'property', 'vehicles']);

/** A good row, found without reading more. */
export const PLENTY = 6;

export interface Shop { pubkey: string; name: string; addedAt: number }
export interface Pick { product: Product; because: string }

export async function canSuggest(get: Fetch): Promise<boolean> {
  try {
    const r = await get('/api/capabilities', { cache: 'no-store' });
    return r.ok && ((await r.json()) as { suggestions?: unknown } | null)?.suggestions === true;
  } catch { return false; }
}

const bytes = (b64: unknown): Int8Array | null => {
  if (typeof b64 !== 'string' || b64.length !== DIMENSIONS * 4 / 3) return null;
  try { return Int8Array.from(atob(b64), (c) => (c.charCodeAt(0) << 24) >> 24); } catch { return null; }
};

const words = (text: string): string[] => [...new Set(text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [])];
/** The words in `texts` that few of `all` have, and how much each tells. */
function rare(texts: readonly string[], all: readonly string[]): Map<string, number> {
  const mine = new Set(texts.flatMap(words)), count = new Map<string, number>(), most = Math.max(4, all.length / 25);
  for (const t of all) for (const w of words(t)) if (mine.has(w)) count.set(w, (count.get(w) ?? 0) + 1);
  return new Map([...count].filter(([, n]) => n <= most).map(([w, n]) => [w, Math.log(all.length / n)]));
}

export class Suggester {
  #known = new Bounded<string, Int8Array>(1500);
  constructor(private readonly fetch: Fetch) {}

  /** Forget all that was worked out, here and on the server's disk. */
  forget(): void {
    this.#known = new Bounded(1500);
    void this.fetch('/api/vectors/forget', { method: 'POST', headers: { 'X-Sofa-Market': '1' }, cache: 'no-store', referrerPolicy: 'same-origin' }).catch(() => {});
  }

  /** Fills in what isn't known yet, a few at a time. Throws if the server can't, or once nobody wants it. */
  async #learn(items: readonly { id: string; text: string }[], signal?: AbortSignal): Promise<void> {
    // By id, so that neither the server nor what it keeps can tell what was looked at from what it is compared with.
    const ask = [...new Map(items.filter((i) => i.text && !this.#known.get(i.id)).map((i) => [i.id, i])).values()].sort((a, b) => (a.id < b.id ? -1 : 1));
    for (let i = 0; i < ask.length; i += BATCH) {
      signal?.throwIfAborted();
      const some = ask.slice(i, i + BATCH);
      const r = await this.fetch('/api/vectors', { method: 'POST', headers: { 'X-Sofa-Market': '1', 'Content-Type': 'application/json' }, cache: 'no-store', referrerPolicy: 'same-origin', ...(signal ? { signal } : {}), body: JSON.stringify({ items: some.map(({ id, text }) => ({ id, text })) }) });
      const vectors = r.ok ? ((await r.json()) as { vectors?: unknown }).vectors : null;
      if (!Array.isArray(vectors) || vectors.length !== some.length) throw new Error('no vectors');
      some.forEach(({ id }, n) => { const v = bytes(vectors[n]); if (v) this.#known.set(id, v); });
    }
  }

  /** Is there enough to go on? Only then is it worth reading and comparing more. */
  static enough(looks: Looks, shops: readonly Shop[]): boolean { return looks.on && looks.looks.length + shops.length >= MIN_SIGNALS; }

  /** The row, best first; [] if there is too little to go on or nothing is really alike. Never throws. */
  async pick(looks: Looks, pool: readonly Product[], shops: readonly Shop[], seed: string, opts: { now?: number; signal?: AbortSignal } = {}): Promise<Pick[]> {
    const now = opts.now ?? Date.now();
    if (!looks.on) return [];
    const good = pool.filter(learnable), known = new Map(pool.map((p) => [p.address, p]));
    const signals: (Omit<Signal, 'vector'> & { id: string; text: string })[] = looks.looks.slice(0, MAX_SIGNALS).map((l) => {
      const p = known.get(l.address);
      return { id: l.id, text: l.text, address: l.address, title: l.title, shop: l.address.slice(6, 70), kind: p ? categoryOf(p) : 'other', weight: WORTH[l.how], at: l.at };
    });
    for (const s of [...shops].sort((a, b) => b.addedAt - a.addedAt).slice(0, MAX_SHOPS)) {
      for (const p of good.filter((x) => x.pubkey === s.pubkey).sort((a, b) => b.createdAt - a.createdAt).slice(0, 2)) {
        signals.push({ id: p.id, text: describe(p), address: p.address, title: s.name, shop: p.pubkey, kind: categoryOf(p), weight: SAVED, at: s.addedAt, saved: true });
      }
    }
    if (new Set(signals.map((s) => (s.saved ? s.shop : s.address))).size < MIN_SIGNALS) return [];

    const kinds = new Set(signals.map((s) => s.kind)), newest = [...good].sort((a, b) => b.createdAt - a.createdAt || (a.address < b.address ? -1 : 1));
    // Words are a poor judge of likeness, but quick, and good enough to choose what is worth comparing.
    const said = rare(signals.map((s) => s.text), good.map(describe)), shares = (p: Product) => words(describe(p)).reduce((sum, w) => sum + (said.get(w) ?? 0), 0);
    const close = newest.map((p) => ({ p, n: shares(p) })).filter((x) => x.n > 0).sort((a, b) => b.n - a.n).slice(0, WORDS_SHARE).map((x) => x.p), has = new Set(close);
    const alike = [...close, ...newest.filter((p) => !has.has(p) && kinds.has(categoryOf(p)))].slice(0, ALIKE_SHARE);
    for (const p of alike) has.add(p);
    // The same others each visit, as each is slow to work out the first time.
    const rest = newest.filter((p) => !has.has(p)).map((p) => ({ p, at: chance(`others\n${p.address}`) })).sort((a, b) => b.at - a.at).map((x) => x.p);
    const candidates = [...alike, ...rest].slice(0, MAX_COMPARED);
    try {
      await this.#learn([...signals, ...looks.refused, ...candidates.map((p) => ({ id: p.id, text: describe(p) }))], opts.signal);
    } catch { return []; }
    if (opts.signal?.aborted) return [];

    const of = new Map(candidates.map((p) => [p.address, p]));
    const picked = suggest(
      signals.flatMap((s) => { const vector = this.#known.get(s.id); return vector ? [{ ...s, vector }] : []; }),
      candidates.flatMap((p) => { const vector = this.#known.get(p.id), kind = categoryOf(p); return vector ? [{ address: p.address, title: p.title, shop: p.pubkey, kind, vector, wild: !NOT_WILD.has(kind) }] : []; }),
      { seed, now, refused: looks.refused.map((r) => ({ address: r.address, ...(this.#known.get(r.id) ? { vector: this.#known.get(r.id)! } : {}) })) },
    );
    return picked.map((s) => ({ product: of.get(s.address)!, because: s.because }));
  }
}
