/**
 * What buyers say about a listing: reviews (kind 31555, Gamma Markets spec section 5) and NIP-22
 * comments (kind 1111) on it. Read only: the TV never posts either.
 *
 * Everything here is a stranger's say-so, so:
 *   - a review counts only if its `d` is exactly `a:30402:<shop>:<listing d>` for a listing asked
 *     about, and it has a rating labelled exactly "thumb", from 0 to 1;
 *   - one review per author per listing: the newest (it is replaceable), ties to the lower id;
 *   - text is plain, trimmed and capped; categories are short words, and only so many;
 *   - only so many are read from each relay, and in all, rejected ones counting too (see
 *     REVIEW_BUDGET), and none dated more than a minute ahead;
 *   - a comment counts only with exactly one root (`A`), this listing, and one root kind (`K`), 30402.
 * What is asked for names only the listings, never anything about whoever is watching.
 */
import type { NostrEvent } from 'nostr-tools/core';
import { cleanBlock } from './parse';

export const REVIEW_KIND = 31555;
export const COMMENT_KIND = 1111;
/** The most reviews (after keeping one per author and listing) and comments kept for one page. */
export const MAX_REVIEWS = 200;
export const MAX_COMMENTS = 50;
/** The longest review or comment content looked at (longer is not one: never kept, never read). */
export const MAX_CONTENT = 64_000;
/** Review and comment text, in characters. */
export const MAX_TEXT = 1000;
const MAX_CATEGORIES = 6;
/** A little clock difference is allowed; anything further ahead is not believed. */
export const AHEAD_S = 60;
/**
 * How many events one page's reviews or comments may take from each relay (more, and that relay
 * alone is cut off) and from all of them together. Rejected events count too.
 */
export const REVIEW_BUDGET = { perRelay: 300, total: 1500, maxContent: MAX_CONTENT };
export const COMMENT_BUDGET = { perRelay: 100, total: 500, maxContent: MAX_CONTENT };

/** What was found, and whether it was cut short: a relay cut off, the total reached, or no relay finishing. */
export interface Found<T> { items: T[]; partial: boolean }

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
  if (ev.kind !== REVIEW_KIND || ev.content.length > MAX_CONTENT || ev.created_at > now + AHEAD_S) return null;
  const d = ev.tags.find((t) => t[0] === 'd')?.[1];
  if (typeof d !== 'string' || !d.startsWith('a:') || !listings.has(d.slice(2))) return null;
  let thumb: number | null = null;
  const categories: [string, number][] = [];
  for (const t of ev.tags) {
    if (t[0] !== 'rating') continue;
    const s = score(t[1]);
    if (s === null || typeof t[2] !== 'string') continue;
    // The primary rating is labelled exactly "thumb": "THUMB" or " thumb" is not it (nor a category).
    if (t[2] === 'thumb') { thumb ??= s; continue; }
    const label = t[2].toLowerCase();
    if (label === 'thumb' || !/^[\p{L}\p{N}](?:[\p{L}\p{N} _-]{0,22}[\p{L}\p{N}_-])?$/u.test(t[2])) continue;
    if (categories.length < MAX_CATEGORIES && !categories.some(([c]) => c === label)) categories.push([label, s]);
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

/**
 * One review's score, as Gamma section 5 has it: the thumb is half, the average of the categories
 * it gives the other half. With no categories, the thumb is all of it.
 */
export function reviewScore(r: Pick<Review, 'thumb' | 'categories'>): number {
  if (!r.categories.length) return r.thumb;
  return r.thumb * 0.5 + 0.5 * (r.categories.reduce((t, [, s]) => t + s, 0) / r.categories.length);
}

/** 0 to 1 as a whole percentage, rounded once, halves up: 0.145 is 15, not 14 (binary 14.4999…). */
export const asPercent = (v: number): number => Math.round(Number((v * 100).toPrecision(12)));

export interface Summary {
  count: number;
  /** Thumbs up (0.5 or more) and down (under 0.5). */
  up: number;
  down: number;
  /** The average of the reviews' Gamma scores, 0 to 1 (not rounded: see asPercent). */
  score: number;
  /** Each category's average (0 to 1) and how many gave it, most given first. */
  categories: { name: string; average: number; count: number }[];
}

export function summarise(reviews: readonly Review[]): Summary {
  const count = reviews.length;
  const by = new Map<string, { total: number; count: number }>();
  for (const r of reviews) for (const [c, s] of r.categories) { const e = by.get(c) ?? { total: 0, count: 0 }; e.total += s; e.count++; by.set(c, e); }
  return {
    count,
    up: reviews.filter((r) => r.thumb >= 0.5).length,
    down: reviews.filter((r) => r.thumb < 0.5).length,
    score: count ? reviews.reduce((t, r) => t + reviewScore(r), 0) / count : 0,
    categories: [...by].map(([name, e]) => ({ name, average: e.total / e.count, count: e.count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)).slice(0, MAX_CATEGORIES),
  };
}

/**
 * A NIP-22 comment whose root is exactly this listing, or null: one `A` tag, this address, and one
 * `K` tag, 30402. Two roots (or two root kinds) is no root at all. Plain text only, as NIP-22 says.
 */
export function parseComment(ev: NostrEvent, address: string, now = Date.now() / 1000): Comment | null {
  if (ev.kind !== COMMENT_KIND || ev.content.length > MAX_CONTENT || ev.created_at > now + AHEAD_S) return null;
  const roots = ev.tags.filter((t) => t[0] === 'A'), kinds = ev.tags.filter((t) => t[0] === 'K');
  if (roots.length !== 1 || kinds.length !== 1 || roots[0]![1] !== address || kinds[0]![1] !== '30402') return null;
  const text = cleanBlock(ev.content, MAX_TEXT);
  return text ? { id: ev.id, author: ev.pubkey, text, at: ev.created_at } : null;
}

/** Newest first, each once, capped. */
export function newestComments(comments: readonly Comment[]): Comment[] {
  const seen = new Set<string>();
  return comments.filter((c) => !seen.has(c.id) && seen.add(c.id)).sort((a, b) => b.at - a.at || (a.id < b.id ? -1 : 1)).slice(0, MAX_COMMENTS);
}
