/** Reviews (kind 31555) and NIP-22 comments: what counts, the sums, one per author, and clean text. */
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import type { Filter } from 'nostr-tools/filter';
import { describe, expect, it } from 'vitest';
import { Catalog, MAX_REVIEWED } from '../src/lib/market/catalog';
import { asPercent, MAX_REVIEWS, MAX_TEXT, newestComments, newestPerAuthor, parseComment, parseReview, REVIEW_INGRESS, reviewScore, summarise, type Review } from '../src/lib/market/reviews';
import type { Query } from '../src/lib/nostr/query';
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
    // The primary rating is labelled exactly "thumb": nothing else is taken for it, nor kept as a category.
    for (const label of ['THUMB', 'Thumb', ' thumb', 'thumb ', 'thumb\u200b']) {
      expect(parseReview(review(0, `a:${VASE}`, [['1', label]]), listings, NOW), label).toBeNull();
      expect(parseReview(review(0, `a:${VASE}`, [['0', 'thumb'], ['1', label]]), listings, NOW)!.categories, label).toEqual([]);
    }
  });

  it('is not believed from more than five minutes in the future', () => {
    const at = (t: number) => parseReview(review(0, `a:${VASE}`, [['1', 'thumb']], 'x', t), listings, NOW);
    expect([at(NOW + 3600), at(NOW + 301)]).toEqual([null, null]);
    expect([at(NOW + 60), at(NOW + 300)].every(Boolean)).toBe(true);
    const comment = (t: number) => parseComment(signed(people[1]!, 1111, [['A', VASE], ['K', '30402']], 'x', t), VASE, NOW);
    expect([comment(NOW + 301), !!comment(NOW + 300)]).toEqual([null, true]);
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
  it('scores each review as Gamma section 5 says: half the thumb, half the categories’ average', () => {
    expect(reviewScore(r(1, [['quality', 0]]))).toBe(0.5);
    expect(reviewScore(r(1))).toBe(1); // no categories: the thumb alone
    expect(reviewScore(r(0, [['value', 1], ['quality', 0.5]]))).toBe(0.375);
    // A thumb of 1 with quality 0 is 50%, not "100% positive"; one mixed thumb is a thumb up.
    expect(summarise([r(1, [['quality', 0]])])).toMatchObject({ up: 1, down: 0, score: 0.5 });
    expect(summarise([r(0.5)])).toMatchObject({ up: 1, down: 0, score: 0.5 });
  });

  it('rounds to a whole percentage once, halves up', () => {
    expect([asPercent(0.145), asPercent(0.575), asPercent(0.5749), asPercent(0.005), asPercent(1), asPercent(0)]).toEqual([15, 58, 57, 1, 100, 0]);
    expect(asPercent(summarise([r(0.29), r(0)]).score)).toBe(15); // (0.29 + 0) / 2 = 0.145
  });

  it('counts thumbs up (0.5 or more) and down, averages the scores, and averages each category', () => {
    const s = summarise([r(1, [['value', 0.8], ['quality', 1]]), r(1, [['value', 0.4]]), r(0), r(0.5, [['delivery', 0.6]])]);
    expect(s).toEqual({ count: 4, up: 3, down: 1, score: expect.closeTo((0.95 + 0.7 + 0 + 0.55) / 4, 12), categories: [
      { name: 'value', average: (0.8 + 0.4) / 2, count: 2 },
      { name: 'delivery', average: 0.6, count: 1 },
      { name: 'quality', average: 1, count: 1 },
    ] });
    expect(summarise([])).toEqual({ count: 0, up: 0, down: 0, score: 0, categories: [] });
  });
});

describe('NIP-22 comments', () => {
  const comment = (tags: string[][], text = 'Does it come in blue?', at = NOW) => signed(people[1]!, 1111, tags, text, at);
  it('count only with this listing as their root (A) and kind 30402 (K)', () => {
    expect(parseComment(comment([['A', VASE], ['K', '30402'], ['a', VASE], ['k', '30402']]), VASE, NOW)).toMatchObject({ text: 'Does it come in blue?' });
    for (const tags of [[['a', VASE], ['k', '30402']], [['A', JUG], ['K', '30402']], [['A', VASE]], [['A', VASE], ['K', '1']], [['A', `${VASE} `], ['K', '30402']],
      // Exactly one root and one root kind: a comment can't sit under two listings, or be two kinds of thing.
      [['A', VASE], ['A', JUG], ['K', '30402']], [['A', JUG], ['A', VASE], ['K', '30402']], [['A', VASE], ['A', VASE], ['K', '30402']],
      [['A', VASE], ['K', '30402'], ['K', '1111']], [['A', VASE], ['K', '1111'], ['K', '30402']]]) {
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

  it('weighs everything that came before cutting the list: the newest per author wins wherever it arrived', async () => {
    // A thousand others' reviews arrive first (one relay), the author's newer one last (another).
    const one = review(1, `a:${VASE}`, [['1', 'thumb']], 'crowd', NOW - 5000); // signatures aren't checked here
    const crowd = Array.from({ length: 1000 }, (_, i) => ({ ...one, created_at: NOW - 5000 + i, pubkey: i.toString(16).padStart(64, '0'), id: i.toString(16).padStart(64, '1') }));
    const mine = [review(0, `a:${VASE}`, [['1', 'thumb']], 'first thoughts', NOW), review(0, `a:${VASE}`, [['0', 'thumb']], 'changed my mind', NOW + 10)];
    let options: Parameters<Query>[2];
    const query: Query = async (_r, _f, o) => { options = o; return [mine[0]!, ...crowd, mine[1]!]; };
    const got = await new Catalog({ relays: ['wss://r.invalid'], query }).reviewsOf([VASE]);
    expect(got).toHaveLength(MAX_REVIEWS);
    expect(got.filter((x) => x.author === getPublicKey(people[0]!)).map((x) => x.text)).toEqual(['changed my mind']);
    expect(options?.ingress).toEqual(REVIEW_INGRESS); // and the relays' messages were charged before they were read
  });
});
