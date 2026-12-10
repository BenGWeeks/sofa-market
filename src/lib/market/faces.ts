/**
 * Shops' names and pictures for lists. They come from a different place than the listings (each
 * seller's Nostr profile), so they always arrive later. To keep "who is this?" short:
 *  - every name and picture is remembered on this TV and shown at once, then refreshed quietly;
 *  - all the shops on screen are asked for together, and each shows as soon as any relay answers;
 *  - until we know, a shop is "loading" (a soft placeholder), never "unnamed". Only after the
 *    lookup ends without a name does it get a short stand-in made from its public key.
 */
import { npubEncode } from 'nostr-tools/nip19';
import type { MerchantProfile } from './model';
import { safeUrl } from './parse';

export interface Face { status: 'loading' | 'known' | 'none'; name: string; picture: string }
interface Saved { name: string; picture: string; at: number; seen: number }

export interface FaceStore { load(): unknown; save(faces: Record<string, Saved>): void }
export const localFaceStore = (key = 'sofa-market:shop-faces'): FaceStore => ({
  load: () => { try { return JSON.parse(localStorage.getItem(key) ?? '{}'); } catch { return {}; } },
  save: (faces) => { try { localStorage.setItem(key, JSON.stringify(faces)); } catch { /* full: names just load again next time */ } },
});

/** Look shops up, calling `found` for each profile as it arrives. */
export type AskProfiles = (pubkeys: string[], found: (p: MerchantProfile, createdAt: number) => void) => Promise<void>;

export const MAX_FACES = 800;
const BATCH = 150;
const GATHER_MS = 30;
const SAVE_MS = 1000;

/** "Shop npub1abcd…": something to tell two nameless shops apart by. */
export const standInName = (pubkey: string): string => `Shop ${npubEncode(pubkey).slice(0, 9)}…`;

export class Faces {
  #known = new Map<string, Saved>();
  #asked = new Set<string>();
  #ended = new Set<string>();
  #queue = new Set<string>();
  #gather: ReturnType<typeof setTimeout> | undefined;
  #saving: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly opts: { ask: AskProfiles; store?: FaceStore; onChange?: () => void; now?: () => number }) {
    const loaded = opts.store?.load();
    if (!loaded || typeof loaded !== 'object') return;
    for (const [pubkey, v] of Object.entries(loaded as Record<string, Partial<Saved> | null>)) {
      if (!/^[0-9a-f]{64}$/.test(pubkey) || typeof v?.name !== 'string') continue;
      this.#known.set(pubkey, { name: v.name.slice(0, 60), picture: safeUrl(v.picture), at: Number(v.at) || 0, seen: Number(v.seen) || 0 });
    }
  }

  get(pubkey: string): Face {
    const k = this.#known.get(pubkey);
    if (k?.name) return { status: 'known', name: k.name, picture: k.picture };
    return { status: this.#ended.has(pubkey) ? 'none' : 'loading', name: this.#ended.has(pubkey) ? standInName(pubkey) : '', picture: k?.picture ?? '' };
  }

  /** These shops are on screen. Each is looked up once per visit, together with the others. */
  want(pubkeys: Iterable<string>): void {
    for (const p of pubkeys) if (!this.#asked.has(p)) { this.#asked.add(p); this.#queue.add(p); }
    if (this.#queue.size) this.#gather ??= setTimeout(() => void this.#flush(), GATHER_MS);
  }

  /** A profile somebody else fetched (a shop's own page) is just as good. */
  learn(p: Pick<MerchantProfile, 'pubkey' | 'name' | 'picture'>, createdAt = 0): void {
    const had = this.#known.get(p.pubkey);
    if (had && had.at > createdAt) return;
    this.#known.set(p.pubkey, { name: p.name, picture: p.picture, at: createdAt, seen: (this.opts.now ?? Date.now)() });
    if (had?.name === p.name && had.picture === p.picture) return;
    this.opts.onChange?.();
    if (this.opts.store) this.#saving ??= setTimeout(() => this.#save(), SAVE_MS);
  }

  async #flush(): Promise<void> {
    this.#gather = undefined;
    const all = [...this.#queue];
    this.#queue.clear();
    const batches: string[][] = [];
    for (let i = 0; i < all.length; i += BATCH) batches.push(all.slice(i, i + BATCH));
    await Promise.all(batches.map(async (batch) => {
      try {
        await this.opts.ask(batch, (p, at) => this.learn(p, at));
      } catch {
        for (const p of batch) this.#asked.delete(p); // nobody answered: worth asking again later
      }
      for (const p of batch) this.#ended.add(p);
      this.opts.onChange?.();
    }));
  }

  #save(): void {
    this.#saving = undefined;
    const newest = [...this.#known].sort((a, b) => b[1].seen - a[1].seen).slice(0, MAX_FACES);
    this.opts.store?.save(Object.fromEntries(newest));
  }
}
