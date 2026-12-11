/**
 * "Suggested for you": what is most like the things looked at lately, kept varied. Numbers in,
 * numbers out: it knows nothing of models, relays or screens.
 */
import { chance } from '../market/rows';

export type Vector = ArrayLike<number>;
/** Something they showed interest in. `weight`: how much. */
export interface Signal { address: string; title: string; shop: string; kind: string; weight: number; at: number; vector: Vector; /** A shop, not one listing: saved, or (`follow`) followed on Nostr. */ saved?: boolean; follow?: boolean }
/** `wild`: the sort of thing to show someone who didn't ask for it. */
export interface Candidate { address: string; title: string; shop: string; kind: string; vector: Vector; wild?: boolean }
export interface Suggested { address: string; because: string; wildcard: boolean; like: number }

export const MIN_SIGNALS = 3, MIN_SUGGESTED = 5, MAX_SUGGESTED = 12;
const KIND = 0.04;
const PER_SHOP = 2, PER_KIND = 5, WILDCARDS = 2, MAX_INTERESTS = 6, AGAIN = 0.02, MAX_FAIR = 3;
/** A signal counts half as much after this long. */
const HALF_LIFE_MS = 21 * 86_400_000;
/** How alike two listings are, 0 to 1, as this model measures it (see README). */
export interface Scale { related: number; /** Less sure: only a few of these. */ fair: number; same: number; copy: number }
export const SCALE: Scale = { related: 0.62, fair: 0.55, same: 0.65, copy: 0.93 };

export function alike(a: Vector, b: Vector): number {
  let dot = 0, x = 0, y = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i]! * b[i]!; x += a[i]! * a[i]!; y += b[i]! * b[i]!; }
  return x && y ? dot / Math.sqrt(x * y) : 0;
}
const key = (t: string) => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** Separate interests, the strongest first: someone who likes coffee and lamps likes neither's average. */
export function interests(signals: readonly Signal[], now: number, scale = SCALE): { weight: number; signals: Signal[] }[] {
  const worth = (s: Signal) => s.weight * 0.5 ** (Math.max(0, now - s.at) / HALF_LIFE_MS);
  const out: { weight: number; signals: Signal[] }[] = [];
  for (const s of [...signals].sort((a, b) => worth(b) - worth(a) || (a.address < b.address ? -1 : 1))) {
    const best = out.map((c) => ({ c, like: alike(c.signals[0]!.vector, s.vector) })).sort((a, b) => b.like - a.like)[0];
    if (best && best.like >= scale.same) { best.c.signals.push(s); best.c.weight += worth(s); }
    else out.push({ weight: worth(s), signals: [s] });
  }
  return out.sort((a, b) => b.weight - a.weight).slice(0, MAX_INTERESTS);
}

export function suggest(signals: readonly Signal[], candidates: readonly Candidate[], opts: { seed: string; now?: number; refused?: readonly { address: string; vector?: Vector }[]; scale?: Scale }): Suggested[] {
  const scale = opts.scale ?? SCALE, now = opts.now ?? Date.now();
  if (new Set(signals.map((s) => (s.saved ? s.shop : s.address))).size < MIN_SIGNALS) return [];
  const groups = interests(signals, now, scale), strongest = groups[0]!.weight;
  const seen = new Set([...signals.map((s) => s.address), ...(opts.refused ?? []).map((r) => r.address)]), seenTitles = new Set(signals.map((s) => key(s.title)));
  const refused = (opts.refused ?? []).filter((r) => r.vector);

  const scored = candidates.filter((c) => !seen.has(c.address) && !seenTitles.has(key(c.title))).map((c) => {
    let score = 0, group = 0, like = 0, why = signals[0]!;
    groups.forEach((g, i) => {
      for (const s of g.signals) {
        // The same kind of thing is a little more alike than the words alone say, and another kind a little less.
        const a = alike(s.vector, c.vector) + (s.kind === 'other' || c.kind === 'other' ? -KIND / 2 : s.kind === c.kind ? KIND : -KIND), worth = a + 0.06 * Math.sqrt(g.weight / strongest);
        if (worth > score) { score = worth; group = i; like = a; why = s; }
      }
    });
    return { c, score, group, like, why };
  }).filter((x) => !refused.some((r) => alike(r.vector!, x.c.vector) >= (scale.copy + x.like) / 2 || alike(r.vector!, x.c.vector) > x.like + 0.05)).sort((a, b) => b.score - a.score || (a.c.address < b.c.address ? -1 : 1));

  const out: (typeof scored[number] & { wildcard: boolean })[] = [], shops = new Map<string, number>(), kinds = new Map<string, number>(), reasons = new Map<string, number>(), of = new Map<number, number>();
  const bump = <K>(m: Map<K, number>, k: K) => m.set(k, (m.get(k) ?? 0) + 1);
  const allowed = (x: typeof scored[number]) => (shops.get(x.c.shop) ?? 0) < PER_SHOP && (kinds.get(x.c.kind) ?? 0) < PER_KIND
    && !out.some((o) => key(o.c.title) === key(x.c.title) || alike(o.c.vector, x.c.vector) >= scale.copy);
  const take = (x: typeof scored[number], wildcard: boolean) => { out.push({ ...x, wildcard }); bump(shops, x.c.shop); bump(kinds, x.c.kind); if (!wildcard) { bump(reasons, x.why.address); bump(of, x.group); } };

  const good = scored.filter((x) => x.like >= scale.fair);
  while (out.length < MAX_SUGGESTED - WILDCARDS) {
    // The best left, less what its interest has had already, so a second one gets its share, and less
    // if it is much like something already chosen.
    let best: typeof scored[number] | undefined, value = -Infinity;
    for (const x of good) {
      const v = x.score - AGAIN * (reasons.get(x.why.address) ?? 0) - 0.035 * (of.get(x.group) ?? 0) / Math.sqrt(groups[x.group]!.weight / strongest) - 0.3 * Math.max(0, ...out.map((o) => alike(o.c.vector, x.c.vector) - 0.6));
      if (x.like < scale.related && out.filter((o) => o.like < scale.related).length >= MAX_FAIR) continue;
      if (v > value && !out.some((o) => o.c === x.c) && allowed(x)) { best = x; value = v; }
    }
    if (!best) break;
    take(best, false);
  }
  // Never padded: too few that are really alike, and there is no row.
  if (out.length < MIN_SUGGESTED) return [];
  // One or two from elsewhere, so it doesn't only ever show more of the same. They say so.
  const other = scored.filter((x) => x.c.wild && x.like < scale.fair && !kinds.has(x.c.kind)).sort((a, b) => chance(`${opts.seed}\nwild\n${b.c.address}`) - chance(`${opts.seed}\nwild\n${a.c.address}`));
  let spot = 4;
  for (const x of other) {
    if (out.filter((o) => o.wildcard).length >= WILDCARDS) break;
    if (kinds.has(x.c.kind) || !allowed(x)) continue;
    take(x, true);
    out.splice(Math.min(spot, out.length - 1), 0, out.pop()!);
    spot += 5;
  }
  return out.map((x) => ({ address: x.c.address, wildcard: x.wildcard, like: x.like, because: x.wildcard ? 'Something different' : x.why.saved ? (x.why.follow ? `Because you follow ${x.why.title}` : `Because you saved ${x.why.title}`) : `Because you looked at “${x.why.title}”` }));
}
