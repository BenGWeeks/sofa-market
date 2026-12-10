/** Reviews (kind 31555) and NIP-22 comments: what counts, the sums, one per author, and clean text. */
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import type { Filter } from 'nostr-tools/filter';
import { describe, expect, it } from 'vitest';
import { Catalog, MAX_REVIEWED } from '../src/lib/market/catalog';
import { MAX_TEXT, newestComments, newestPerAuthor, parseComment, parseReview, summarise, type Review } from '../src/lib/market/reviews';
import { fakeQuery, MERCHANT, signed } from './helpers/fakes';

const VASE = `30402:${MERCHANT}:vase`, JUG = `30402:${MERCHANT}:jug`;
const listings = new Set([VASE, JUG]);
const people = Array.from({ length: 4 }, () => generateSecretKey());
const NOW = 1_765_000_000;
const review = (who: number, d: string, ratings: string[][], text = 'Lovely.', at = NOW) => signed(people[who]!, 31555, [['d', d], ...ratings.map((r) => ['rating', ...r])], text, at);
const r = (thumb: number, cats: [string, number][] = [], at = NOW, listing = VASE, author = 'x', id = `${at}${author}`): Review => ({ id, author, listing, thumb, categories: cats, text: '', at });

describe('which reviews count', () => {
  it('only one whose d is exactly a:<this listing’s address>', () => {
    expect(parseReview(review(0, `a:${VASE}`, [['1', 'thumb']]), listings, NOW)).toMatchObject({ listing: VASE, thumb: 1, author: getPublicKey(people[0]!) });
    for (const d of [VASE, `a:${VASE}x`, `a:30402:${MERCHANT}:other`, `a:30402:${MERCHANT.toUpperCase()}:vase`, `a:30405:${MERCHANT}:vase`, ` a:${VASE}`, '']) {
      expect(parseReview(review(0, d, [['1', 'thumb']]), listings, NOW), d).toBeNull();
    }
    expect(parseReview(signed(people[0]!, 31555, [['rating', '1', 'thumb']], 'no d'), listings, NOW)).toBeNull();
    expect(parseReview(signed(people[0]!, 30402, [['d', `a:${VASE}`], ['rating', '1', 'thumb']]), listings, NOW)).toBeNull();
  });

  it('needs a thumb from 0 to 1; other scores outside that are dropped', () => {
    const thumb = (v: string) => parseReview(review(0, `a:${VASE}`, [[v, 'thumb']]), listings, NOW)?.thumb ?? null;
    expect([thumb('0'), thumb('1'), thumb('0.75'), thumb('1.0'), thumb('.5')]).toEqual([0, 1, 0.75, 1, 0.5]);
    for (const bad of ['1.5', '-0.1', '2', 'NaN', 'Infinity', '1e0', '', 'good', ' 0x1']) expect(thumb(bad), bad).toBeNull();
    expect(parseReview(review(0, `a:${VASE}`, [['1', 'value']]), listings, NOW)).toBeNull(); // no thumb at all
    const one = parseReview(review(0, `a:${VASE}`, [['1', 'thumb'], ['0', 'thumb'], ['0.8', 'Value'], ['0.2', 'value'], ['3', 'quality'], ['0.6', 'delivery'], ['1', '<b>x</b>'], ['1', 'a'], ['1', 'b'], ['1', 'c'], ['1', 'd'], ['1', 'e']]), listings, NOW)!;
    expect(one.thumb).toBe(1); // the first thumb
    expect(one.categories).toEqual([['value', 0.8], ['delivery', 0.6], ['a', 1], ['b', 1], ['c', 1], ['d', 1]]); // lower-cased, once each, words only, six at most
  });

  it('is not believed from the future', () => {
    expect(parseReview(review(0, `a:${VASE}`, [['1', 'thumb']], 'x', NOW + 3600), listings, NOW)).toBeNull();
    expect(parseReview(review(0, `a:${VASE}`, [['1', 'thumb']], 'x', NOW + 60), listings, NOW)).not.toBeNull();
  });

  it('keeps its text plain, without tricks, and capped', () => {
    const text = (s: string) => parseReview(review(0, `a:${VASE}`, [['1', 'thumb']], s), listings, NOW)!.text;
    expect(text('  Great\u0000 pot\u202e!  ')).toMatch(/^Great +pot!$/); // no control or direction-flipping characters, trimmed
    expect(text('<script>alert(1)</script>')).toBe('<script>alert(1)</script>'); // shown as text, never as markup
    expect(text('a'.repeat(5000))).toHaveLength(MAX_TEXT);
    expect(text('a\n\n\n\n\nb')).toBe('a\n\nb');
  });
});

describe('one review per author and listing', () => {
  it('keeps the newest (ties: the lower id), and both listings’ reviews by the same author', () => {
    const old = r(0, [], NOW, VASE, 'ann', 'b'), mid = r(1, [], NOW + 5, VASE, 'ann', 'c'), twin = r(0, [], NOW + 5, VASE, 'ann', 'a'), other = r(1, [], NOW, JUG, 'ann', 'd'), bob = r(1, [], NOW + 1, VASE, 'bob', 'e');
    expect(newestPerAuthor([old, mid, twin, other, bob]).map((x) => x.id)).toEqual(['a', 'e', 'd']);
  });
});

describe('the summary', () => {
  it('counts thumbs up and down (a half is neither), averages to a percentage, and averages each category', () => {
    const s = summarise([r(1, [['value', 0.8], ['quality', 1]]), r(1, [['value', 0.4]]), r(0), r(0.5, [['delivery', 0.6]])]);
    expect(s).toEqual({ count: 4, up: 2, down: 1, percent: 63, categories: [
      { name: 'value', average: (0.8 + 0.4) / 2, count: 2 },
      { name: 'delivery', average: 0.6, count: 1 },
      { name: 'quality', average: 1, count: 1 },
    ] });
    expect(summarise([])).toEqual({ count: 0, up: 0, down: 0, percent: 0, categories: [] });
  });
});

describe('NIP-22 comments', () => {
  const comment = (tags: string[][], text = 'Does it come in blue?', at = NOW) => signed(people[1]!, 1111, tags, text, at);
  it('count only with this listing as their root (A) and kind 30402 (K)', () => {
    expect(parseComment(comment([['A', VASE], ['K', '30402'], ['a', VASE], ['k', '30402']]), VASE, NOW)).toMatchObject({ text: 'Does it come in blue?' });
    for (const tags of [[['a', VASE], ['k', '30402']], [['A', JUG], ['K', '30402']], [['A', VASE]], [['A', VASE], ['K', '1']], [['A', `${VASE} `], ['K', '30402']]]) {
      expect(parseComment(comment(tags), VASE, NOW), JSON.stringify(tags)).toBeNull();
    }
    expect(parseComment(comment([['A', VASE], ['K', '30402']], '   '), VASE, NOW)).toBeNull();
    expect(parseComment(signed(people[1]!, 1, [['A', VASE], ['K', '30402']], 'x'), VASE, NOW)).toBeNull();
  });
  it('newest first, each once', () => {
    const c = (id: string, at: number) => ({ id, author: 'x', text: 't', at });
    expect(newestComments([c('a', 1), c('b', 3), c('a', 1), c('c', 2)]).map((x) => x.id)).toEqual(['b', 'c', 'a']);
  });
});

describe('asking for them', () => {
  it('names only the listings, in one bounded question, and leaves out muted authors', async () => {
    const log: Filter[] = [];
    const curator = generateSecretKey(), muted = people[3]!;
    const events = [
      review(0, `a:${VASE}`, [['1', 'thumb']]), review(0, `a:${VASE}`, [['0', 'thumb']], 'changed my mind', NOW + 10),
      review(1, `a:${JUG}`, [['1', 'thumb']]), review(3, `a:${VASE}`, [['0', 'thumb']], 'spam'),
      signed(curator, 10000, [['p', getPublicKey(muted)]]),
    ];
    const catalog = new Catalog({ relays: ['wss://r.invalid'], query: fakeQuery(events, log), curatorPubkey: getPublicKey(curator) });
    const got = await catalog.reviewsOf([VASE, JUG]);
    expect(got.map((x) => [x.listing, x.thumb, x.text])).toEqual([[VASE, 0, 'changed my mind'], [JUG, 1, 'Lovely.']]);
    const asked = log.filter((f) => f.kinds?.includes(31555));
    expect(asked).toEqual([{ kinds: [31555], '#d': [`a:${VASE}`, `a:${JUG}`], limit: 200 }]);
    const many = Array.from({ length: MAX_REVIEWED + 20 }, (_, i) => `30402:${MERCHANT}:item${i}`);
    await catalog.reviewsOf(many);
    expect(log.at(-1)!['#d']).toHaveLength(MAX_REVIEWED);
    await catalog.commentsOn(VASE);
    expect(log.at(-1)).toEqual({ kinds: [1111], '#A': [VASE], limit: 50 });
  });
});
