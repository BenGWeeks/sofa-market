/**
 * What a shop's own words say about delivery, in the languages shops here write. "Delivers to UK"
 * is a promise on the viewer's behalf, so the rule is strict:
 * - yes: a sentence that says it delivers to the country, by name, with no word that denies,
 *   stops, limits, delays or conditions it ("not", "only", "except", "temporarily", "if"...);
 * - no: a sentence that says delivery to the country is refused, stopped, excluded or ended;
 * - anything else, "worldwide" included, says nothing.
 */

const any = (...lists: string[]): RegExp => new RegExp(`\\b(?:${lists.join('|')})\\b`);

// Plain letters, lower case, no accents: `plain` brings the text into the same form.
const EN = 'ship(?:s|ped|ping|ments?)?|deliver(?:s|y|ies|ed|ing)?|posts?|posted|posting|postage|dispatch(?:es|ed|ing)?|despatch(?:es|ed|ing)?|we (?:can |also |will )?(?:send|mail)';
const ROMANCE = 'envios?|enviamos|mandamos|entregas?|entregamos|frete|spedi(?:amo|sco|zione|zioni)|consegn(?:a|e|iamo)|inviamo|livr(?:ons|aisons?)|expedi(?:ons|tions?)|envois?|envoyons';
const GERMAN = 'versand\\w*|versende\\w*|verschicke\\w*|liefer\\w*';
const SHIP = `(?:${EN}|${ROMANCE}|${GERMAN})`;
/** The nouns, for "UK delivery" and "Delivery UK". */
const SHIPPING = '(?:shipping|shipments?|delivery|deliveries|postage|dispatch|despatch|envios?|entregas?|frete|spedizion[ei]|consegn[ae]|livraisons?|expeditions?|envois?|versand|lieferung)';
/** Words that may stand between the two without changing what is said. */
const FILL = '(?:suivie?s?|tracciat[aeio]|con tracciamento|con seguimiento|versichert\\w*|is|are|we|dans|nel|and|y|e|et|und|to|a|in|en|au|aux|nach|per|por|para|pour|the|el|la|il|le|les|all|toda?|tutt[aeio]|orders?|items?|it|them|this|these|products?|goods|parcels?|available|possible|disponibles?|disponivel|disponibil[ei]|possibil[ei]|moglich|verfugbar|free|gratis|gratuit[aeos]*|kostenlos\\w*|fast|quick|rapid[aeo]s?|tracked|untracked|insured|signed for|certificados?|rastreados?|express|standard|economy|air ?mail|priority|secure|discreet|flat rate|cheap|low cost|internacional(?:es)?|internacionais|internazional[ei]|international|fur|alle)';
const TO_EN = '(?:to|within|across|throughout|inside|into)', TO_ROMANCE = '(?:a|al|alla|all|ao|aos|para|hasta|per|en|nel|nella|no|na|vers|au|aux|dans)', TO_GERMAN = '(?:nach|in|innerhalb)';
/** What it is sent from, or by. */
const FROM = any('from|via|desde|da|dal|dalla|dall|de|del|depuis|von|aus|ab|based|located|near|made');

const NOT = any(
  "no|not|non|never|none|neither|nor|cannot|can'?t|don'?t|doesn'?t|won'?t|isn'?t|aren'?t|wouldn'?t|didn'?t|without|unable|unfortunately|sorry|refuse|bar",
  'ni|nunca|tampoco|sin|lamentablemente|nao|nem|sem|infelizmente|ne|senza|mai|purtroppo|pas|sans|jamais|malheureusement|aucune?|nicht|kein\\w*|nie|niemals|ohne|leider',
);
/** Left out by name. */
const EXCEPT = any('except(?:ion|ions|ing)?|excl|exclud(?:e|es|ed|ing)|exclusions?|excepto|salvo|excluid[oa]s?|excluyendo|exceto|escluso|esclusa|esclusi|escluse|eccetto|tranne|sauf|hors|excepte|ausser|ausgenommen');
/** It has stopped, or can't be had, for now or for good. */
const STOPPED = any(
  'on hold|paused|pausing|suspended|suspending|ended|ending|ceased|stopped|halted|blocked|cancell?ed|discontinued|interrupted|no longer|disabled|unavailable|deactivated',
  'suspendid[oa]s?|pausad[oa]s?|en pausa|cancelad[oa]s?|interrumpid[oa]s?|bloquead[oa]s?|detenid[oa]s?|desactivad[oa]s?|ya no|suspens[oa]s?|interrompid[oa]s?|encerrad[oa]s?|desativad[oa]s?|indisponive(?:l|is)|ja nao|nao mais',
  'sospes[oaie]|in pausa|annullat[oaie]|cancellat[oaie]|interrott[oaie]|bloccat[oaie]|terminat[oaie]|disattivat[oaie]|non piu',
  'suspendue?s?|en pause|annulee?s?|interrompue?s?|bloquee?s?|arretee?s?|terminee?s?|desactivee?s?|indisponibles?|ne (?:\\w+ )?plus',
  'eingestellt|ausgesetzt|pausiert|gestoppt|storniert|unterbrochen|gesperrt|beendet|deaktiviert|nicht mehr',
);
/** Not now, not for certain, not everywhere, or not without something else. */
const UNSURE = any(
  'soon|yet|coming|planned|planning|future|eventually|hope|hoping|may|might|maybe|perhaps|possibly|if|unless|until|ask|enquir\\w+|inquir\\w+|request|quotes?|contact|message|dm|used to|previously|formerly|would|could|some|select|selected|certain|most|many|limited|want(?:ed|s)?|wish|mainland|only|just|solely|exclusively|outside|beyond|abroad|overseas',
  'proximamente|pronto|quiza|quizas|consultar|consulta|consulte|algunos|bajo pedido|si|solo|solamente|unicamente|fuera',
  'em breve|talvez|alguns|sob consulta|somente|apenas|so|fora',
  'prossimamente|presto|forse|su richiesta|chiedi|chiedere|alcuni|soltanto|esclusivamente|fuori|all estero',
  'bientot|peut etre|sur demande|certains|uniquement|seulement|exclusivement',
  'bald|demnachst|vielleicht|auf anfrage|einige|anfragen|wenn|falls|sofern|nur|ausschliesslich|ausserhalb',
);
/** For now, or "but": with a promise, it isn't one; with a stop, it is still a stop. */
const WHILE = any(
  'temporar\\w*|currently|at the moment|for now|for the time being|right now|but|however|though|although',
  'temporalmente|actualmente|por ahora|por el momento|de momento|pero|sin embargo|temporariamente|atualmente|por enquanto|mas|porem',
  'temporaneamente|momentaneamente|al momento|attualmente|per ora|ma|tuttavia|temporairement|provisoirement|actuellement|pour le moment|pour l instant|mais|cependant',
  'vorubergehend|momentan|derzeit|aktuell|zurzeit|vorerst|aber|jedoch',
);
/** It has to be fetched. */
const COLLECT = any(
  "(?:collection|collect|pick ?ups?|in person|face to face|hand ?over|meet ?ups?|local (?:sales?|delivery|buyers?|hand ?over))(?: (?:in person|is|are|available))? only|only (?:available )?(?:for |by |as |in )?(?:local (?:sales?|delivery|buyers?|collection|pick ?up)|collection|pick ?up|in person|face to face)|(?:must|has to|have to|needs to|need to) (?:be )?(?:collect(?:ed)?|pick(?:ed)? ?(?:it )?up)|(?:buyer|you) (?:to )?collects?|strictly (?:collection|pick ?up)",
  '(?:solo|solamente|unicamente) (?:se )?(?:con |por |para |en )?(?:recogida|recoger|retiro|retirar|entrega (?:en mano|en persona|personal|local)|en mano|en persona)|(?:recogida|retiro|entrega)(?: \\w+){0,3} (?:solamente|unicamente)',
  '(?:so|somente|apenas) (?:com |para |por )?(?:retirada|retirar|recolha|levantamento|entrega (?:em maos|pessoal|local)|em maos)|(?:retirada|recolha|entrega)(?: \\w+){0,3} (?:somente|apenas)',
  '(?:solo|soltanto|unicamente|esclusivamente) (?:con |per |tramite )?(?:ritiro|consegna (?:a mano|di persona|in zona|locale)|scambio a mano|a mano|di persona)|(?:ritiro|consegna|scambio)(?: \\w+){0,3} (?:soltanto|unicamente|esclusivamente)',
  '(?:uniquement|seulement|exclusivement) (?:en |par |a )?(?:retrait|remise|main propre|sur place|venir chercher)|(?:retrait|remise|main propre|sur place|venir chercher)(?: \\w+){0,4} (?:uniquement|seulement|exclusivement)',
  '(?:nur|ausschliesslich) (?:zur |an |gegen |per )?(?:abhol\\w*|selbstabhol\\w*|ubergabe)|(?:abholung|selbstabholung|selbstabholer)(?: \\w+){0,3} (?:nur|ausschliesslich)',
);
const SHIPS = any(SHIP);
/** "UK orders on hold" and "the UK gets no more parcels" are stops, too. */
const ORDERS = any('orders?|sales?|parcels?|packages?|pedidos?|paquetes?|encomendas?|ordini|pacchi|commandes?|colis|bestellungen|pakete?');
/** After a word for delivering, or a country, these make it something else: a "UK post box", a "UK plug". */
const THING = '(?! (?:stamps?|labels?|box(?:es)?|containers?|bags?|scales?|vans?|trucks?|drivers?|notes?|boys?|compan(?:y|ies)|cent(?:er|re)s?|warehouses?|address(?:es)?|offices?|codes?|cards?|men|man|plugs?|sockets?|versions?|editions?|sizes?|sellers?|stock|keyboards?|layouts?|power|made|based|company|history|flags?|maps?|coins?|notes?))';

const plain = (text: string): string => text.replace(/\bU\.\s?K\.?(?![a-z])/g, 'UK').replace(/\bU\.\s?S\.(?:\s?A\.)?/g, 'USA').replace(/\bUS\b/g, 'USA')
  .normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase().replace(/ß/g, 'ss').replace(/[’`´]/g, "'").replace(/\bnew (?:england|south wales|london)\b/g, 'elsewhere');
/** A sentence at a time; questions say nothing. "We don't offer:" and its list belong together. */
const sentences = (text: string): string[] =>
  text.replace(/:\s*\n+/g, ': ').split(/(?<=[?])|[.!;\n•|]+/).filter((s) => !s.trim().endsWith('?')).map((s) => s.replace(/[_\s]+/g, ' ').trim()).filter(Boolean);
const flat = (s: string): string => s.replace(/[^\p{L}\p{N}']+/gu, ' ').trim();

const compiled = new Map<string, Record<'inThe' | 'toEn' | 'toRomance' | 'toGerman' | 'before' | 'after' | 'name' | 'refused', RegExp>>();
function rules(names: readonly string[]) {
  const key = names.join('|');
  let r = compiled.get(key);
  if (!r) {
    // "Ship it to us": only the country when it was written "US", which has become "usa" by now.
    const name = `(?:${names.filter((n) => n !== 'us' && n !== 'u s').map((n) => n.replace(/ /g, '[ -]')).join('|')})`, words = "(?: [\\p{L}\\p{N}']+)";
    compiled.set(key, r = {
      name: new RegExp(`\\b${name}\\b`),
      // Portuguese "no" is "in the".
      inThe: new RegExp(`\\b(entregamos|enviamos|entregas?|envios?) no (?=${name}\\b)`, 'g'),
      toEn: new RegExp(`\\b(?:${EN})((?:${words}){0,6}? ${TO_EN}(?:${words}){0,10}?|(?: ${FILL}){0,3} in(?: the| all)?) ${name}\\b${THING}`, 'u'),
      toRomance: new RegExp(`\\b(?:${ROMANCE})((?: ${FILL}){0,4}? ${TO_ROMANCE}(?:${words}){0,10}?) ${name}\\b`, 'u'),
      toGerman: new RegExp(`\\b(?:${GERMAN})((?:${words}){0,4}? ${TO_GERMAN}(?:${words}){0,10}?) ${name}\\b`, 'u'),
      // "UK delivery", "UK and EU tracked shipping"; not "our UK delivery team".
      before: new RegExp(`(?:^|(?<!\\b(?:from|our|based|in|via|the|a|an|made)) )${name}(?: (?:wide|free|tracked|untracked|insured|standard|express|economy|next|same|day|first|second|1st|2nd|class|24|48|hours?|hr|domestic|royal|mail|signed|for|fast|and|eu|europe|usa|ireland)){0,5} ${SHIPPING}\\b${THING}`),
      after: new RegExp(`\\b${SHIPPING}(?: (?:free|gratis|tracked|costs?|standard|is|cost|within)){0,2} ${name}\\b${THING}`),
      // A "no" that is about delivering, or about the country: "no UK delivery", "we cannot ship", "kein Versand", "non disponibile". Not "no tracking".
      refused: new RegExp(`${NOT.source}(?: [\\p{L}\\p{N}']+){0,3}? (?:${SHIP}|${name}|available|disponib\\w*|verfugbar|possible|possibil\\w*|moglich)\\b`, 'u'),
    });
  }
  return r;
}

export interface Names { /** What the country is called. */ mine: readonly string[]; /** Does it name any other country? */ other: (words: string) => boolean }

/**
 * Does it say that it delivers there? `about`: the text is the name of a way of delivering, or
 * stands in the place for one, so "UK" alone is clear. A clear no anywhere beats a yes.
 */
export function tells(text: string, names: Names, about = false): 'yes' | 'no' | 'unknown' {
  const r = rules(names.mine), words = plain(text);
  // Most descriptions don't name the country at all, and these are long lists of words.
  if (!r.name.test(words)) return 'unknown';
  let yes = false;
  for (const given of sentences(words)) {
    const s = given.replace(r.inThe, '$1 na '), w = flat(s);
    if (!r.name.test(w)) continue;
    const delivers = about || SHIPS.test(w);
    // "Shipping to the UK is on hold", "UK excluded", "No UK delivery". Not "We ship to the UK but not Ireland".
    if ((delivers || EXCEPT.test(w) || ORDERS.test(w)) && (STOPPED.test(w) || EXCEPT.test(w) || r.refused.test(w)) && !names.other(w) && !UNSURE.test(w)) return 'no';
    if (NOT.test(w) || EXCEPT.test(w) || STOPPED.test(w) || UNSURE.test(w) || WHILE.test(w)) continue;
    if (about) { if (!FROM.test(w)) yes = true; continue; }
    const to = [r.toEn, r.toRomance, r.toGerman].some((re) => { const m = re.exec(w); return !!m && !FROM.test(m[1]!); });
    if (to || s.split(/[,()]| [-–—] |[–—]/).map(flat).some((p) => r.before.test(p) || r.after.test(p))) yes = true;
  }
  return yes ? 'yes' : 'unknown';
}

/** A way of delivering that means fetching it yourself. ("Pickup point" is a parcel shop near you.) */
export const fetched = (title: string): boolean => {
  const t = flat(sentences(plain(title)).join(' '));
  return COLLECT.test(t) || (any('pick ?up|collect(?:ion)?|in person|face to face|meet ?up|ritiro|a mano|di persona|recogida|retiro|en mano|en persona|retirada|recolha|em maos|retrait|main propre|sur place|abhol\\w*|selbstabhol\\w*').test(t) && !SHIPS.test(t) && !/\b(point|locker|shop|punto|ponto|relais|paketshop|packstation)\b/.test(t));
};

/** The parts of a "where" that say where it is, without what it says about delivery or customers. */
export function placesIn(text: string): string[] {
  const parts = text.slice(0, 300).replace(/\bU\.\s?K\.?(?![a-z])/gi, 'UK').split(/[;.!|\n•]+| [-–—] |[–—]/).map((s) => s.split(/[,()/]/).filter((x) => {
    const w = flat(sentences(plain(x)).join(' '));
    if (/\b(?:ships?|shipped|shipping|sent|posted|dispatched|despatched|envios?|enviamos|spedi\w+|expedi\w+|versand\w*) (?:from|desde|da|dal|dalla|de|depuis|von|aus)\b/.test(w)) return true;
    return !SHIPS.test(w) && !any('worldwide|customers?|buyers?|clients?|clientele|clientela|clienti|clientes|kunden|kundschaft|prices?|pricing|precios?|precos?|prezzi|prix|preise|tarif\\w*|para|pour|per|fur|only|sizes?|sized|plugs?|versions?|editions?|styles?|welcome|serv(?:e|es|ing)|available|to|for|imports?|imported|made|designed|fans?|inspired|not|no|non|except|excluding|outside').test(w);
  }).join(', ').trim()).filter(Boolean);
  // "Based in Paris" settles it, whatever else is named.
  const said = parts.filter((p) => /\b(based|located|situated|con sede|sede|sediado|bas[ée]e?s?|ans[äa]ssig|sitz)\b/i.test(p));
  return said.length ? said : parts;
}
