/**
 * "Suggested for you": what was looked at on this TV, compared with what Home holds. The comparing
 * of words happens in our own little server on this computer (scripts/vectors.mjs). It gets
 * listings' texts and nothing about who looked at what. If anything is missing or fails there is
 * simply no row, and Home never waits for it.
 */
import { Bounded } from '../bounded';
import type { Product } from '../market/model';
import { categoryOf } from '../market/curate';
import { describe, learnable, type Looks } from './history';
import { MIN_SIGNALS, suggest, type Signal } from './rank';

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;
const BATCH = 32, DIMENSIONS = 384;
/** Compared at most, each time: the newest of what Home read. */
export const MAX_COMPARED = 500;
const MAX_SHOPS = 10, MAX_SIGNALS = 60;
/**
 * How much a short look, a long one, a phone code and a saved shop's listing count. A shop followed on
 * Nostr counts for less than a saved one, and only one of its listings: following someone says less.
 */
const WORTH = { 1: 1, 2: 1.6, 3: 3 } as const, SAVED = 0.6;
export const FOLLOWED = 0.25;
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

/** A forget not answered by then is given up on (and asked again later, if owed). */
const FORGET_TIMEOUT_MS = 10_000;

export class Suggester {
  #known = new Bounded<string, Int8Array>(1500);
  /**
   * `epoch`: the follows epoch now, sent with every question, so the server can refuse one asked before
   * its last forget (from a window that hasn't heard of a sign-out yet). `owed`: the epoch of a forget
   * that may not have reached the server (the page reloaded at once, or it was down): it is sent, and
   * must work, before anything more is sent to be worked out; `paid` is told the epoch of each that works.
   */
  constructor(private readonly fetch: Fetch, private readonly debt?: { owed(): number | null; paid(epoch: number): void; epoch(): number }) {}

  #era = 0;
  /** Forget all that was worked out, here and on the server's disk. False if the server couldn't. */
  async forget(epoch = this.debt?.epoch() ?? Date.now()): Promise<boolean> {
    this.#era++;
    this.#known = new Bounded(1500);
    // Given up on after a while, so one that is never answered doesn't hold up the next try.
    const stop = new AbortController();
    let late: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<false>((r) => { late = setTimeout(() => { stop.abort(); r(false); }, FORGET_TIMEOUT_MS); });
    try {
      // keepalive: it goes even if the page is reloaded straight after (as it is after a sign-out).
      const asked = this.fetch('/api/vectors/forget', { method: 'POST', headers: { 'X-Sofa-Market': '1', 'X-Sofa-Market-Epoch': String(epoch) }, cache: 'no-store', referrerPolicy: 'same-origin', keepalive: true, signal: stop.signal })
        .then((r) => r.ok, () => false);
      const ok = await Promise.race([asked, timeout]);
      if (ok) this.debt?.paid(epoch);
      return ok;
    } catch { return false; } finally { clearTimeout(late); }
  }

  /** Fills in what isn't known yet, a few at a time. Throws if the server can't, or once nobody wants it. */
  async #learn(items: readonly { id: string; text: string }[], at: number, signal?: AbortSignal): Promise<void> {
    const owed = this.debt?.owed() ?? null;
    if (owed !== null && !(await this.forget(owed))) throw new Error('forget owed');
    // The epoch of what is being learnt, as the run began (`at`), not as it is now: every batch says it,
    // so a run that began before a sign-out elsewhere is refused from then on, however late its batches go.
    const epoch = String(at);
    const era = this.#era, ask = [...new Map(items.filter((i) => i.text && !this.#known.get(i.id)).map((i) => [i.id, i])).values()].sort((a, b) => (a.id < b.id ? -1 : 1));
    for (let i = 0; i < ask.length; i += BATCH) {
      signal?.throwIfAborted();
      const some = ask.slice(i, i + BATCH);
      const r = await this.fetch('/api/vectors', { method: 'POST', headers: { 'X-Sofa-Market': '1', 'X-Sofa-Market-Epoch': epoch, 'Content-Type': 'application/json' }, cache: 'no-store', referrerPolicy: 'same-origin', ...(signal ? { signal } : {}), body: JSON.stringify({ items: some.map(({ id, text }) => ({ id, text })) }) });
      const vectors = r.ok ? ((await r.json()) as { vectors?: unknown }).vectors : null;
      if (!Array.isArray(vectors) || vectors.length !== some.length) throw new Error('no vectors');
      if (era !== this.#era) throw new Error('forgotten');
      some.forEach(({ id }, n) => { const v = bytes(vectors[n]); if (v) this.#known.set(id, v); });
    }
  }

  /** Is there enough to go on? Only then is it worth reading and comparing more. */
  static enough(looks: Looks, shops: readonly Shop[], followed: readonly Shop[] = []): boolean { return looks.on && looks.looks.length + shops.length + followed.length >= MIN_SIGNALS; }

  /**
   * The row, best first; [] if there is too little to go on or nothing is really alike. Never throws.
   * Only the newest of what Home read for everybody is worked out, the same whatever was looked at,
   * and only what was looked at among those counts: nothing else about the viewer reaches the server.
   * `followed`: shops followed on Nostr (signed in), the most recently followed first. `epoch`: the
   * follows epoch as what is picked from began to be gathered (by default, now).
   */
  async pick(looks: Looks, pool: readonly Product[], shops: readonly Shop[], seed: string, opts: { now?: number; signal?: AbortSignal; followed?: readonly Shop[]; epoch?: number } = {}): Promise<Pick[]> {
    const at = opts.epoch ?? this.debt?.epoch() ?? Date.now();
    const now = opts.now ?? Date.now();
    if (!looks.on) return [];
    const batch = pool.filter(learnable).sort((a, b) => b.createdAt - a.createdAt || (a.address < b.address ? -1 : 1)).slice(0, MAX_COMPARED);
    const of = new Map(batch.map((p) => [p.address, p]));
    const signals: Omit<Signal, 'vector'>[] = looks.looks.slice(0, MAX_SIGNALS).flatMap((l) => {
      const p = of.get(l.address);
      return p ? [{ address: p.address, title: l.title, shop: p.pubkey, kind: categoryOf(p), weight: WORTH[l.how], at: l.at }] : [];
    });
    for (const s of [...shops].sort((a, b) => b.addedAt - a.addedAt).slice(0, MAX_SHOPS)) {
      for (const p of batch.filter((x) => x.pubkey === s.pubkey).slice(0, 2)) signals.push({ address: p.address, title: s.name, shop: p.pubkey, kind: categoryOf(p), weight: SAVED, at: s.addedAt, saved: true });
    }
    // Only from what is learnable, like everything else: a followed shop's sensitive listings say nothing.
    const saved = new Set(shops.map((s) => s.pubkey));
    let follows = 0;
    for (const s of opts.followed ?? []) {
      const p = follows < MAX_SHOPS && !saved.has(s.pubkey) ? batch.find((x) => x.pubkey === s.pubkey) : undefined;
      if (!p) continue;
      follows++;
      signals.push({ address: p.address, title: s.name, shop: p.pubkey, kind: categoryOf(p), weight: FOLLOWED, at: s.addedAt, saved: true, follow: true });
    }
    if (new Set(signals.map((s) => (s.saved ? s.shop : s.address))).size < MIN_SIGNALS) return [];
    try {
      await this.#learn(batch.map((p) => ({ id: p.id, text: describe(p) })), at, opts.signal);
    } catch { return []; }
    if (opts.signal?.aborted) return [];
    const vector = (address: string) => { const p = of.get(address); return p ? this.#known.get(p.id) : undefined; };
    const picked = suggest(
      signals.flatMap((s) => { const v = vector(s.address); return v ? [{ ...s, vector: v }] : []; }),
      batch.flatMap((p) => { const v = this.#known.get(p.id), kind = categoryOf(p); return v ? [{ address: p.address, title: p.title, shop: p.pubkey, kind, vector: v, wild: !NOT_WILD.has(kind) }] : []; }),
      { seed, now, refused: looks.refused.map((r) => { const v = vector(r.address); return { address: r.address, ...(v ? { vector: v } : {}) }; }) },
    );
    return picked.map((s) => ({ product: of.get(s.address)!, because: s.because }));
  }
}
