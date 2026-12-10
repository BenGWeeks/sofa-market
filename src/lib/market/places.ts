/**
 * Countries, and whether a shop's free text names one. Listings say where they are in many ways:
 * "GB", "GBR", "United Kingdom", "London, UK", "Bristol". Reading them is deliberately strict:
 * "New England", "London, Ontario" and "Online (non-UK)" are not the UK, and anything unclear
 * counts as not said.
 */

import type { Product, ShippingOption } from './model';
import { placesIn } from './wording';

/** alpha-2 alpha-3 pairs: every country seen on real listings, and their neighbours. */
const CODES = 'AD AND AE ARE AL ALB AM ARM AR ARG AT AUT AU AUS BA BIH BE BEL BG BGR BR BRA CA CAN CH CHE CL CHL CN CHN CO COL CR CRI CY CYP CZ CZE DE DEU DK DNK EC ECU EE EST EG EGY ES ESP FI FIN FR FRA GB GBR GE GEO GH GHA GR GRC GT GTM HK HKG HN HND HR HRV HU HUN ID IDN IE IRL IL ISR IN IND IS ISL IT ITA JP JPN KE KEN KR KOR LI LIE LT LTU LU LUX LV LVA MA MAR MC MCO MD MDA ME MNE MK MKD MT MLT MW MWI MX MEX MY MYS NA NAM NG NGA NI NIC NL NLD NO NOR NZ NZL PA PAN PE PER PH PHL PK PAK PL POL PT PRT PY PRY RO ROU RS SRB RU RUS SE SWE SG SGP SI SVN SK SVK SV SLV TH THA TR TUR TW TWN UA UKR US USA UY URY VE VEN VN VNM ZA ZAF'.split(' ');
const ALPHA2 = new Map<string, string>();
for (let i = 0; i < CODES.length; i += 2) ALPHA2.set(CODES[i]!, CODES[i]!).set(CODES[i + 1]!, CODES[i]!);
ALPHA2.set('UK', 'GB');

/** What people call them, besides the English name. Plain letters, lower case. */
const ALIASES: Record<string, string[]> = {
  GB: ['uk', 'u k', 'gb', 'gbr', 'great britain', 'britain', 'england', 'scotland', 'wales', 'northern ireland', 'regno unito', 'reino unido', 'royaume uni', 'vereinigtes konigreich', 'vereinigte konigreich', 'vereinigten konigreich', 'grossbritannien', 'gran bretagna', 'gran bretana', 'gra bretanha', 'grande bretagne', 'inghilterra', 'inglaterra', 'angleterre'],
  AE: ['uae'], AT: ['osterreich'], BE: ['belgie', 'belgique'], BR: ['brasil'], CH: ['schweiz', 'suisse', 'svizzera'], CZ: ['czech republic', 'ceska republika', 'cesko'],
  DE: ['deutschland', 'germania', 'alemania'], DK: ['danmark'], ES: ['espana', 'spagna', 'catalunya', 'catalonia'], FR: ['francia'], IE: ['republic of ireland', 'eire'], IT: ['italia'], MX: ['mexico'],
  NL: ['holland', 'nederland', 'the netherlands'], PL: ['polska'], SE: ['sverige'], TR: ['turkey'], US: ['usa', 'u s a', 'u s', 'us', 'america', 'united states of america'],
};
/** Places that settle which country is meant when only a town is given. */
const TOWNS: Record<string, string[]> = {
  GB: ('london manchester leeds glasgow edinburgh bristol liverpool sheffield cardiff belfast brighton nottingham leicester southampton norwich aberdeen dundee inverness swansea exeter coventry sunderland '
    + 'wolverhampton ipswich bournemouth middlesbrough blackpool cheltenham shrewsbury guildford colchester chelmsford hitchin').split(' ').concat(['milton keynes', 'stoke on trent', 'newcastle upon tyne']),
};
/** Towns with a bigger or equal namesake elsewhere: only with their county or a postcode. */
const SHARED: Record<string, string[]> = {
  GB: 'birmingham newcastle portsmouth plymouth stirling newport cambridge oxford york bath reading derby hull stoke peterborough luton preston lancaster carlisle durham lincoln gloucester worcester hereford chester canterbury'.split(' '),
};
/** Parts of a country that may follow a town: "Bristol, Somerset". */
const REGIONS: Record<string, string[]> = {
  GB: ('eng sco wls nir avon bedfordshire beds berkshire berks buckinghamshire bucks cambridgeshire cheshire cornwall cumbria derbyshire devon dorset essex fife gloucestershire hampshire hants herefordshire hertfordshire herts kent '
    + 'lancashire leicestershire lincolnshire merseyside norfolk northumberland nottinghamshire oxfordshire shropshire somerset staffordshire suffolk surrey sussex warwickshire wiltshire worcestershire yorkshire midlands').split(' '),
};
const US_STATES = ('alabama alaska arizona arkansas california colorado connecticut delaware florida georgia hawaii idaho illinois indiana iowa kansas kentucky louisiana maine maryland massachusetts michigan minnesota mississippi missouri '
  + 'montana nebraska nevada ohio oklahoma oregon pennsylvania tennessee texas utah vermont virginia washington wisconsin wyoming').split(' ').concat(['new hampshire', 'new jersey', 'new mexico', 'new york', 'new england', 'north carolina', 'south carolina', 'north dakota', 'south dakota', 'rhode island', 'west virginia']);
const ELSEWHERE = ['ontario', 'quebec', 'british columbia', 'alberta', 'manitoba', 'saskatchewan', 'nova scotia', 'new brunswick', 'newfoundland', 'new south wales', 'south wales australia', 'queensland', 'tasmania', 'east london', 'new london', 'eu', 'eea', 'europe'];

const plain = (text: string): string => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/ß/g, 'ss');
const words = (text: string): string => plain(text).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const has = (hay: string, name: string): boolean => ` ${hay} `.includes(` ${name} `);
const without = (hay: string, name: string): string => ` ${hay} `.split(` ${name} `).join(' ').trim();

let english: Intl.DisplayNames | undefined;
export function countryName(code: string): string {
  if (code === 'US') return 'the US';
  if (code === 'GB') return 'the UK';
  try { return (english ??= new Intl.DisplayNames(['en'], { type: 'region' })).of(code) ?? code; } catch { return code; }
}
/** For buttons: "UK", "Germany". */
export const shortCountry = (code: string): string => countryName(code).replace(/^the /, '');

const ALL = [...new Set(ALPHA2.values())];
/** To choose from, by name. */
export const COUNTRIES: readonly { code: string; name: string }[] = ALL.map((code) => ({ code, name: code === 'GB' ? 'United Kingdom' : code === 'US' ? 'United States' : countryName(code) })).sort((a, b) => a.name.localeCompare(b.name));
const NAMES = new Map<string, string[]>();
const namesOf = (code: string): string[] => {
  let n = NAMES.get(code);
  if (!n) {
    const official = (() => { try { return words(new Intl.DisplayNames(['en'], { type: 'region' }).of(code) ?? ''); } catch { return ''; } })();
    NAMES.set(code, n = [...new Set([official, ...(ALIASES[code] ?? [])])].filter((x) => x.length > 1).sort((a, b) => b.length - a.length));
  }
  return n;
};

/** "GBR", "uk", "United Kingdom " -> "GB"; '' if it isn't a country we know. */
export function countryCode(value: string): string {
  const code = ALPHA2.get(value.trim().toUpperCase());
  if (code) return code;
  const w = words(value);
  return w ? ALL.find((c) => namesOf(c).includes(w)) ?? '' : '';
}

/** Names that may mean only part of a country (or more than one): never a whole country's name. Great Britain leaves out Northern Ireland. */
const PARTS = new Set(['england', 'scotland', 'wales', 'northern ireland', 'inghilterra', 'inglaterra', 'angleterre', 'great britain', 'britain', 'grossbritannien', 'gran bretagna', 'gran bretana', 'gra bretanha', 'grande bretagne', 'catalunya', 'catalonia', 'holland', 'america']);
/**
 * A whole country, and nothing less: its code or its name ("UK", "GBR", "United Kingdom"), not a
 * part of it ("Scotland", "Great Britain"). What a shop delivers to, as proof at checkout.
 */
export function wholeCountry(value: string): string {
  return PARTS.has(words(value)) ? '' : countryCode(value);
}

/** Does this free-text place clearly name the country? Only then is it true. */
export function namesCountry(text: string, country: string): boolean {
  const w = words(text.slice(0, 200));
  if (!w || /\b(non|not|no|except|excluding|excl|outside|without)\b/.test(w)) return false;
  let rest = w;
  for (const place of [...US_STATES, ...ELSEWHERE]) {
    if (!has(rest, place)) continue;
    // "New England" must go before anyone sees "England" in it.
    if (country !== 'US' || !US_STATES.includes(place)) return false;
    rest = without(rest, place) || 'usa';
    if (place === 'new york' || place === 'new england') rest = `${rest} usa`;
  }
  const named = namesOf(country).some((n) => { const hit = has(rest, n); if (hit) rest = without(rest, n); return hit; }) || rest.split(' ').includes('usa') && country === 'US';
  for (const n of namesOf(country)) rest = without(rest, n);
  if (ALL.some((c) => c !== country && namesOf(c).some((n) => has(rest, n)))) return false;
  if (named) return true;

  // A town on its own, or with its county or postcode. Any other company and it isn't clear.
  const towns = TOWNS[country] ?? [], regions = REGIONS[country] ?? [];
  const parts = plain(text).split(/[,·|/()\n;–—]| - /).map((p) => words(p).replace(/^((city|town) of|greater|central|inner|north|south|west|near|in|ships from|from|(?:workshop|studio|shop|store|warehouse|atelier|werkstatt|laden|taller|tienda|laboratorio|negozio|loja|oficina|boutique) (?:in|en|a|em|im|di|de))( |$)/, '')).filter(Boolean);
  const shared = SHARED[country] ?? [], narrower = (p: string) => regions.includes(p) || (country === 'GB' && /^[a-z]{1,2}\d[a-z\d]?( \d[a-z]{2})?$/.test(p));
  return (parts.some((p) => towns.includes(p)) || (parts.some((p) => shared.includes(p)) && parts.some(narrower)))
    && parts.every((p) => towns.includes(p) || shared.includes(p) || narrower(p));
}

/** Does it name some other place we know? ("Danville, IN", "Trieste, Italia".) */
const namesElsewhere = (text: string, country: string): boolean => {
  const w = words(text.slice(0, 200)), whole = countryCode(text);
  if (!w || whole) return !!whole && whole !== country;
  return (country !== 'US' && (US_STATES.some((s) => has(w, s)) || /,\s*[A-Z]{2}(\s+\d{5})?\s*(,|$)/.test(text)))
    || ELSEWHERE.some((s) => has(w, s)) || ALL.some((c) => c !== country && namesOf(c).some((n) => n.length > 2 && has(w, n)));
};

export interface Reach {
  /** Can it be delivered there? 'digital' = nothing to deliver. 'unknown' is never counted as yes. */
  to: 'yes' | 'digital' | 'no' | 'unknown';
  /** Is the shop (or the item) there? */
  from: 'yes' | 'no' | 'unknown';
  /** The shop's own option that covers it, cheapest first: what delivery costs. */
  by: ShippingOption[];
  /** Where it can be collected in person in that country, in the shop's words. */
  collect: string[];
}

/**
 * What a listing says about delivery to, and being in, a country. `options`: its shipping options
 * that we know. Delivery comes only from their countries and service (and a download needs none),
 * never their names: a name that says otherwise is the shop's mistake. What a listing writes about
 * delivery shows on its page, for the viewer to read, but never decides.
 */
export function reach(p: Pick<Product, 'format' | 'formatStated' | 'shipping' | 'where' | 'handover'>, options: readonly ShippingOption[], country: string): Reach {
  const codes = (o: ShippingOption) => o.countries.map((c) => countryCode(c));
  const pickup = (o: ShippingOption) => o.service === 'pickup';
  const posted = options.filter((o) => !pickup(o)), collected = options.filter(pickup);
  const covers = (o: ShippingOption) => (o.countries.length ? codes(o).includes(country) : o.service === 'digital');
  const by = posted.filter(covers).sort((a, b) => a.price.amount - b.price.amount);
  const to = (p.format === 'digital' && p.formatStated) || /(^|\/ )digital\b/.test(p.handover ?? '') ? 'digital'
    : by.length ? 'yes'
      // All its options are known and listed by country, and none comes here.
      : options.length && options.length === p.shipping.length && posted.every((o) => o.countries.length) ? 'no'
        : 'unknown';

  const from = origin(wordsOf(p.where ?? '', country), options, country);
  const near = (o: ShippingOption) => o.from === country || (!o.from && (namesCountry(o.place ?? '', country) || (codes(o).length === 1 && codes(o)[0] === country)));
  return { to, from, by, collect: [...new Set(collected.filter(near).map((o) => o.place ?? ''))] };
}

/** Which sides these places are on: 1, the country; 2, somewhere else; 3, both. */
function sides(places: readonly string[], country: string): number {
  let b = 0;
  for (const t of places) b |= namesCountry(t, country) ? 1 : namesElsewhere(t, country) ? 2 : 0;
  return b;
}
/** What a listing's own words say about where its shop is, as `sides` does: all that is kept of them. */
export function wordsOf(where: string, country: string): number { return sides(placesIn(where), country); }
/**
 * Where the shop is, from what its listing's words said (`wordsOf`) and the options it uses. What an
 * option says in a field made for it comes first, then the places it and the listing name.
 */
export function origin(words: number, options: readonly ShippingOption[], country: string): Reach['from'] {
  const sentFrom = options.map((o) => o.from ?? '').filter(Boolean);
  if (sentFrom.length) return sentFrom.includes(country) ? 'yes' : 'no';
  const b = words | sides(options.filter((o) => o.service === 'pickup').flatMap((o) => placesIn(o.place ?? '')), country);
  return b === 1 ? 'yes' : b === 2 ? 'no' : 'unknown';
}
