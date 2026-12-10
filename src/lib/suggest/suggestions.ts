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
/** Compared at most, each time: those of the kinds they look at, then others. */
export const MAX_COMPARED = 600;
const ALIKE_SHARE = 450, MAX_SHOPS = 10, MAX_SIGNALS = 60;
/** How much a short look, a long one, a phone code and a saved shop's listing count. */
const WORTH = { 1: 1, 2: 1.6, 3: 3 } as const, SAVED = 0.6;
/** Not the sort of thing to show someone out of the blue. */
const NOT_WILD = new Set(['other', 'services', 'digital', 'property', 'vehicles']);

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

export class Suggester {
  #known = new Bounded<string, Int8Array>(1500);
  constructor(private readonly fetch: Fetch) {}

  /** Fills in what isn't known yet, a few at a time. Throws if the server can't. */
  async #learn(items: readonly { id: string; text: string }[], wanted: () => boolean): Promise<void> {
    const ask = [...new Map(items.filter((i) => i.text && !this.#known.get(i.id)).map((i) => [i.id, i])).values()];
    for (let i = 0; i < ask.length; i += BATCH) {
      if (!wanted()) return;
      const some = ask.slice(i, i + BATCH);
      const r = await this.fetch('/api/vectors', { method: 'POST', headers: { 'X-Sofa-Market': '1', 'Content-Type': 'application/json' }, cache: 'no-store', referrerPolicy: 'same-origin', body: JSON.stringify({ items: some.map(({ id, text }) => ({ id, text })) }) });
      const vectors = r.ok ? ((await r.json()) as { vectors?: unknown }).vectors : null;
      if (!Array.isArray(vectors) || vectors.length !== some.length) throw new Error('no vectors');
      some.forEach(({ id }, n) => { const v = bytes(vectors[n]); if (v) this.#known.set(id, v); });
    }
  }

  /** The row, best first; [] if there is too little to go on or nothing is really alike. Never throws. */
  async pick(looks: Looks, pool: readonly Product[], shops: readonly Shop[], seed: string, opts: { now?: number; wanted?: () => boolean } = {}): Promise<Pick[]> {
    const now = opts.now ?? Date.now(), wanted = opts.wanted ?? (() => true);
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
    const alike = newest.filter((p) => kinds.has(categoryOf(p))).slice(0, ALIKE_SHARE), has = new Set(alike);
    const rest = newest.filter((p) => !has.has(p)).map((p) => ({ p, at: chance(`${seed}\nothers\n${p.address}`) })).sort((a, b) => b.at - a.at).map((x) => x.p);
    const candidates = [...alike, ...rest].slice(0, MAX_COMPARED);
    try {
      await this.#learn([...signals, ...looks.refused, ...candidates.map((p) => ({ id: p.id, text: describe(p) }))], wanted);
    } catch { return []; }
    if (!wanted()) return [];

    const of = new Map(candidates.map((p) => [p.address, p]));
    const picked = suggest(
      signals.flatMap((s) => { const vector = this.#known.get(s.id); return vector ? [{ ...s, vector }] : []; }),
      candidates.flatMap((p) => { const vector = this.#known.get(p.id), kind = categoryOf(p); return vector ? [{ address: p.address, title: p.title, shop: p.pubkey, kind, vector, wild: !NOT_WILD.has(kind) }] : []; }),
      { seed, now, refused: looks.refused.map((r) => ({ address: r.address, ...(this.#known.get(r.id) ? { vector: this.#known.get(r.id)! } : {}) })) },
    );
    return picked.map((s) => ({ product: of.get(s.address)!, because: s.because }));
  }
}
