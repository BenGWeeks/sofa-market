/**
 * What buyers say about a listing: reviews (kind 31555, Gamma Markets spec section 5) and NIP-22
 * comments (kind 1111) on it. Read only: the TV never posts either.
 *
 * Everything here is a stranger's say-so, so:
 *   - a review counts only if its `d` is exactly `a:30402:<shop>:<listing d>` for a listing asked
 *     about, and it has a "thumb" rating from 0 to 1;
 *   - one review per author per listing: the newest (it is replaceable), ties to the lower id;
 *   - text is plain, trimmed and capped; categories are short words, and only so many;
 *   - only so many are read, and none dated in the future.
 * What is asked for names only the listings, never anything about whoever is watching.
 */
import type { NostrEvent } from 'nostr-tools/core';
import { clean, cleanBlock } from './parse';

export const REVIEW_KIND = 31555;
export const COMMENT_KIND = 1111;
/** The most reviews (after keeping one per author and listing) and comments kept for one page. */
export const MAX_REVIEWS = 200;
export const MAX_COMMENTS = 50;
/** Review and comment text, in characters. */
export const MAX_TEXT = 1000;
const MAX_CATEGORIES = 6;
/** A little clock difference is allowed; anything further ahead is not believed. */
const AHEAD_S = 10 * 60;

export interface Review { id: string; author: string; listing: string; thumb: number; categories: [string, number][]; text: string; at: number }
export interface Comment { id: string; author: string; text: string; at: number }

/** The review `d` for a listing's address (30402:<shop>:<d>). */
export const reviewTag = (address: string): string => `a:${address}`;

const score = (v: unknown): number | null => {
  if (typeof v !== 'string' || !/^\s*(0(\.\d+)?|1(\.0+)?|\.\d+)\s*$/.test(v)) return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n <= 1 ? n : null;
};

/** A review of one of `listings` (their addresses), or null. */
export function parseReview(ev: NostrEvent, listings: ReadonlySet<string>, now = Date.now() / 1000): Review | null {
  if (ev.kind !== REVIEW_KIND || ev.content.length > 64_000 || ev.created_at > now + AHEAD_S) return null;
  const d = ev.tags.find((t) => t[0] === 'd')?.[1];
  if (typeof d !== 'string' || !d.startsWith('a:') || !listings.has(d.slice(2))) return null;
  let thumb: number | null = null;
  const categories: [string, number][] = [];
  for (const t of ev.tags) {
    if (t[0] !== 'rating') continue;
    const s = score(t[1]), label = clean(t[2], 24).toLowerCase();
    if (s === null || !label) continue;
    if (label === 'thumb') { thumb ??= s; continue; }
    if (categories.length < MAX_CATEGORIES && /^[\p{L}\p{N} _-]+$/u.test(label) && !categories.some(([c]) => c === label)) categories.push([label, s]);
  }
  if (thumb === null) return null;
  return { id: ev.id, author: ev.pubkey, listing: d.slice(2), thumb, categories, text: cleanBlock(ev.content, MAX_TEXT), at: ev.created_at };
}

/** One per author and listing (the newest), newest first, capped. */
export function newestPerAuthor(reviews: readonly Review[]): Review[] {
  const best = new Map<string, Review>();
  for (const r of reviews) {
    const k = `${r.author}|${r.listing}`, had = best.get(k);
    if (!had || r.at > had.at || (r.at === had.at && r.id < had.id)) best.set(k, r);
  }
  return [...best.values()].sort((a, b) => b.at - a.at || (a.id < b.id ? -1 : 1)).slice(0, MAX_REVIEWS);
}

export interface Summary {
  count: number;
  /** Thumbs above and below the middle (a 0.5 counts as neither). */
  up: number;
  down: number;
  /** The average thumb, as a whole percentage. */
  percent: number;
  /** Each category's average (0 to 1) and how many gave it, most given first. */
  categories: { name: string; average: number; count: number }[];
}

export function summarise(reviews: readonly Review[]): Summary {
  const count = reviews.length;
  const by = new Map<string, { total: number; count: number }>();
  for (const r of reviews) for (const [c, s] of r.categories) { const e = by.get(c) ?? { total: 0, count: 0 }; e.total += s; e.count++; by.set(c, e); }
  return {
    count,
    up: reviews.filter((r) => r.thumb > 0.5).length,
    down: reviews.filter((r) => r.thumb < 0.5).length,
    percent: count ? Math.round((100 * reviews.reduce((t, r) => t + r.thumb, 0)) / count) : 0,
    categories: [...by].map(([name, e]) => ({ name, average: e.total / e.count, count: e.count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)).slice(0, MAX_CATEGORIES),
  };
}

/** A NIP-22 comment whose root (`A`) is exactly this listing, or null. Plain text only, as NIP-22 says. */
export function parseComment(ev: NostrEvent, address: string, now = Date.now() / 1000): Comment | null {
  if (ev.kind !== COMMENT_KIND || ev.content.length > 64_000 || ev.created_at > now + AHEAD_S) return null;
  if (!ev.tags.some((t) => t[0] === 'A' && t[1] === address) || !ev.tags.some((t) => t[0] === 'K' && t[1] === '30402')) return null;
  const text = cleanBlock(ev.content, MAX_TEXT);
  return text ? { id: ev.id, author: ev.pubkey, text, at: ev.created_at } : null;
}

/** Newest first, each once, capped. */
export function newestComments(comments: readonly Comment[]): Comment[] {
  const seen = new Set<string>();
  return comments.filter((c) => !seen.has(c.id) && seen.add(c.id)).sort((a, b) => b.at - a.at || (a.id < b.id ? -1 : 1)).slice(0, MAX_COMMENTS);
}
