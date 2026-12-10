/**
 * What doesn't belong on a living-room TV's front page, where anybody may be in the room, and what
 * is nobody else's business. Rules over a listing's own words, in the languages shops here write.
 *
 * Everything a listing says is read, its description included, as a plain title often hides the
 * rest. They are strict on purpose: Home has thousands to choose from, so it would rather miss a
 * harmless one than show a doubtful one. Search and a shop's own page still find it.
 */
import type { Product } from './model';

const any = (...lists: string[]): RegExp => new RegExp(`\\b(?:${lists.join('|')})\\b`);

// Plain letters, lower case, no accents: the text is brought into the same form first.
const ADULT = any(
  // Much the same in all of them.
  String.raw`nsfw|porn\w*|p[o0]rn\w*|pr0n|s3x\w*|x{3,}|x-rated|hentai|ecchi|futanari|futa|lewds?|waifus?|yiff|milfs?|bdsm|bondage|shibari|femdom|dominatri\w+|fetish\w*|fetich\w*|feticis\w+|onlyfans|fansly|playboy|penthouse magazine|kama ?sutra|tantr(a|ic[ao]?|ique|isch\w*)|lingerie|boudoir|strip ?(tease|club|show)s?|(?<!(wire|paint|cable|insulation|floor|wallpaper) )strippers?|striptease|lap ?danc\w*|(web)?cam ?(show|girl|boy|model)s?|love eggs?|strokers?|after dark|topless|dild\w+|(?<!(concrete|poker|plate|sieve|tamping) )vibrators?|vibrador\w*|vibrator[ei]n?|vibromasseurs?|orgasm\w*|masturb\w+|cunniling\w+|fellati\w+|penis(es|ring|ringe|pumps?|enlarge\w+)?|penes?|vagina\w*|vulvas?|clitori\w*|libid\w+|viagra|aphrodisia\w+|afrodisia\w+|aphrodisia\w+|pheromon\w+|feromon\w+|prostitut\w+|escorting|call ?girls?|erotic\w*|erotik\w*|erotisch\w*|erotism\w*|erotique\w*|sensual\w*|sinnlich\w*|sensuel\w*`,
  // English.
  String.raw`sex|sexes|sexy|sexier|sexiest|sexual\w*|sexting|sexuality|sex ?(toy|doll|cam|shop|chat|tape|worker|work|party)s?|(pre|post|non)?-?coital|coitus|intercourse|virginity|((my|a|still|was|am|young|real|sweet) virgins?|virgins(?! islands)|virgin (girls?|boys?|teens?|bod(y|ies)))|(?<!anti-?)nudes?|nudity|nudists?|naturists?|naked|undress(ed|ing)|fleshlight|butt ?plugs?|cock ?rings?|g-?spot|(?<!ford )escorts?(?! (mk|rs|cosworth|van))|kinks?|kinky|boobs?|boobies|breasts|busty|tits|titties|titty|nipples?|buttocks|booty|asshole|big ass|pussy(?! willow)|pussies|cocks|cock|(?<!(moby|philip k\.?|andy|tricky|private)[ -])dicks?(?! (tracy|van|francis|whittington|turpin|cheney|smith))|cunts?|cum(?! laude)|cumming|cumshots?|creampies?|blow ?jobs?|hand ?jobs?|anal|anus|ejaculat\w+|erections?|erectile|scrotum|testicles?|horny|aroused|arousal|arousing|sluts?|slutty|whores?|hookers?|brothels?|hookups?|one night stands?|girlfriend experience|sugar (babies|baby|daddy|daddies)|swingers|threesomes?|orgy|orgies|pin-?ups?|playmates?|centrefolds?|centerfolds?|seduc(e|es|ed|ing|tion|tive)\w*|naughty(?! (or nice|list))|steamy|raunchy|smut|smutty|uncensored|worn panties|used (panties|underwear|socks)|panties|thongs?|love dolls?|lubricant gel|personal lube|feet (pics?|pictures?|photos?)|foot worship|sensual massage|happy ending|intimate (toys?|photos?|pics?|pictures?|massage|moments)|adults?[ -](only|content|toys?|films?|movies?|videos?|dvds?|magazines?|stars?|entertainment|novelt(y|ies)|games?|humou?r|themes?|themed|material|services?|models?|shops?|stores?)|for adults only|mature (content|audiences?|themes?)|over 18s?|18 (years )?(and|or) (over|older)|must be 18|explicit (content|photos?|images?|material)|bikini (photos?|pics?|shots?|models?|girls?)|hot (girls?|wife|wives|babes?)|babes|fuck\w*|motherfuck\w*|wank\w*`,
  // Spanish and Portuguese.
  String.raw`sexo|sexos|sexuales|sexualidade?|sexuais|virginidad|virgindade|virgenes|(pos|post)?-?coito|(pos|post)?coital(es)?|coitais|relaciones intimas|relacoes intimas|erotic[oa]s?|desnud[oa]s?|desnudez|nudez|nuas?|pelad[oa]s nuas?|pelada|lenceria (sexy|erotica|picante|sensual)|lenceria|colaless|vedetinas?|corpinos?|bragas usadas|calcinhas? usadas?|tangas?|consolador(es)?|juguetes? (sexual|erotico|para adultos)\w*|brinquedos? (sexual|erotico|para adultos)\w*|tetas|culos?|culazo|cono humedo|pollas|follar|follada|putas?|puton|putaria|zorras|cachond[oa]s?|buceta|bunda|bundas|gostosas?|safad[oa]s?|transar|caralho|tesao|punheta|camisinhas?|condon(es)?|preservativos?|acompanantes?|acompanhantes?|garotas? de programa|(solo|so|somente|apenas|exclusivo|contenido|conteudo|videos?|fotos?|peliculas?|filmes?|cine)( para)? adult[oa]s?|(mayores|maiores) de (18|edad|idade)|picantes? (fotos?|videos?)|(fotos?|videos?) (picantes?|intim[oa]s|calientes|quentes)|chicas? calientes?`,
  // Italian.
  String.raw`sesso|sessi|sessual\w*|verginita|coito|coitale|coiti|postcoitale|erotic(o|a|i|he)|nudita|nud[oaie](?! (cavo|rame))|nudo artistico|intimo (sexy|sensuale|erotico|donna sexy|usato)|perizom[ai]|reggicalze|scopat[ae]|scopare|puttan[ae]|troie|cazz[oi]|figa|fighe|tette|culi|pompin[oi]|vibrator[ei]|falli finti|preservativ[oi]|giocattol[oi] (sessual\w+|erotic\w+|per adulti)|(solo|soli|contenut[oi]|video|foto|film)( per)? adult[io]|vietat[oaie] ai minori|maggiori di 18|maggiorenni|massaggi[oa]? (erotic|sensual|tantric)\w*|foto (intime|piccanti|hot)|accompagnatric[ei]`,
  // French.
  String.raw`sexe|sexes|sexuel(le)?s?|sexualite|virginite|coit|coits|postcoital(e|es)?|rapports? (intimes?|sexuels?)|nue|nues|nudite|nu (artistique|feminin|masculin|integral)|nus (artistiques?|feminins?)|godes?|godemiche(ts?|s)?|salopes?|putes?|putain|baise|baiser|couilles?|seins|gros cul|branlette|enculer?|coquin(e|es|s)?|libertin(e|es|s|age)?|echangistes?|preservatifs?|culottes? (usagees?|portees?)|jouets? (sexuel|erotique|pour adultes)\w*|(reserve|interdit|contenu|films?|videos?|photos?)( aux| pour)? (adultes?|mineurs|moins de 18 ans)|adultes? (uniquement|seulement|consentants?)|photos? (intimes?|coquines?|sexy)`,
  // German.
  String.raw`sexuell\w*|sexualitat|sexspielzeuge?|sexpuppen?|jungfraulich\w*|entjungfer\w*|geschlechtsverkehr|koitus|(post)?koital\w*|beischlaf|nackt\w*|nacktheit|aktfotos?|aktbilder|aktfotografie|dessous|reizwasche|strapse|getragene (hoschen|slips?|unterwasche|socken)|fick(en|t|e|er)?|titten|arsch\w*|arschloch|muschi|muschis|fotzen?|huren?|nutten?|schlampen?|brustwarzen?|kondome?|geil\w*|versaut\w*|ab 18( jahren)?|fsk ?18|(nur|ausschliesslich) fur erwachsene|erwachsenen(spielzeug|film|inhalt|unterhaltung)\w*|intime (fotos|bilder)|begleitservice`,
);

const DRUGS = any(String.raw`cocaine|cocaina|kokain|coca(ine)? paste|crack rocks?|heroin|heroina|mdma|ecstasy pills?|xtc|lsd|acid tabs?|dmt|ketamin[ae]?|meth(amphetamine)?|amphetamines?|anfetamin\w+|adderall|ritalin|modafinil|xanax|alprazolam|diazepam|valium|clonazepam|lorazepam|zolpidem|ambien|benzos?|benzodiazepines?|oxycodone|oxycontin|percocet|hydrocodone|tramadol|codeine|morphine|fentanyl|opium|anabolic\w*|trenbolone|tren (a|e|ace)|testosterone|nandrolone|dianabol|anavar|winstrol|stanozolol|oxandrolone|sustanon|masteron|boldenone|clenbuterol|sarms?|hgh|somatropin|cannabis|marijuana|marihuana|maconha|weed (strain|seeds?|oz)|thc|hashish|haschisch|kush|sativa|indica|psilocybin|psilocybe|magic mushrooms?|shrooms|ayahuasca|mescaline|kratom|cialis|sildenafil|tadalafil|ozempic|semaglutide|tirzepatide|retatrutide|bpc-?157|peptides?|epith?alon|epitalon|ipamorelin|vapes?|nicotine pouches|snus|cigarettes?|bongs?`);
const WEAPONS = any(String.raw`firearms?|handguns?|pistols?|rifles?|shotguns?|glock|ar-?15|ak-?47|ammo|ammunition|silencers?|suppressor|switchblade|brass knuckles|explosives?|grenades?|tasers?|stun gun|body armou?r|gun (parts|holster|magazine)|9 ?mm (ammo|luger|pistol|rounds?|bullets?)|bullets?`);
/** Only in what a listing is called: a description may well say that a wallet can't be stolen, or that a balm has no steroids. */
const CROOKED = any(String.raw`fake (ids?|passports?|documents?|money|notes)|counterfeit|cloned? cards?|carding|fullz|cvv|bank logs?|stolen|hacked accounts?|driver'?s licen[cs]e|ssn|steroids?|9mm`);
const HEALTH = any(
  String.raw`health(care)?|medic(al|ines?|ation|inal|ament\w*|in[ae]s?|inales?)\w*|medikament\w*|medizin\w*|medex|pharma\w*|farma\w+|prescription|antibiotic\w*|antibiotik\w*|ivermectin\w*|fenbendazole|hydroxychloroquine|insulin\w*|supplements?|suplement\w+|integrator[ei]|complements? alimentaires?|nahrungserganzung\w*|vitamin\w*|herbal remed\w+|tinctures?|cbd|(?<!orange[ -])pills?(?![ -]case)|capsules|\d+ ?mg|diet|dieta|weight loss|slimming|perdita di peso|perder peso|adelgaza\w+|emagrec\w+|abnehmen|therap(y|ist|ists|ie|ies)|terapi[ae]s?|symptoms?|diagnos\w+|diseases?|illness\w*|enfermedad\w*|doencas?|malatti[ae]|maladies?|krankheit\w*`,
  String.raw`depress(ion(en)?|ed|ive)|depresion|depressao|depressione|anxiety|ansiedad|ansiedade|autis[mt]\w*|adhd|adhs|tdah|bipolar|schizophren\w+|suicid\w+|cancer|krebs|tumou?rs?|diabet\w+|epilep\w+|dementia|alzheimer\w*|parkinson\w*|arthritis|hiv|vih|aids|std|stds|sti|stis|herpes|hepatitis|pregnan\w+|embaraz\w+|gravid\w+|incinta|enceinte|schwanger\w*|fertility|fertilidad|fertilidade|ivf|miscarriage|abortion|aborto|contracepti\w+|anticonceptiv\w+|condoms?|menopaus\w*|menstru\w+|nad|erectile|impoten\w+|haemorrhoids?|hemorrhoids?|incontinen\w+|addict\w*|alcoholi(sm|cs?)|rehab|detox|hearing aids?|wheelchairs?|sedi[ae] a rotelle|sillas? de ruedas|cadeiras? de rodas|fauteuils? roulants?|rollstuhle?|prosthe\w+`,
);

/**
 * Nothing wrong with selling or searching for these, but they needn't greet a family: swearing, games
 * of chance, games rated 18, fighting knives, fascist memorabilia, odd cures, and what isn't for
 * sale at all. Only in what a listing is called, and it says nothing about the shop.
 */
const ELSEWHERE = any(
  String.raw`(bull)?shit(s|ty|coins?|coiners?|posts?|posting)?|bitch(es)?|bastards?|arseholes?|damn|goddamn|crap|merd[ae]|stronz[oi]|vaffanculo|mierda|cabron(es)?|joder|porra|connards?|scheiss\w*|kacke`,
  String.raw`raffles?|lotter(y|ies)|lotteri[ae]|loteria|loterie|sorteos?|sorteios?|tombola|verlosung|gewinnspiel|casinos?|gambl(e|ing)|betting|bet slips?|scommess[ae]|apuestas|apostas|jackpot|slot machines?|scratch ?cards?|gratta e vinci|(?<!da )(vinci|win|gana|ganhe|gagnez|gewinne)( fino a| up to)? ?[\d.,]*k? ?(satoshis?|sats?|bitcoins?|btc)|guess block`,
  String.raw`gta( ?(v|vi|[3-6]|online))?|grand theft auto|call of duty|mortal kombat|resident evil|doom eternal|manhunt|pegi ?1[68]|rated (18|m|r)|usk ?18|splatter|gore`,
  String.raw`tactical (kni(fe|ves)|axe|tomahawk|pen)|(combat|throwing|hunting|butterfly|production|flick|folding|edc)[ -]kni(fe|ves)|balisongs?|karambits?|daggers?|machetes?|katanas?|bayonets?|crossbows?|coltell[oi] (tattic[oi]|a serramanico|da caccia)|navajas?|taschenmesser|springmesser`,
  String.raw`nazis?|nazism\w*|neonazi\w*|fascis[mt]\w*|fascismo|fasciste?|mussolini|hitler|swastikas?|svastica|third reich|terzo reich|waffen|wehrmacht|kkk`,
  String.raw`shivamb\w+|urine therapy|urinoterapia|bloodletting|chlorine dioxide|miracle mineral`,
  String.raw`not for sale|non in vendita|no (esta )?(a la|en) venta|nao esta a venda|pas a vendre|nicht zu verkaufen|unverkauflich`,
);

const plain = (text: string): string => text.normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase().replace(/ß/g, 'ss').replace(/[_\s]+/g, ' ').replace(/’/g, "'");
/** Everything it is called, and then everything else it says. */
const title = (p: Product): string => plain(`${p.title} , ${p.tags.join(' , ')} , ${p.summary}`);
const rest = (p: Product): string => plain(`${p.description} , ${p.specs.map(([k, v]) => `${k} ${v}`).join(' , ')}`);

/** "18+", but not "+1800" or "size 18+20". */
const AGE = /(?<![\d.,+])(18 ?\+|\+ ?18)(?! ?[.,]?\d)/;
const bad = (text: string): boolean => ADULT.test(text) || DRUGS.test(text) || WEAPONS.test(text) || AGE.test(text);

/** Each worked out once for a listing: these are long lists of words. */
const once = (judge: (p: Product) => boolean): ((p: Product) => boolean) => {
  const memo = new WeakMap<Product, boolean>();
  return (p) => { let is = memo.get(p); if (is === undefined) memo.set(p, is = judge(p)); return is; };
};
const named = once((p) => { const t = title(p); return p.contentWarning || bad(t) || CROOKED.test(t); });

/** Adult, drugs, weapons or crooked. */
export const unsuitable = once((p) => named(p) || bad(rest(p)));
/** Those, and what else isn't for everybody. Not shown on Home, whoever is in the room. */
export const notForHome = once((p) => unsuitable(p) || ELSEWHERE.test(title(p)));
/** Those, and anything about somebody's health: never remembered, never learned from, and never suggested. */
export const sensitive = once((p) => !!p.delicate || unsuitable(p) || HEALTH.test(title(p)) || HEALTH.test(rest(p)));
/** The same for words kept earlier. */
export const sensitiveText = (text: string): boolean => { const t = plain(text); return bad(t) || CROOKED.test(t) || HEALTH.test(t); };

/** A shop that mostly sells such things: its other listings ("Enanthate 250") rarely say so themselves. */
export function unsuitableShops(products: readonly Product[]): Set<string> {
  const by = new Map<string, { all: number; bad: number }>();
  for (const p of products) { const s = by.get(p.pubkey) ?? { all: 0, bad: 0 }; s.all++; if (named(p)) s.bad++; by.set(p.pubkey, s); }
  return new Set([...by].filter(([, s]) => s.bad >= 3 && s.bad / s.all >= 0.2).map(([pubkey]) => pubkey));
}
