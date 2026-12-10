/**
 * Where a shop says it is, in its own words, in the languages shops here write: what "Shop in the
 * UK" reads. Delivery isn't read from words at all, only from shipping options (`places.ts`).
 */

const any = (...lists: string[]): RegExp => new RegExp(`\\b(?:${lists.join('|')})\\b`);

// Plain letters, lower case, no accents: `plain` brings the text into the same form.
const EN = 'ship(?:s|ped|ping|ments?)?|deliver(?:s|y|ies|ed|ing)?|posts?|posted|posting|postage|dispatch(?:es|ed|ing)?|despatch(?:es|ed|ing)?|we (?:can |also |will )?(?:send|mail)';
const ROMANCE = 'envios?|enviamos|mandamos|entregas?|entregamos|frete|spedi(?:amo|sco|zione|zioni)|consegn(?:a|e|iamo)|inviamo|livr(?:ons|aisons?)|expedi(?:ons|tions?)|envois?|envoyons';
const GERMAN = 'versand\\w*|versende\\w*|verschicke\\w*|liefer\\w*';
/** Words about delivering: a part with one says what the shop does, not where it is. */
const SHIPS = any(EN, ROMANCE, GERMAN);

const plain = (text: string): string => text.replace(/\bU\.\s?K\.?(?![a-z])/g, 'UK').replace(/\bU\.\s?S\.(?:\s?A\.)?/g, 'USA').replace(/\bUS\b/g, 'USA')
  .normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase().replace(/ß/g, 'ss').replace(/[’`´]/g, "'");
const flat = (s: string): string => s.replace(/[^\p{L}\p{N}']+/gu, ' ').trim();

/** The parts of a "where" that say where it is, without what it says about delivery or customers. */
export function placesIn(text: string): string[] {
  const parts = text.slice(0, 300).replace(/\bU\.\s?K\.?(?![a-z])/gi, 'UK').split(/[;.!|\n•]+| [-–—] |[–—]/).map((s) => s.split(/[,()/]/).filter((x) => {
    const w = flat(plain(x));
    if (/\b(?:ships?|shipped|shipping|sent|posted|dispatched|despatched|envios?|enviamos|spedi\w+|expedi\w+|versand\w*) (?:from|desde|da|dal|dalla|de|depuis|von|aus)\b/.test(w)) return true;
    return !SHIPS.test(w) && !any('worldwide|customers?|buyers?|clients?|clientele|clientela|clienti|clientes|kunden|kundschaft|prices?|pricing|precios?|precos?|prezzi|prix|preise|tarif\\w*|para|pour|per|fur|only|sizes?|sized|plugs?|versions?|editions?|styles?|welcome|serv(?:e|es|ing)|available|to|for|imports?|imported|made|designed|fans?|inspired|not|no|non|except|excluding|outside').test(w);
  }).join(', ').trim()).filter(Boolean);
  // "Based in Paris" settles it, whatever else is named.
  const said = parts.filter((p) => /\b(based|located|situated|con sede|sede|sediado|bas[ée]e?s?|ans[äa]ssig|sitz)\b/i.test(p));
  return said.length ? said : parts;
}
