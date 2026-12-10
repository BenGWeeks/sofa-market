/**
 * Countries, and whether a shop's free text names one. Listings say where they are in many ways:
 * "GB", "GBR", "United Kingdom", "London, UK", "Bristol". Reading them is deliberately strict:
 * "New England", "London, Ontario" and "Online (non-UK)" are not the UK, and anything unclear
 * counts as not said.
 */

/** alpha-2 alpha-3 pairs: every country seen on real listings, and their neighbours. */
const CODES = 'AD AND AE ARE AL ALB AM ARM AR ARG AT AUT AU AUS BA BIH BE BEL BG BGR BR BRA CA CAN CH CHE CL CHL CN CHN CO COL CR CRI CY CYP CZ CZE DE DEU DK DNK EC ECU EE EST EG EGY ES ESP FI FIN FR FRA GB GBR GE GEO GH GHA GR GRC GT GTM HK HKG HN HND HR HRV HU HUN ID IDN IE IRL IL ISR IN IND IS ISL IT ITA JP JPN KE KEN KR KOR LI LIE LT LTU LU LUX LV LVA MA MAR MC MCO MD MDA ME MNE MK MKD MT MLT MW MWI MX MEX MY MYS NA NAM NG NGA NI NIC NL NLD NO NOR NZ NZL PA PAN PE PER PH PHL PK PAK PL POL PT PRT PY PRY RO ROU RS SRB RU RUS SE SWE SG SGP SI SVN SK SVK SV SLV TH THA TR TUR TW TWN UA UKR US USA UY URY VE VEN VN VNM ZA ZAF'.split(' ');
const ALPHA2 = new Map<string, string>();
for (let i = 0; i < CODES.length; i += 2) ALPHA2.set(CODES[i]!, CODES[i]!).set(CODES[i + 1]!, CODES[i]!);
ALPHA2.set('UK', 'GB');

/** What people call them, besides the English name. Plain letters, lower case. */
const ALIASES: Record<string, string[]> = {
  GB: ['uk', 'u k', 'gb', 'gbr', 'great britain', 'britain', 'england', 'scotland', 'wales', 'northern ireland', 'regno unito', 'reino unido', 'royaume uni', 'vereinigtes konigreich'],
  AE: ['uae'], AT: ['osterreich'], BE: ['belgie', 'belgique'], BR: ['brasil'], CH: ['schweiz', 'suisse', 'svizzera'], CZ: ['czech republic', 'ceska republika', 'cesko'],
  DE: ['deutschland', 'germania', 'alemania'], DK: ['danmark'], ES: ['espana', 'spagna', 'catalunya', 'catalonia'], FR: ['francia'], IE: ['republic of ireland', 'eire'], IT: ['italia'], MX: ['mexico'],
  NL: ['holland', 'nederland', 'the netherlands'], PL: ['polska'], SE: ['sverige'], TR: ['turkey'], US: ['usa', 'u s a', 'u s', 'us', 'america', 'united states of america'],
};
/** Places that settle which country is meant when only a town is given. */
const TOWNS: Record<string, string[]> = {
  GB: ('london manchester birmingham leeds glasgow edinburgh bristol liverpool sheffield cardiff belfast brighton newcastle nottingham leicester southampton portsmouth plymouth norwich '
    + 'aberdeen dundee inverness stirling swansea newport exeter cambridge oxford york bath reading derby coventry hull sunderland wolverhampton stoke ipswich peterborough luton bournemouth '
    + 'middlesbrough blackpool preston lancaster carlisle durham lincoln gloucester cheltenham worcester hereford shrewsbury chester canterbury guildford colchester chelmsford hitchin').split(' ').concat(['milton keynes', 'stoke on trent', 'newcastle upon tyne']),
};
/** Parts of a country that may follow a town: "Bristol, Somerset". */
const REGIONS: Record<string, string[]> = {
  GB: ('eng sco wls nir avon bedfordshire beds berkshire berks buckinghamshire bucks cambridgeshire cheshire cornwall cumbria derbyshire devon dorset essex fife gloucestershire hampshire hants herefordshire hertfordshire herts kent '
    + 'lancashire leicestershire lincolnshire merseyside norfolk northumberland nottinghamshire oxfordshire shropshire somerset staffordshire suffolk surrey sussex warwickshire wiltshire worcestershire yorkshire midlands').split(' '),
};
const US_STATES = ('alabama alaska arizona arkansas california colorado connecticut delaware florida georgia hawaii idaho illinois indiana iowa kansas kentucky louisiana maine maryland massachusetts michigan minnesota mississippi missouri '
  + 'montana nebraska nevada ohio oklahoma oregon pennsylvania tennessee texas utah vermont virginia washington wisconsin wyoming').split(' ').concat(['new hampshire', 'new jersey', 'new mexico', 'new york', 'new england', 'north carolina', 'south carolina', 'north dakota', 'south dakota', 'rhode island', 'west virginia']);
const ELSEWHERE = ['ontario', 'quebec', 'british columbia', 'alberta', 'manitoba', 'saskatchewan', 'nova scotia', 'new brunswick', 'newfoundland', 'new south wales', 'south wales australia', 'queensland', 'tasmania', 'east london', 'new london', 'eu', 'eea', 'europe'];

const plain = (text: string): string => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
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
  const parts = plain(text).split(/[,·|/()\n;–—]| - /).map((p) => words(p).replace(/^((city|town) of|greater|central|inner|north|south|west|near|in|ships from|from) /, '')).filter(Boolean);
  return parts.some((p) => towns.includes(p))
    && parts.every((p) => towns.includes(p) || regions.includes(p) || (country === 'GB' && /^[a-z]{1,2}\d[a-z\d]?( \d[a-z]{2})?$/.test(p)));
}

const FAR = /\b(world ?wide|anywhere in the world|todo el mundo|tutto il mondo|monde entier|weltweit)\b/;
/** "Worldwide", "Ships worldwide", "Free tracked shipping worldwide", but not "no worldwide shipping". */
export function saysWorldwide(text: string): boolean {
  const t = plain(text.slice(0, 400));
  const at = FAR.exec(t);
  return !!at && !/\b(no|not|don'?t|cannot|can'?t|isn'?t|without|except|excluding|yet|soon)\b/.test(t.slice(Math.max(0, at.index - 40), at.index + at[0].length + 30));
}

/** The same in a long description, where "worldwide" alone means nothing: it must be about delivery. */
export const shipsWorldwide = (text: string): boolean => {
  const t = plain(text.slice(0, 4000));
  for (const m of t.matchAll(/\b(ship(s|ped|ping)?|deliver(s|y|ed)?|post(age)?) (\w+ ){0,2}world ?wide\b|\bworld ?wide (\w+ ){0,2}(shipping|delivery|postage)\b|\bspedizion\w+ (\w+ ){0,2}tutto il mondo\b|\benvios? (\w+ ){0,2}todo el mundo\b|\bweltweiter versand\b/g)) {
    if (!/\b(no|not|don'?t|cannot|can'?t|isn'?t|without|except|excluding|yet|soon)\b/.test(t.slice(Math.max(0, m.index - 30), m.index + m[0].length + 20))) return true;
  }
  return false;
};
