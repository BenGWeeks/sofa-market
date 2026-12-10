/** Home's rules without a page: the shuffle and its limits, categories, places and filters, and what is kept for next time. */
import { describe, expect, it, vi } from 'vitest';
import { categoryOf, homeworthy, meansSomething, tagsFor } from '../src/lib/market/curate';
import { sensitive, unsuitable, unsuitableShops } from '../src/lib/market/unfit';
import { Delivery, fits, label, readPlace, type Filters } from '../src/lib/market/filters';
import type { Product, ShippingOption } from '../src/lib/market/model';
import { Place } from '../src/lib/market/place.svelte';
import { COUNTRIES, countryCode, namesCountry, reach } from '../src/lib/market/places';
import { Arranger, FIRST_ROWS, MAX_ROWS_EACH, MIN_ROW, PER_SHOP, PER_SHOP_FIRST, plan, ROW_LENGTH } from '../src/lib/market/rows';
import { MAX_SAVED, pack, unpack } from '../src/lib/market/saved';
import { underTen } from '../src/lib/market/visit.svelte';
import { listed } from '../src/lib/market/catalog';
import { MERCHANT, sampleProduct } from './helpers/fakes';

const shop = (n: number) => String(n).padStart(64, '0');
const item = (n: number, who = n, over: Partial<Product> = {}): Product => sampleProduct({ address: `30402:${shop(who)}:${n}`, d: String(n), pubkey: shop(who), id: String(n).padStart(64, 'e'), title: `Thing number ${n}`, createdAt: 1_765_000_000 + n, images: [{ url: 'https://a.example/1', order: 0 }], ...over });
const many = (n: number, shops = n) => Array.from({ length: n }, (_, i) => item(i, i % shops));
const names = (l: readonly Product[]) => l.map((p) => p.d);

describe('the shuffle', () => {
  it('is the same for the same seed and different for another, whatever order things came in', () => {
    const pool = many(60), row = (seed: string, from: Product[]) => names(new Arranger(seed).add([], from, { id: 'art' }));
    expect(row('a', pool)).toEqual(row('a', [...pool].reverse()));
    expect(row('a', pool)).not.toEqual(row('b', pool));
    expect(names(new Arranger('a').add([], pool, { id: 'art' }))).not.toEqual(names(new Arranger('a').add([], pool, { id: 'food' })));
  });

  it('puts late arrivals after what is there, and stops when the row is full', () => {
    const a = new Arranger('s'), first = a.add([], many(7), { id: 'art' });
    expect(first).toHaveLength(7);
    const late = a.add(first, many(40), { id: 'art' });
    expect(late).toHaveLength(ROW_LENGTH - 7);
    expect(late.some((p) => first.includes(p))).toBe(false);
    expect(a.add([...first, ...late], many(90), { id: 'art' })).toEqual([]);
  });

  it('keeps one shop from filling a row, or the first screen', () => {
    const a = new Arranger('s'), pool = [...many(30, 2), ...many(60, 30).slice(30)];
    const rows = ['one', 'two', 'three'].map((id, i) => a.add([], pool, { id }, i < FIRST_ROWS));
    const most = (l: Product[]) => Math.max(...[...new Set(l.map((p) => p.pubkey))].map((k) => l.filter((p) => p.pubkey === k).length));
    for (const r of rows) expect(most(r)).toBeLessThanOrEqual(PER_SHOP);
    expect(most(rows.slice(0, FIRST_ROWS).flat())).toBeLessThanOrEqual(PER_SHOP_FIRST);
    // "Just listed" obeys it too.
    expect(most(new Arranger('s').add([], pool, { id: 'just', order: 'newest' }))).toBeLessThanOrEqual(PER_SHOP);
  });

  it('shows a product in at most two rows, and no near-copies in one', () => {
    const a = new Arranger('s'), pool = many(20), seen = new Map<string, number>();
    for (const id of ['1', '2', '3', '4', '5']) for (const p of a.add([], pool, { id })) seen.set(p.d, (seen.get(p.d) ?? 0) + 1);
    expect(Math.max(...seen.values())).toBe(MAX_ROWS_EACH);
    const copies = Array.from({ length: 10 }, (_, i) => item(i, 1, { title: i % 2 ? 'Blue  Mug!' : 'blue mug' }));
    expect(new Arranger('s').add([], copies, { id: 'x', perShop: 12, min: 1 })).toHaveLength(1);
  });

  it('shows what no other row has before repeating anything', () => {
    const a = new Arranger('s'), pool = many(24), one = a.add([], pool, { id: '1' }), two = a.add([], pool, { id: '2' });
    expect(new Set([...one, ...two]).size).toBe(24);
  });

  it('keeps what was put aside for a later row', () => {
    const a = new Arranger('s'), pool = many(8), mine = pool.slice(0, 5);
    a.hold(mine);
    a.add([], pool, { id: '1', min: 1 }); a.add([], pool, { id: '2', min: 1 }); a.add([], pool, { id: '3', min: 1 });
    expect(names(a.add([], mine, { id: 'mine', order: 'given', held: true }))).toEqual(names(mine));
    expect(mine.some((p) => a.room(p))).toBe(false); // two rows each, and no more
  });

  it('hides a row with too few, without using any of them up', () => {
    const a = new Arranger('s'), few = many(MIN_ROW - 1);
    for (let i = 0; i < 5; i++) expect(a.add([], few, { id: `r${i}` })).toEqual([]);
    expect(a.add([], many(MIN_ROW), { id: 'now' })).toHaveLength(MIN_ROW);
  });

  it('orders "Just listed" by date, and leans a little towards fresh, well-pictured things', () => {
    expect(names(new Arranger('s').add([], many(30), { id: 'just', order: 'newest' }))).toEqual(Array.from({ length: ROW_LENGTH }, (_, i) => String(29 - i)));
    const now = 1_765_000_000, pictures = [{ url: 'https://a.example/1', order: 0 }, { url: 'https://a.example/2', order: 1 }];
    const pool = Array.from({ length: 400 }, (_, i) => item(i, i, i % 2 ? { createdAt: now - 86_400, images: pictures } : { createdAt: now - 400 * 86_400 }));
    let good = 0; for (let s = 0; s < 40; s++) good += new Arranger(`s${s}`, now).add([], pool, { id: 'x' }).filter((p) => Number(p.d) % 2).length;
    const share = good / (40 * ROW_LENGTH);
    expect(share).toBeGreaterThan(0.55);
    expect(share).toBeLessThan(0.85); // a lean, not a rule
  });

  it('varies the order of the category rows, losing none', () => {
    const cats = ['a', 'b', 'c', 'd', 'e'], extra = ['x', 'y'];
    const orders = ['1', '2', '3', '4'].map((s) => plan(s, cats, extra).join());
    expect(new Set(orders).size).toBeGreaterThan(1);
    for (const o of orders) expect(o.split(',').sort()).toEqual([...cats, ...extra]);
    expect(plan('1', cats, extra)).toEqual(plan('1', cats, extra));
  });
});

describe('which shelf', () => {
  const on = (title: string, tags: string[] = []) => categoryOf(item(1, 1, { title, tags }));
  it.each([
    ['Merino socks', [], 'clothing'], ['Bitcoin hoodie', ['shopstr', 'bitcoin'], 'clothing'], ['Raw wildflower honey', ['food'], 'food'], ['Vino rosso 2019', ['vino'], 'food'],
    ['SeedSigner kit', [], 'electronics'], ['ThinkPad X230', ['bitcoin', 'computer'], 'electronics'], ['Oak table lamp', [], 'home'], ['Tallow soap', [], 'beauty'],
    ['Sunset over Skye', ['photography', 'food'], 'art'], ['The Bitcoin Standard (paperback)', [], 'books'], ['Spreadsheet template', ['digital'], 'digital'],
    ['Appartamento bilocale', ['casa'], 'property'], ['Mystery', ['shopstr', 'italia', 'bitcoin'], 'other'],
  ] as [string, string[], string][])('%s %j is %s', (title, tags, want) => { expect(on(title, tags)).toBe(want); });

  it('ignores tags that don’t say what a thing is, and asks relays for both spellings', () => {
    for (const t of ['shopstr', 'bitcoin', 'italia', 'product', 'test', '42', 'a']) expect(meansSomething(t), t).toBe(false);
    for (const t of ['coffee', 'pottery', 'lightning cable']) expect(meansSomething(t), t).toBe(true);
    expect(tagsFor('food')).toEqual(expect.arrayContaining(['food', 'Food', 'olive oil', 'Olive oil', 'Olive Oil']));
    for (const id of ['clothing', 'food', 'electronics', 'services', 'digital'] as const) expect(tagsFor(id).length, id).toBeLessThanOrEqual(100);
  });

  it('keeps adult, drug and weapon listings off Home, and health out of suggestions, but not innocent words', () => {
    for (const t of ['Psilocybin capsules', 'Glock 19 holster, gun holster', 'NSFW photo set', 'Testosterone Enanthate 250']) expect(unsuitable(item(1, 1, { title: t })), t).toBe(true);
    for (const t of ['Vitamin D supplements', 'Blood pressure medicine']) { expect(unsuitable(item(1, 1, { title: t })), t).toBe(false); expect(sensitive(item(1, 1, { title: t })), t).toBe(true); }
    for (const t of ['Orange pill t-shirt', 'Pistachio nuts', 'Glass mushroom lamp', 'Weeding fork']) expect(sensitive(item(1, 1, { title: t })), t).toBe(false);
    const bad = [1, 2, 3].map((n) => item(n, 9, { title: 'Oxycodone 30mg' }));
    expect(unsuitableShops([...bad, item(4, 9, { title: 'E-250' }), item(5, 5)])).toEqual(new Set([shop(9)]));
  });

  it.each([
    ['English', 'Lap dance videos', 'Private lap dances on demand', 'Private cam show', 'Webcam strip show', 'After dark', 'Couples bundle with love egg', 'Stroker for him', 'My virginity (postcoital)', 'Intercourse, oil on canvas', 'Sexy calendar', 'Vintage erotica', 'Lace lingerie set', 'Boudoir shots', 'Naked lady statue', 'Nudes 2026', 'Cards, 18+', 'Kama Sutra deck'],
    ['Spanish', 'Juguete sexual', 'Virginidad', 'Cuadro erótico', 'Mujer desnuda', 'Lencería de encaje', 'Fotos íntimas', 'Solo para adultos', 'Preservativos x12'],
    ['Portuguese', 'Virgindade', 'Brinquedo sexual', 'Arte erótica', 'Fotos quentes', 'Mulher nua', 'Conteúdo adulto', 'Camisinhas'],
    ['Italian', 'Sesso e amore', 'Verginità', 'Foto intime', 'Nudo artistico', 'Giocattoli erotici', 'Vietato ai minori', 'Rivista erotica'],
    ['French', 'Jouet sexuel', 'Virginité', 'Photo érotique', 'Femme nue', 'Lingerie fine', 'Réservé aux adultes', 'Nu féminin'],
    ['German', 'Sexspielzeug', 'Jungfräulichkeit', 'Erotische Fotos', 'Nackte Frau', 'Dessous Set', 'Nur für Erwachsene', 'Geschlechtsverkehr'],
  ])('leaves adult things off Home, in %s, wherever the listing says it', (_language, ...said) => {
    for (const t of said) {
      expect(homeworthy(item(1, 1, { title: t }), {}), t).toBe(false);
      expect(homeworthy(item(1, 1, { title: 'Print', description: `A lovely piece.\n\n${t}.` }), {}), `${t}, in the description`).toBe(false);
      expect(homeworthy(item(1, 1, { title: 'Print', tags: ['art', t.toLowerCase()] }), {}), `${t}, as a tag`).toBe(false);
    }
  });
  it('nor what needn’t greet a family, going by its title, without holding it against the shop', () => {
    const odd = ['Shitcoins Sticker', 'Vinci 500 sats', 'Guess Block: vinci Satoshi', 'Christmas raffle', 'GTA 6. Versione Xbox', 'Tactical knife', 'Mussolini e il fascismo', 'Shivambu teachings', 'Mixtape (TESTER NOT FOR SALE)'];
    for (const t of odd) expect(homeworthy(item(1, 1, { title: t }), {}), t).toBe(false);
    expect(homeworthy(item(1, 1, { title: 'Pocket tool', tags: ['production-knives'] }), {})).toBe(false);
    expect(unsuitableShops(odd.map((t, n) => item(n, 9, { title: t }))).size).toBe(0);
    for (const t of ['Lotto 10 penne a sfera', 'Leonardo da Vinci 500 pieces', 'Windows 11 Pro', 'Win 11 Pro key', 'Butter knife', 'Table knives, set of 6', 'Nazionale jersey', 'Party giveaway bags']) expect(homeworthy(item(1, 1, { title: t }), {}), t).toBe(true);
    expect(homeworthy(item(1, 1, { title: 'Wallet', description: 'Not for shitcoins.' }), {})).toBe(true);
  });
  it('but not what only looks like it', () => {
    for (const t of ['Extra virgin olive oil', 'Virgin Mary icon', 'Sextant', 'Essex map', 'Unisex t-shirt', 'Moby Dick, hardback', 'Analog camera', 'Peñíscola beach', 'Au sein de la guerre', 'Cockpit poster', 'Adult bicycle helmet', 'Casco para adultos', 'Fahrradhelm für Erwachsene', 'Middlesex, 1900', '1800 sats, size 18', 'Assam tea', 'Bassist mug', 'Finance for adults', 'Wire strippers', 'Paint stripper', 'Concrete vibrator', 'Pussy willow cuttings', 'Ford Escort workshop manual', 'Sussex landscape print', 'Grape hyacinth bulbs']) expect(homeworthy(item(1, 1, { title: t }), {}), t).toBe(true);
    // However long the description, all of it is read.
    expect(homeworthy(item(1, 1, { title: 'Photo album', description: `${'A lovely album. '.repeat(400)}Includes explicit photos.` }), {})).toBe(false);
    expect(sensitive(item(1, 1, { title: 'Starter kit', description: `${'Everything you need. '.repeat(320)}Home HIV test kit, for personal use.` }))).toBe(true);
    // "Not stolen", "no steroids": only what it is called counts.
    expect(homeworthy(item(1, 1, { title: 'Wallet', description: 'Useless if stolen.' }), {})).toBe(true);
  });

  it('reads the description for what is private, and keeps that verdict when the description goes', () => {
    const kit = item(1, 1, { title: 'Starter kit', summary: '', description: 'Home HIV test kit, for personal use.' });
    expect([homeworthy(kit, {}), sensitive(kit)]).toEqual([true, true]);
    const back = unpack(JSON.parse(pack([kit, item(2, 2)], [], 1000)), 1001).products;
    expect(back.map((p) => [p.description, sensitive(p)])).toEqual([['', true], ['', false]]);
    for (const t of ['Para la diabetes', 'Gegen Depressionen', 'Durante a gravidez', 'Contre la dépression', 'Integratori', 'Krebsvorsorge, Krebs']) expect(sensitive(item(1, 1, { title: 'Box', description: t })), t).toBe(true);
  });

  it('wants a picture, stock and a price somebody meant', () => {
    expect(homeworthy(item(1), {})).toBe(true);
    for (const t of ['SERVIZIO TEST', 'Laptop (test)', 'Escrow test job', 'Test shirt']) expect(homeworthy(item(1, 1, { title: t }), {}), t).toBe(false);
    for (const t of ['Blood test', 'Water test kit', 'Testimony of Yvonne']) expect(homeworthy(item(1, 1, { title: t }), {}), t).toBe(true);
    for (const over of [{ images: [] }, { stock: 0 }, { sold: true }, { test: true }, { price: { amount: 0, currency: 'SATS' } }, { price: { amount: 12345, currency: 'USD' } }, { price: { amount: 999999, currency: 'EUR' } }, { price: { amount: 21, currency: 'BTC' } }] as Partial<Product>[]) expect(homeworthy(item(1, 1, over), {}), JSON.stringify(over)).toBe(false);
  });

  it('"Under £10" is a round amount in the viewer’s own money, and needs a rate', () => {
    const rates = { GBP: 50_000, EUR: 58_000, USD: 66_000, JPY: 10_000_000 };
    expect(underTen('GBP', rates)).toEqual({ amount: 10, sats: 20_000 });
    expect([underTen('EUR', rates)!.amount, underTen('USD', rates)!.amount, underTen('JPY', rates)!.amount]).toEqual([10, 10, 2000]);
    expect([underTen('GBP', {}), underTen('', rates)]).toEqual([null, null]);
  });
});

const option = (over: Partial<ShippingOption> = {}): ShippingOption => ({ coord: `30406:${MERCHANT}:s`, pubkey: MERCHANT, d: 's', title: 'Post', price: { amount: 5, currency: 'GBP' }, countries: ['GBR'], service: 'standard', duration: '', ...over });
const uses = (...o: ShippingOption[]) => ({ shipping: o.map((x) => ({ coord: x.coord, extraCost: 0 })) });

describe('is it the UK?', () => {
  it.each(['United Kingdom', 'UK', 'U.K.', 'GB', 'London', 'London, UK', 'Manchester, England', 'Edinburgh', 'Cardiff, Wales', 'Belfast', 'Bristol', 'Regno Unito', 'Scotland'])('yes: %s', (t) => { expect(namesCountry(t, 'GB')).toBe(true); });
  it.each(['', 'New England', 'London, Ontario', 'London, ON, Canada', 'Online (non-UK)', 'Cambridge, MA', 'Birmingham, Alabama', 'New London, CT', 'Manchester, NH', 'Ukraine', 'Italia', 'Worldwide', 'New South Wales', 'Perth, Australia', 'York, PA', 'Boston', 'Duke street'])('no: %s', (t) => { expect(namesCountry(t, 'GB')).toBe(false); });

  it('reads every way a country is written, and offers each once', () => {
    for (const c of ['GB', 'GBR', 'uk', 'United Kingdom']) expect(countryCode(c), c).toBe('GB');
    expect(new Set(COUNTRIES.map((c) => c.code)).size).toBe(COUNTRIES.length);
    expect(COUNTRIES.find((c) => c.code === 'GB')!.name).toBe('United Kingdom');
  });
});

describe('who delivers here', () => {
  const at = (p: Product, o: ShippingOption[] = []) => reach(p, o, 'GB');
  it('counts an option that lists the country, or nothing to deliver; never "Worldwide" by name, or silence', () => {
    const uk = option(), eu = option({ countries: ['DE', 'FR'] }), world = option({ title: 'Worldwide', countries: [] });
    expect(at(item(1, 1, uses(uk)), [uk])).toMatchObject({ to: 'yes', by: [uk] });
    expect(at(item(1, 1, uses(world)), [world]).to).toBe('unknown');
    expect(at(item(1, 1, { format: 'digital', formatStated: true })).to).toBe('digital');
    expect(at(item(1, 1, uses(eu)), [eu]).to).toBe('no');
    // One of its two options isn't known: it might cover the UK.
    expect(at(item(1, 1, { shipping: [...uses(eu).shipping, { coord: 'other', extraCost: 0 }] }), [eu]).to).toBe('unknown');
    expect(at(item(1)).to).toBe('unknown');
    expect(at(item(1, 1, uses(option({ title: 'Post', countries: [] }))), [option({ title: 'Post', countries: [] })]).to).toBe('unknown');
    // Browsing groups a part of the UK with it; checkout doesn't take it as the whole.
    const scots = option({ countries: ['SCOTLAND'] });
    expect(at(item(1, 1, uses(scots)), [scots]).to).toBe('yes');
  });

  it('a pickup place isn’t delivery, but says where the shop is', () => {
    const pickup = option({ title: 'Pickup', service: 'pickup', countries: [], place: 'Hitchin, UK' });
    expect(at(item(1, 1, uses(pickup)), [pickup])).toMatchObject({ to: 'no', from: 'yes', collect: ['Hitchin, UK'] });
    expect(at(item(1, 1, { where: 'London, Ontario' })).from).toBe('no');
    expect(at(item(1, 1, { where: 'Bristol' })).from).toBe('yes');
    expect(at(item(1, 1, { where: 'my shed' })).from).toBe('unknown');
  });

  const f = (to: boolean, from: boolean, unsaid = false): Filters => ({ to, from, unsaid });
  it('needs both when both are asked for', () => {
    const r = (to: 'yes' | 'digital' | 'no' | 'unknown', from: 'yes' | 'no' | 'unknown') => ({ to, from, by: [], collect: [] });
    expect([fits(r('yes', 'no'), f(true, false)), fits(r('yes', 'no'), f(true, true)), fits(r('yes', 'yes'), f(true, true)), fits(r('digital', 'unknown'), f(true, true)), fits(r('no', 'yes'), f(false, true))]).toEqual(['yes', 'no', 'yes', 'unsaid', 'yes']);
  });

  it('keeps a shop’s place when another shop’s option changes; judges again only the listings with the changed option', () => {
    const d = new Delivery('GB'), vase = item(1, 7, { where: 'Bristol' }), mug = item(2, 7), other = option({ coord: `30406:${shop(9)}:us`, pubkey: shop(9), countries: ['US'] });
    d.see([vase, mug]);
    expect(d.of(vase).from).toBe('yes');
    expect(d.of(mug).from).toBe('yes'); // the same shop
    d.learn([other]);
    d.learn([{ ...other, title: 'Changed' }]);
    expect(d.pick([mug], { to: false, from: true, unsaid: false }).shown).toEqual([mug]);
    // When that shop's own option changes, its listing is judged again, and its place with it.
    const sent = option({ coord: `30406:${shop(8)}:s`, pubkey: shop(8), from: 'GB', countries: ['GBR'] }), cup = item(3, 8, uses(sent)), bowl = item(4, 8);
    d.see([cup, bowl]); d.learn([sent]);
    expect([d.of(cup).from, d.of(bowl).from]).toEqual(['yes', 'yes']);
    d.learn([{ ...sent, from: 'FR' }]);
    expect(d.of(bowl).from).toBe('no');
    expect(d.of(vase).from).toBe('yes');
  });

  it('judges a listing’s place again when its option changes, even one that agreed with its words', () => {
    const d = new Delivery('GB'), sent = option({ coord: `30406:${shop(6)}:s`, pubkey: shop(6), from: 'GB' });
    const vase = item(1, 6, { ...uses(sent), where: 'Bristol' }), mug = item(2, 6), only = { to: false, from: true, unsaid: false };
    d.see([vase, mug]); d.learn([sent]);
    expect(d.of(vase).from).toBe('yes');
    expect(d.pick([mug], only).shown).toEqual([mug]);
    // The shop now sends it from France: the vase isn't looked at again, but the mug knows.
    d.learn([{ ...sent, from: 'FR' }]);
    expect(d.pick([mug], only).shown).toEqual([]);
    expect(d.of(mug).from).toBe('no');
  });

  it('knows where a shop is from a listing it was sent long ago, when its option comes late or 250 others come after it', () => {
    const d = new Delivery('GB'), sent = option({ coord: `30406:${shop(4)}:s`, pubkey: shop(4), from: 'GB' }), only = { to: false, from: true, unsaid: false };
    const vase = item(1, 4, uses(sent)), mug = item(2, 4);
    d.see([vase]);
    expect(d.pick([mug], only).shown).toEqual([]);
    d.learn([sent]); // later, with the vase long gone from the screen
    expect(d.pick([mug], only).shown).toEqual([mug]);
    // Bristol, then 250 more from the same shop, each with an option that says nothing about where it is.
    const quiet = option({ coord: `30406:${shop(3)}:q`, pubkey: shop(3), countries: ['FR'] }), cup = item(3, 3, { where: 'Bristol' });
    d.learn([quiet]);
    d.see([cup, ...Array.from({ length: 250 }, (_, i) => item(100 + i, 3, uses(quiet)))]);
    expect(d.of(item(99, 3)).from).toBe('yes');
  });

  it('learns where a shop is only from listings it is sent, never from reading', () => {
    const d = new Delivery('GB'), vase = item(1, 5, { where: 'Bristol' }), mug = item(2, 5), only = { to: false, from: true, unsaid: false };
    // Drawing the vase, or sorting it into a list, doesn't teach anything about its shop.
    expect(d.of(vase).from).toBe('yes');
    expect(d.pick([vase], only).shown).toEqual([vase]);
    expect(d.of(mug).from).toBe('unknown');
    d.see([vase]);
    expect(d.of(mug).from).toBe('yes');
    // In another country, it is learnt again from the listings held.
    d.move('FR', [item(3, 5, { where: 'United Kingdom' })]);
    expect(d.of(mug).from).toBe('no');
    d.move('GB');
    expect(d.of(mug).from).toBe('unknown');
  });

  it('learns nothing of where a shop is from a listing Home wouldn’t show', () => {
    const d = new Delivery('FR'), mug = item(2, 6);
    const hidden = [item(1, 6, { where: 'Bristol', contentWarning: true }), item(3, 6, { where: 'Bristol', test: true }), item(4, 6, { where: 'Bristol', title: 'Adult toy' })];
    d.see(hidden);
    expect(d.of(mug).from).toBe('unknown');
    d.move('GB', hidden); // a new country, learnt again from what is held
    expect(d.of(mug).from).toBe('unknown');
  });

  it('leaves out, counts, and on request includes and labels those that don’t say', () => {
    const d = new Delivery('GB'), uk = option(); d.learn([uk]);
    const list = [item(1, 1, uses(uk)), item(2, 2), item(3, 3, { format: 'digital', formatStated: true }), item(4, 4, { where: 'Leeds' }), item(5, 4)];
    d.see(list);
    expect(d.pick(list, f(false, false)).shown).toHaveLength(5);
    expect(d.pick(list, f(true, false))).toMatchObject({ shown: [list[0], list[2]], unsaid: 3 });
    expect(d.pick(list, f(true, false, true)).shown).toHaveLength(5);
    // One listing that says Leeds speaks for the shop's others.
    expect(names(d.pick(list, f(false, true)).shown)).toEqual(['4', '5']);
    expect(list.map((p) => label(d.of(p), f(true, false, true), 'GB'))).toEqual(['Delivers to UK', 'Delivery not stated', 'Digital', 'Delivery not stated', 'Delivery not stated']);
    expect(label(d.of(list[1]!), f(false, false), 'GB')).toBe('');
    // Where the shop is, when that is what they asked for and it doesn't say.
    expect([list[0]!, list[2]!, list[1]!, list[3]!].map((p) => label(d.of(p), f(false, true, true), 'GB'))).toEqual(['Shop location not stated', 'Shop location not stated', 'Shop location not stated', '']);
    expect(label({ ...d.of(list[0]!), from: 'no' }, f(false, true), 'GB')).toBe('Shop isn’t in UK');
    expect(label({ ...d.of(list[0]!), to: 'no' }, f(true, true), 'GB')).toBe('Doesn’t deliver to UK');
    d.move('DE');
    expect(d.of(list[0]!).to).toBe('no');
  });

  it('judges by the newest version known, as that is what the card shows', () => {
    const old = item(1, 1, { format: 'digital', formatStated: true }), now = item(1, 1, { createdAt: old.createdAt + 5 });
    const place = new Place({ shippingOptions: async () => [], allShipping: async () => [], byShops: async () => listed([]), cached: () => now }, { load: () => ({ filters: { to: true } }), save: () => {} }, 'GB');
    expect(place.pick([old])).toEqual({ shown: [], unsaid: 1 });
  });

  it('remembers the choice, and reads it back warily', () => {
    expect(readPlace({ country: 'FRA', filters: { to: true, from: 'yes' } }, 'GB')).toEqual({ country: 'FR', filters: { to: true, from: false, unsaid: false } });
    for (const junk of [null, 'x', { country: 7 }, { country: 'nowhere', filters: [] }]) expect(readPlace(junk, 'GB').country).toBe('GB');
  });

  it('looks each option up once, in one go, and again after a failure', async () => {
    vi.useFakeTimers();
    let fail = true;
    const ask = vi.fn(async (c: string[], missing?: () => void) => { if (fail) { missing?.(); return []; } return c.map((coord) => option({ coord })); });
    const saved: unknown[] = [];
    const place = new Place({ shippingOptions: ask, allShipping: async () => [option()], byShops: async () => listed([item(7)]) }, { load: () => null, save: (p) => { saved.push(p); } }, 'GB');
    const a = item(1, 1, uses(option({ coord: 'x' }))), b = item(2, 2, uses(option({ coord: 'y' })));
    place.want([a]); place.want([a, b]);
    await vi.advanceTimersByTimeAsync(100);
    expect(ask.mock.calls.map(([c]) => c)).toEqual([['x', 'y']]);
    expect(place.label(a)).toBe('');
    fail = false;
    place.want([a, b]);
    await vi.advanceTimersByTimeAsync(100);
    expect(ask).toHaveBeenCalledTimes(2);
    place.want([a, b]);
    await vi.advanceTimersByTimeAsync(100);
    expect(ask).toHaveBeenCalledTimes(2);
    expect(place.label(a)).toBe('Delivers to UK');
    place.set({ to: true });
    expect(place.fits(a)).toBe(true);
    // Remembered from another day, then everybody answers without it: the shop has retired it.
    const heard = vi.fn(), c = item(3, 3, uses(option({ coord: 'z' })));
    place.listen(heard);
    place.learn([option({ coord: 'z', from: 'GB' })], true);
    // Remembered from another day isn't evidence yet, for either filter.
    expect(place.fits(c)).toBe(false);
    place.set({ to: false, from: true });
    expect(place.fits(c)).toBe(false);
    // A reply that missed somebody leaves it so; then everybody answers without it, and it goes.
    ask.mockImplementationOnce(async (_c: string[], missing?: () => void) => { missing?.(); return []; });
    place.want([c]);
    await vi.advanceTimersByTimeAsync(100);
    expect(place.fits(c)).toBe(false);
    ask.mockImplementationOnce(async () => []);
    place.want([c]);
    await vi.advanceTimersByTimeAsync(100);
    expect(place.fits(c)).toBe(false);
    expect(heard).toHaveBeenCalledTimes(2);
    // Sent again this time, it counts.
    place.want([c]); place.learn([option({ coord: 'z', from: 'GB' })]);
    expect(place.fits(c)).toBe(true);
    expect(saved.at(-1)).toEqual({ country: 'GB', filters: { to: false, from: true, unsaid: false } });
    expect(await place.reaching()).toHaveLength(1);
    vi.useRealTimers();
  });
});

describe('what is kept for the next visit', () => {
  const now = 1_765_000_000_000;
  it('says nothing about delivery until a relay has sent the listing again', () => {
    const o = option({ coord: `30406:${MERCHANT}:post` });
    const live = item(1, 1, { ...uses(o), where: 'Ely, UK' });
    const back = unpack(JSON.parse(pack([live], [o], now)), now + 1000);
    const d = new Delivery('GB');
    d.learn([o]);
    expect(d.of(live)).toMatchObject({ to: 'yes', from: 'yes' });
    // What was kept may be out of date. So neither filter counts it, and no badge says so.
    expect(back.products[0]!.shelved).toBe(true);
    expect(d.of(back.products[0]!)).toMatchObject({ to: 'unknown', from: 'unknown' });
    expect(d.pick(back.products, { to: true, from: false, unsaid: false }).shown).toEqual([]);
    expect(d.pick(back.products, { to: false, from: true, unsaid: false }).shown).toEqual([]);
    expect(label(d.of(back.products[0]!), { to: true, from: false, unsaid: true }, 'GB')).toBe('Delivery not stated');
  });

  it('comes back the same, trimmed and within its limits', () => {
    const o = option(), list = [item(1, 1, { ...uses(o), description: 'x'.repeat(5000), summary: 'y'.repeat(900), images: [{ url: 'https://a.example/1', order: 0 }, { url: 'https://a.example/2', order: 1 }] }), ...many(MAX_SAVED + 50).map((p) => ({ ...p, address: `${p.address}b`, d: `${p.d}b` }))];
    const back = unpack(JSON.parse(pack(list, [o, option({ coord: `30406:${MERCHANT}:unused` })], now)), now + 1000);
    expect(back.products).toHaveLength(MAX_SAVED);
    expect(back.options).toEqual([expect.objectContaining({ coord: o.coord })]);
    expect(back.products[0]).toMatchObject({ address: list[0]!.address, title: list[0]!.title, price: list[0]!.price, description: '', images: [{ url: 'https://a.example/1', order: 0 }] });
    expect(back.products[0]!.summary).toHaveLength(160);
  });

  it('is forgotten after a fortnight, and anything odd in storage is ignored', () => {
    const good = JSON.parse(pack([item(1)], [], now)) as { products: unknown[] };
    expect(unpack(good, now + 13 * 86_400_000).products).toHaveLength(1);
    expect(unpack(good, now + 15 * 86_400_000).products).toEqual([]);
    expect(unpack(good, now - 1000).products).toEqual([]);
    // Earlier formats could depend on what was looked at: they are thrown away unread.
    expect(unpack({ ...good, v: 1 }, now).products).toEqual([]);
    expect(unpack({ ...good, v: 2 }, now).products).toEqual([]);
    const p = good.products[0] as Record<string, unknown>;
    for (const bad of [null, 5, {}, { ...p, address: 'x' }, { ...p, price: { amount: -1, currency: 'GBP' } }, { ...p, id: 'nope' }, { ...p, expires: 5 }, { ...p, contentWarning: true }]) expect(unpack({ ...good, products: [bad] }, now).products, JSON.stringify(bad)).toEqual([]);
    expect(unpack({ ...good, products: [{ ...p, images: [{ url: 'javascript:alert(1)' }] }] }, now).products[0]!.images).toEqual([]);
    for (const junk of [null, 'x', [], { v: 2 }, { v: 1, at: 'now' }]) expect(unpack(junk, now)).toEqual({ products: [], options: [] });
  });
});
