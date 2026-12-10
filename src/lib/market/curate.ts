/**
 * Choosing what goes on Home's shelves. Pure rules over what a listing says about itself: which
 * kind of thing it is, and whether it belongs on a living-room TV's front page at all. Search and
 * a shop's own page still show everything; only Home (and later, suggestions) use these.
 */
import { maybeTest } from './testing';
import { inStock, type Product } from './model';
import { SATS_PER_BTC, toSats, type Rates } from './price';

export type CategoryId = 'clothing' | 'art' | 'food' | 'electronics' | 'home' | 'beauty' | 'books' | 'digital' | 'collectibles' | 'outdoors' | 'services' | 'property' | 'vehicles' | 'other';
export interface Shelf { id: CategoryId; label: string }

/** `tags`: what shops write in their hashtags. `words`: for the many that use none of those, what is in the title. */
const SHELVES: (Shelf & { tags: string; words: RegExp | null })[] = [
  { id: 'property', label: 'Places to Stay & Live', tags: 'apartment|apartments|affitto|case vacanza|real estate|property|immobili|immobiliare|rental|accommodation|house|hotel|bnb|vivienda|alquiler',
    words: /\b(apartment|flat for rent|appartamento|bilocale|trilocale|monolocale|villa|bedrooms?|guest ?house|b&b|holiday home|ferienwohnung|apartamento|casa rural|hostel)\b/ },
  { id: 'vehicles', label: 'Cars & Bikes', tags: 'vehicle|vehicles|car|cars|auto|motori|moto|motorcycle|motorcycles|bike|bikes|bicycle|bicycles|bici|auto-parts|fietsen-en-brommers',
    words: /\b(bicycle|bicicletta|mountain ?bike|e-?bike|scooter|motorcycle|motorbike|rennrad|fahrrad|vespa|car seat|winter tyres|tyres|tires)\b/ },
  { id: 'clothing', label: 'Clothing & Accessories', tags: 'clothing|clothes|hoodie|hoodies|t-shirt|t-shirts|tshirt|t shirt|shirt|hat|hats|baseball hat|cap|caps|shoes|apparel|apparel-fashion|fashion|accessories|jewelry|jewellery|bags|orologi|watch|watches|merch|bitcoin merch|socks|scarf|abbigliamento|moda|ropa|scarpe|sunglasses|occhiali|leather',
    words: /\b(t-?shirts?|tee|hoodies?|sweatshirt|sweater|jumper|jacket|coat|shoes|sneakers|boots|trainers|hat|beanie|snapback|caps?|socks|scarf|gloves|belt|wallet|backpack|handbag|tote|necklace|earrings?|bracelet|ring|pendant|cloak|dress|trousers|jeans|shorts|leggings|jersey|sunglasses|occhiali|borsa|zaino|giacca|maglia|maglione|felpa|scarpe|stivali|camicia|orologio|watch|collana|bracciale)\b/ },
  { id: 'beauty', label: 'Soap & Beauty', tags: 'health & beauty|beauty|soap|skincare|cosmetics|perfume|profumi|cosmetica|personal-care',
    words: /\b(soap|sapone|shampoo|lip balm|balm|lotion|skincare|perfume|profumo|cologne|eau de|shaving|razor|rasoio|beard oil|deodorant|toothpaste|bath bomb)\b/ },
  { id: 'food', label: 'Food & Drink', tags: 'food|food & drink|food-drink|drink|drinks|coffee|tea|honey|milk|freemilk|milkmarket|spicy|alimenti|alimentacio|alimentos|comida|wine|vino|beer|chocolate|meat|beef|cheese|olive oil|spices|snacks|grocery|kmetijski pridelki in hrana|hrana|ingredients',
    words: /\b(coffee|espresso beans|loose tea|green tea|honey|miel|miele|med|chocolate|cacao|cocoa|olive oil|olio|vino|wine|beer|mead|whisky|beef|jerky|steak|tallow|raw milk|cheese|formaggio|sauce|salsa|jam|marmellata|spices?|dates|nuts|almonds|pasta|biscuits|cookies|candy|maple syrup|sourdough)\b/ },
  { id: 'electronics', label: 'Electronics & Bitcoin Gear', tags: 'electronics|elettronica|elektronik|electronica|електроніка|informatica|telefonia|computer|computers|laptop|hardware|hardware wallet|hardware wallets|node|nodes|console|phones|phone|lightningpiggy|seedsigner|mining|miner|audio|video|home & technology|tech|smart home|iot|meshtastic|lora|radio|3d printer',
    words: /\b(seedsigner|lightning ?piggy|hardware wallet|jade|coldcard|trezor|ledger|bitaxe|nerdminer|asic|antminer|miner|node box|raspberry|laptop|notebook computer|thinkpad|macbook|iphone|ipad|smartphone|pixel \d|samsung|monitor|keyboard|mouse|usb|ssd|hdd|ram|gpu|cpu|router|charger|cable|caricatore|cavo|headphones|cuffie|speaker|amplifier|camera|fotocamera|obiettivo|lens|printer|stampante|televisore|tv|led|arduino|esp32|steel plate|seed plate|nfc|playstation|xbox|nintendo|drone)\b/ },
  { id: 'books', label: 'Books & Music', tags: 'books|book|libri|libros|llibres|music|musica|vinyl|cd|dvd|magazine|comics|fumetti',
    words: /\b(books?|paperback|hardcover|hardback|novel|libro|libri|libros|manuale|romanzo|comic|fumetto|magazine|vinyl|lp|cds?|dvd|album|vinile|zine|anthology)\b/ },
  { id: 'collectibles', label: 'Games & Collectibles', tags: 'collectibles|collectible|collezionismo|games|game|gaming|toys|toy|giochi|juguetes|trading cards|card|cards|pokemon|stickers|sticker|keychain|coins|monete|antiques|memorabilia|lego|puzzle|autographed|figurine',
    words: /\b(stickers?|adesivi|pokemon|pokémon|trading cards?|yu-gi-oh|booster box|lego|puzzle|board game|playing cards|chess|dungeons|miniatures?|figurine|action figure|statuina|coin|moneta|monete|medal|stamps?|francobolli|collectors?|collectible|keychain|portachiavi|magnet|patch|pin badge|autographed|vintage toy|plush|peluche|toys?|giocattolo|presepe)\b/ },
  { id: 'outdoors', label: 'Sport & Outdoors', tags: 'sports|sport|outdoors|outdoor|fitness|sports & outside|camping|fishing|hiking|golf|sporting goods|deportes',
    words: /\b(tent|tenda|camping|fishing|hiking|golf|football|tennis|padel|ski|sci|snowboard|surf|yoga|dumbbell|kettlebell|climbing|cycling|campfire|sleeping bag|compass|canteen)\b/ },
  { id: 'home', label: 'Home & Garden', tags: 'home|casa|llar|home & garden|garden|giardino|jardin|kitchen|cucina|furniture|mobili|muebles|wood|candles|candle|elettrodomestici|handmade|crafts|craft|pottery|ceramics|decor|home decor|arredamento|sign|3dprinted|tools|office|pets|plants|seeds|kids|textile',
    words: /\b(mug|cup|tazza|bowl|plate|glass(es)?|candle|candela|lamp|lampada|lampadario|chair|sedia|table|tavolo|desk|sofa|divano|shelf|mobile|armadio|rug|tappeto|blanket|coperta|pillow|cushion|towel|curtain|vase|vaso|basket|cutting board|knife block|pan|pentola|kettle|teapot|spoon|planter|plants?|monstera|seeds|seedlings|garden|tool ?box|drill|trapano|hammer|screwdriver|soap dish|coasters?|clock|mirror|specchio|frame|cornice|doormat|ornament|birdhouse|crochet|knitted|wooden|handmade|ceramic|dog|cat bed)\b/ },
  { id: 'art', label: 'Art & Prints', tags: 'art|arte|painting|paintings|print|prints|poster|posters|sculpture|photography|photo|photos|digital-art|abstract|illustration|fine art|nature|drawing|canvas|pixelart|artwork',
    words: /\b(painting|print|poster|canvas|watercolou?r|acrylic|oil on|sculpture|illustration|photograph|photo|art|artwork|portrait|landscape|quadro|dipinto|stampa|drawing|sketch|etching|lithograph)\b/ },
  { id: 'services', label: 'Services', tags: 'services|service|servizi|servicios|freelance|consulting|copywriting|lezioni|lavoro|bounty|writing|marketing|research|design|developer|jobs|job|agents|ai-agents|automation|transport|tutoring|hosting|repair|coaching|mentoring|education|api|mcp',
    words: /\b(service|consult\w*|coaching|lessons?|lezioni|tutoring|repair|review|audit|custom (logo|website|script|bot)|i will|per hour|translation|copywriting|editing|setup|installation|haircut|massage|hosting|vps|vpn)\b/ },
  { id: 'digital', label: 'Downloads & Software', tags: 'digital|digital-products|digital-product|digitalproduct|digital-download|software|template|templates|spreadsheet|csv|excel|printable|planner|ebook|ebooks|pdf|svg|icons|prompts|prompt|data|developer-tools|code|python|productivity|invoice|app|apps|courses|course|workflow',
    words: /\b(template|spreadsheet|planner|printable|e-?book|pdf|svg|icon (set|pack)|prompts?|software|licen[cs]e key|plugin|script|download|course|bundle|toolkit|checklist|cheat ?sheet|dataset)\b/ },
];
const OTHER: Shelf = { id: 'other', label: 'Something else' };
const TAGS = new Map<string, CategoryId>(SHELVES.flatMap((s) => s.tags.split('|').map((t) => [t, s.id] as const)));
/** True of many kinds of thing, so what else the listing says counts first. */
const VAGUE = new Set<CategoryId>(['digital', 'services', 'art', 'home']);

/** Every shelf, in the order a list of them reads well. */
export const CATEGORIES: readonly Shelf[] = (['clothing', 'art', 'food', 'electronics', 'home', 'books', 'collectibles', 'beauty', 'outdoors', 'digital', 'services', 'property', 'vehicles'] as const).map((id) => { return { id, label: SHELVES.find((x) => x.id === id)!.label }; });
export const categoryLabel = (id: string): string => CATEGORIES.find((c) => c.id === id)?.label ?? OTHER.label;

const memo = new WeakMap<Product, CategoryId>();
/** Which shelf: by its hashtags, the most telling first; else by its title. */
export function categoryOf(p: Product): CategoryId {
  let is = memo.get(p);
  if (!is) memo.set(p, is = classify(p));
  return is;
}
function classify(p: Product): CategoryId {
  // A photo of a farm is a print, not food.
  if (p.tags.some((t) => /^(photos?|photography|stock photos?)$/.test(t)) && !/\b(camera|lens|tripod|fotocamera|obiettivo)\b/i.test(p.title)) return 'art';
  const tagged = [...new Set(p.tags.map((t) => TAGS.get(t)).filter((c): c is CategoryId => !!c))];
  const title = p.title.toLowerCase();
  const titled = (among: typeof SHELVES) => among.find((s) => s.words?.test(title))?.id;
  if (tagged.length > 1) return titled(SHELVES.filter((s) => tagged.includes(s.id))) ?? tagged.find((c) => !VAGUE.has(c)) ?? tagged[0]!;
  // "Home & Technology" and the like cover several shelves: the title knows better.
  // "Casa" is also what people selling or letting a house write.
  if (tagged[0] === 'home' && titled(SHELVES.filter((x) => x.id === 'property'))) return 'property';
  if (tagged.length && !p.tags.includes('home & technology')) return tagged[0]!;
  return titled(SHELVES) ?? tagged[0] ?? 'other';
}

/** What to ask relays for. They match a tag exactly, and shops write them with and without capitals. */
export function tagsFor(id: CategoryId): string[] {
  return (SHELVES.find((s) => s.id === id)?.tags.split('|') ?? []).flatMap((t) => { const cap = t.charAt(0).toUpperCase() + t.slice(1), all = t.replace(/(^|[ -])(\p{L})/gu, (m) => m.toUpperCase()); return [...new Set([t, cap, all])]; });
}

/** Tags that say nothing about what is sold: marketplaces, money, places, memes. */
const NOT_A_KIND = /^(shopstr|bitcoin|btc|sats?|satoshi|lightning|nostr|monero|xmr|crypto|usdc?|usdt|eur|solana|cashu|ordinals|web3|ecash|freemilk|milkmarket|mercasats|satsmarkt|blockbazaar|bazaar95|artifacts(95)?|kwataverse|conduit|plebeian( market)?|lightningpiggy|marketplace|stackernews|bch|v4v|p2p|bpay|bank-transfer|products?|physical|physical-goods|goods|merchandise|other|altro|misc|miscellaneous|div|things|items?|one|two|three|\d+|demo|qa|test(ing)?|italy|italia|english|base|base64|shipping|local|resale|creator|cute|agoramesh|.*:.*)$/;
export const meansSomething = (tag: string): boolean => tag.length > 1 && !NOT_A_KIND.test(tag);

// --- what doesn't belong on a front page -------------------------------------------------------

const ADULT = /\b(nsfw|porn\w*|xxx|erotic\w*|onlyfans|dildos?|vibrators?|sex ?(toys?|dolls?|cam|chat|shop)|butt ?plugs?|fleshlight|fetish|bdsm|bondage|escorts?|nudes|nude (photos?|pics?|models?|photograph\w*)|kinky?|hentai|sensual massage|adults?[ -](only|content|toys?))\b/;
const DRUGS = /\b(cocaine|coca(ine)? paste|crack rocks?|heroin|mdma|ecstasy pills?|xtc|lsd|acid tabs?|dmt|ketamine|meth(amphetamine)?|amphetamines?|adderall|ritalin|modafinil|xanax|alprazolam|diazepam|valium|clonazepam|lorazepam|zolpidem|ambien|benzos?|benzodiazepines?|oxycodone|oxycontin|percocet|hydrocodone|tramadol|codeine|morphine|fentanyl|opium|steroids?|anabolic|trenbolone|tren (a|e|ace)|testosterone|nandrolone|dianabol|anavar|winstrol|stanozolol|oxandrolone|sustanon|masteron|boldenone|clenbuterol|sarms?|hgh|somatropin|cannabis|marijuana|weed (strain|seeds?|oz)|thc|hashish|kush|sativa|indica|psilocybin|psilocybe|magic mushrooms?|shrooms|ayahuasca|mescaline|kratom|viagra|cialis|sildenafil|tadalafil|ozempic|semaglutide|tirzepatide|retatrutide|bpc-?157|peptides?|epith?alon|epitalon|ipamorelin|vapes?|nicotine pouches|snus|cigarettes?)\b/;
const WEAPONS = /\b(firearms?|handguns?|pistols?|rifles?|shotguns?|glock|ar-?15|ak-?47|ammo|ammunition|silencers?|suppressor|switchblade|brass knuckles|explosives?|grenades?|tasers?|stun gun|body armou?r|gun (parts|holster|magazine)|9mm)\b/;
const CROOKED = /\b(fake (ids?|passports?|documents?|money|notes)|counterfeit|cloned? cards?|carding|fullz|cvv|bank logs?|stolen|hacked accounts?|driver'?s licen[cs]e|ssn)\b/;
const HEALTH = /\b(health(care)?|medic(al|ines?|ation|inal)\w*|medex|pharma\w*|prescription|antibiotics?|ivermectin|fenbendazole|hydroxychloroquine|insulin|supplements?|vitamins?|herbal remed\w+|tinctures?|cbd|(?<!orange[ -])pills?(?![ -]case)|capsules|\d+ ?mg|diet|weight loss|slimming|therapy|therapist|depression|anxiety|autism|adhd|cancer|diabetes|hiv|std|pregnan\w+|fertility|contracepti\w+|condoms?|menopause|nad\+|erectile|addiction|detox)\b/;

const said = (p: Product): string => `${p.title} ${p.tags.join(' , ')} ${p.summary}`.toLowerCase();

/** Adult, drugs, weapons or crooked. Not shown on Home, whoever is in the room. Search still finds it. */
export function unsuitable(p: Product): boolean {
  if (p.contentWarning) return true;
  const t = said(p);
  return ADULT.test(t) || DRUGS.test(t) || CROOKED.test(t) || WEAPONS.test(t);
}

/** Those, and anything about somebody's health: never learned from, and never suggested. */
export const sensitive = (p: Product): boolean => unsuitable(p) || HEALTH.test(said(p));

/** A shop that mostly sells such things: its other listings ("Enanthate 250") rarely say so themselves. */
export function unsuitableShops(products: readonly Product[]): Set<string> {
  const by = new Map<string, { all: number; bad: number }>();
  for (const p of products) { const s = by.get(p.pubkey) ?? { all: 0, bad: 0 }; s.all++; if (unsuitable(p)) s.bad++; by.set(p.pubkey, s); }
  return new Set([...by].filter(([, s]) => s.bad >= 3 && s.bad / s.all >= 0.2).map(([pubkey]) => pubkey));
}

/** 12345, 1111, 9999999: what people type when there is no price yet, and prices that can't be meant. */
export function placeholderPrice(p: Product, rates: Rates): boolean {
  const { amount, currency } = p.price, digits = String(amount).replace(/\D/g, '');
  if (amount <= 0 || /^(12345?6?7?8?9?0?|(1{4,}|9{6,}))$/.test(digits)) return true;
  if (currency === 'BTC') return amount >= 10;
  const sats = toSats(p.price, rates);
  if (sats === null) return false;
  return sats >= 10 * SATS_PER_BTC || (p.format === 'physical' && p.formatStated && sats < 100);
}

/** Good enough for one of Home's shelves. (A shop's own page and Search show the rest.) */
export const homeworthy = (p: Product, rates: Rates): boolean => !p.test && !maybeTest(p.title) && !!p.images.length && inStock(p) && !placeholderPrice(p, rates) && !unsuitable(p);
