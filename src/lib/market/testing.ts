/**
 * Listings that are somebody trying out their software, not something for sale. About half of the
 * shops on the relays are made by automated tests, so lists leave these out.
 *
 * Hiding a real shop is worse than letting a test through, so it takes either
 *  - a marker nobody puts on real goods ("[TEST] …", a ["test", "true"] tag), or a name that only a
 *    program or a placeholder has ("Test Widget 1782990995463", "Test product"); or
 *  - the word "test" as the title's own first or last word AND a separate second sign: a test
 *    hashtag, "do not buy", a run number, a token price, or a description that says so.
 * A word like "test", "demo" or "synthetic" alone, wherever it is, never hides anything.
 */
/** `marked`: it has a ["test", "true"] tag. `sats`: its price, if it is in sats. */
export interface Tested { title: string; summary: string; description: string; tags: string[]; marked: boolean; sats: number | null }

/** Hashtags that only test programs write: they name a test run, or say what the listing is. */
const MARKER_TAG = /^(test-?listing|[a-z0-9-]+-smoke-test|[a-z0-9]+-e2e-[a-z0-9-]*\d[a-z0-9-]*|company-c-(synthetic|probe))$/;

const MARKED = [
  // "[TEST] …", "[test r1127a] …", "[TEST - NOT FOR SALE] …", "【Test listing】…": at the very start.
  /^[[【]\s*(not for sale\W+)?test(ing)?( (listing|linsting|item|product|offer|r?\d\w*))?(\W+not for sale)?\s*[\]】]/,
  /\bsmoke\] test offer\b/,
];
/** Names written by programs that list things by themselves, and titles that are a placeholder for a title. */
const AUTOMATED = [
  /^journey widget$/, /^test bike — click-through$/, /^test mug$/, /^(unisat mock|mock unisat) inscription$/,
  /^(test|e2e|del|run|probe)\b[\w ]*\b(widget|service|listing|item|product|order|bike)\b.* 1[6-9]\d{8}(\d{3})?( edited)?$/,
  /^(probe|diag)(-order)?-[a-z0-9]{6,}\b.*\bprobe\b/,
  /\b(synthetic|relay|stock)\b.*\bprobe\b.* \d{13}$/, /^company c synthetic\b.*\bprobe$/,
  /^(this is (just )?a test|(è|e') un test|es una prueba|é um teste|das ist ein test|c'est un test)[\s.!]*$/,
  /^(testing?|teste?|prueba)[\s\d#!?.:_-]*((testing?|teste?|prueba)[\s\d#!?.:_-]*)*$/,
  /^(new |my |a |v\d+ |gamma )?test (item|product|listing|post|order|offer|title|widget)[\s\d#!?.:_-]*$/,
];

/** "PixelBazaar relay probe", "zap.cooking relay probe": named after the app that wrote it. ("Automotive relay probe" is a tool.) */
const APP_PROBE = /^([a-z\d-]+\.[a-z]{2,}|[A-Z][a-z]+[A-Z]\w+) relay probe$/;

/** Where "test" (or "demo", and so on) is what the thing is, not what the listing is. */
const REAL_TEST = /\b(test(ing|er)?|demo)( fixture)? (kits?|strips?|equipment|bench|benches|rigs?|leads?|meters?|tubes?|probes?|papers?|pens?|cables?|tracks?|tapes?|prep|questions?|bank|suite|automation|pressing|fixtures?|patterns?|sockets?|jigs?|clips?|points?|weights?|chambers?|stands?|lights?|lamps?|switch(es)?|signals?|adapters?|generators?|instruments?)\b|\b(pregnancy|ovulation|fertility|dna|paternity|blood|urine|antigen|antibody|covid(-19)?|flu|drug|iq|acid|ph|water|soil|milk|gluten|allergy|hiv|std|hearing|eye|vision|colou?r|stress|crash|driving|theory|personality|aptitude|language|gold|diamond|battery|rapid|home|self|unit|regression|load|penetration|pen|usability|user|field|taste|screen|engine|compression|leak)[ -](\w+ )?tests?(ing)?\b/;
const EDGE = /^(test(ing)?|teste|prueba)\b|\b(test|teste|testing)( \d{1,3})?$|[([](test|testing|test sale|teste)[)\]]$|\b(koopa|shy guy|ostrich|ostrige|gamma|spec|ship|zap|escrow|commerce skill|pipeline|expired) test\b/;

const TEST_TAG = /^(test|tests|testing|teste|e2e|qa|smoke|test-?(fixture|item|product)s?|qa-.*)$/;
const DO_NOT_BUY = /\b(safe to ignore|please ignore|do ?n[o'’]?t (buy|order|purchase)|not for sale)\b/;
const RUN = /\b1[6-9]\d{8}(\d{3})?\b|\b20\d\d-\d\d-\d\d\b|\bcnd-?\d{2,3}\b/;
const SAYS_SO = /\b(this is (just |only )?a test\b|(a|an automated|synthetic) test (listing|product|item)\b|test (listing|product|item)\b|listing for testing|(for )?test(ing)? (purposes )?only|not a real (item|product|listing))/;
/** Nobody sells a real thing for this many sats (about a penny), but test listings often cost it. */
const TOKEN_SATS = 21;

/** Enough doubt to keep it off Home, which only shows a few of thousands. It stays in lists and search. */
export const maybeTest = (title: string): boolean => {
  const t = title.toLowerCase();
  return !REAL_TEST.test(t) && (EDGE.test(t) || /\btest (items?|jobs?|pictures?|widgets?|seats?|listings?)\b/.test(t));
};

export function isTestListing(p: Tested): boolean {
  const title = p.title.toLowerCase();
  if (p.marked || p.tags.some((t) => MARKER_TAG.test(t))) return true;
  if (MARKED.some((re) => re.test(title))) return true;
  if (REAL_TEST.test(title)) return false;
  if (APP_PROBE.test(p.title) || AUTOMATED.some((re) => re.test(title))) return true;

  // Ticket numbers and dates of somebody's acceptance runs, tagged as such: "CND-315 Router QA 2026-09-24".
  if (/\bqa\b/.test(title) && RUN.test(title) && p.tags.some((t) => TEST_TAG.test(t))) return true;
  if (!EDGE.test(title)) return false;
  const about = `${p.summary} ${p.description.slice(0, 300)}`.toLowerCase();
  // What the description says counts only if it isn't just the title again.
  const more = about.split(title).join(' ');
  // People who sell tests tag them "test" too, so for "Radon test" the hashtag isn't a second sign.
  const tagged = !/\btest( \d{1,3})?$/.test(title) && p.tags.some((t) => TEST_TAG.test(t));
  return tagged || DO_NOT_BUY.test(`${title} ${about}`) || RUN.test(title) || SAYS_SO.test(more) || (p.sats !== null && p.sats <= TOKEN_SATS);
}
