/**
 * Listings that are somebody trying out their software, not something for sale. More than a third
 * of the shops on the relays are made by automated tests, so lists leave these out.
 *
 * One rule, kept narrow on purpose: a word like "test" is not enough ("Bitcoin test kit",
 * "Pregnancy test", "website testing service" are real). It has to be marked as a test, or be
 * called nothing but a test. When in doubt the listing stays.
 */
/** `marked`: it has a ["test", "true"] tag. */
export interface Tested { title: string; summary: string; description: string; tags: string[]; marked: boolean }

/** Hashtags only a test program would use. */
const TEST_TAG = /^(e2e|test-?(listing|fixture|item|product)s?|.*-(e2e|smoke-test|synthetic)(-.*)?|.*-synthetic|pls-test)$/;

const WORD = '(?:test(?:ing|s)?|teste|prueba|demo|qa|smoke|probe)';
const THING = '(?:item|product|listing|linsting|widget|offer|fixture|post|order|service|auction|paywall|zap|title|image|picture|mug|bike|cap|t-?shirt|shirt|coffee|e-?book|job|request|round|seat)';
const TITLE = [
  // Nothing but the word, perhaps numbered or with an id: "Test", "testing 2", "probe", "Test mug 1782990995463".
  new RegExp(`^(?:${WORD}[\\s\\d#!?.:_-]*)+$`),
  /^(this is (just )?a test|(è|e') un test|es una prueba|é um teste|das ist ein test|c'est un test)[\s.!]*$/,
  new RegExp(`^(?:new |my |a |v\\d+ )?test ${THING}\\b(?! (?:kits?|strips?|equipment|bench|rig|pages?)\\b)`),
  // Marked: "[TEST] …", "… (test)", "[TEST - NOT FOR SALE] …", "【Test listing】…", "[TEST r1127a] …", "DEMO — …".
  new RegExp(`[[(【]\\s*(?:not for sale\\W+)?${WORD}(?: (?:${THING}|sale|only|r\\w*\\d\\w*))?(?:\\W+not for sale)?\\s*[\\])】]`),
  /^demo( auction)? [—–-] /,
  /[—–-] tests?$/,
  // One program's name for it, under a new shop's key each time: 620 of them in December 2026.
  /^journey widget$/,
  // Said in words.
  /\btest (item|product|listing|widget|offer|fixture)\b(?! pages?\b)/,
  /\b(oggetto|prodotto|servizio|articolo) (di )?test\b|\b(producto|servicio|articulo|artículo) de prueba\b|\bprodut?o de teste\b|\bteste (mutinynet|testnet|\d)/,
  // A test word beside a timestamp, a run id or a ticket number.
  /\b(test|e2e|qa|probe|widget)\b.*\b1[6-9]\d{8}(\d{3})?\b/,
  /^(probe|diag|e2e)(-order)?-[a-z0-9]{6,}\b/,
  /\b(synthetic|relay)\b.*\bprobe\b/,
  /\bqa\b.*\b(20\d\d-\d\d-\d\d|(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec) \d{1,2})\b|\bcnd-?\d+\b/,
  /^e2e \w+( \w+)?$/,
];
const IGNORE = /\b(safe to ignore|please ignore|do ?n[o'’]?t buy|not for sale|testing only|test only)\b/;
const TEXT = /\b(this is (just |only )?a test( (listing|product|item|order)|[.!]|$)|(a|synthetic|automated) test (listing|product|item)\b|listing for testing|(for )?test(ing)? purposes only)/;

export function isTestListing(p: Tested): boolean {
  if (p.marked || p.tags.some((t) => TEST_TAG.test(t))) return true;
  const title = p.title.toLowerCase();
  if (TITLE.some((re) => re.test(title))) return true;
  if (IGNORE.test(title) && new RegExp(`\\b${WORD}\\b`).test(title)) return true;
  return TEXT.test(p.summary.toLowerCase()) || TEXT.test(p.description.slice(0, 300).toLowerCase());
}
