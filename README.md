<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/logo.svg">
    <img alt="Sofa Market" src="assets/logo.svg" width="100%">
  </picture>
</p>

Sofa Market puts **Bitcoin shops on Nostr on your TV**. It is a 10-foot client for a living-room PC driven
by a remote (arrows, OK, Back), and runs alongside [Sofa Launcher](https://github.com/BenGWeeks/sofa-launcher)
as a web app on `http://127.0.0.1:8742`. A KnowAll AI app.

It reads the open listing data that **Plebeian Market**, **Conduit Market** and other Nostr shops
publish, so you can browse them in one place. It is an independent app with its own name and
design. It is not affiliated with any marketplace.

**Nostr marketplaces on the TV** | **Remote controlled** | **Plebeian Market + Conduit Market** | **Buy on your phone** | **Voice search** | **Your signing key stays on the phone** | **Svelte 5 web app**

![Platform](https://img.shields.io/badge/platform-Linux%20TV%20PC%20%7C%20web-lightgrey.svg)
![Svelte](https://img.shields.io/badge/svelte-5-ff3e00.svg)
![TypeScript](https://img.shields.io/badge/typescript-strict-3178c6.svg)
![License](https://img.shields.io/badge/license-MIT-blue.svg)
![Nostr](https://img.shields.io/badge/nostr-Gamma%20market%20spec-8e30eb.svg)

![Sofa Market home screen](docs/screenshots/home.jpg)

> **It is for browsing. To buy something, you open it on your phone.** In the normal build the TV never places
> orders or pays. The only events it publishes are encrypted sign-in requests, signed with its own temporary key.

## What it does (v1)

- **Browse with the remote.** Home is rows of things to look through (see below), with
  shops and their products, categories, and search with an on-screen keyboard. `?q=` deep
  links run a search on open. Big images, prices in sats with a fiat equivalent, and a
  product page with an image gallery.
- **Buy on your phone.** Every product has a QR code that opens that listing on its own
  marketplace's website (Plebeian Market, Conduit Market or Shopstr), where you can buy it. If a
  listing doesn't show where it came from, the code is a standard `nostr:naddr…` link instead,
  which needs a phone app that shows Nostr listings, such as Amethyst. The listing is checked again
  just before the code shows, and while it is open. If a marketplace's relay didn't answer, the code
  says it couldn't be checked; if the shop takes the listing down, the code goes away. A few listings have an id that can't be put in a link exactly; their
  code points to that exact version of the listing (`nostr:nevent…`). The site addresses were
  checked against the live sites (`src/lib/market/phone.ts`).
- **Fresh, and quick to show.** The first listings show as soon as one relay has sent its own, and
  shops' names are remembered on this TV, so they show at once and refresh quietly. Listings that are
  sold, expired, closed or deleted are marked or left out, and sizes and colours are one card, not
  many. If the relays don't answer, the app says so and offers "Try again". If only a marketplace's
  own relay is missing, the list says it may be incomplete. Listings from slower relays are added
  after the ones on screen, which never move. A list says it is empty only once every relay has
  answered or run out of time.
- **Follow a shop.** "Follow" is on every shop and product page. It adds the shop to your public
  Nostr follow list, signed on your phone, after asking first; "Following" asks "Unfollow …?". You
  must be signed in: signed out, pressing it says "Sign in to follow shops", opens the sign-in, and
  carries on once paired (see "Follow and Favourite shops").
- **Shops you follow.** Signed in, the shops you follow on Nostr are your Favourite shops at the top
  of Home, with "New from shops you follow" (their newest listings) above "Just listed"; they come
  first in Shops and Search, come up more often in Home's rows, and help suggestions. Reading your
  list can be switched off (see "Shops you follow on Nostr"); Follow still works.
- **Search by voice.** On Sofa, Search opens on a Speak button: press OK, say it, and the search
  runs (see "Voice search"). Sofa's own keyboard works too: its Enter starts the search.

## Screenshots

Taken from the real app with a fresh, signed-out browser profile, showing strangers' public listings from
Nostr relays.

| A product | Buy on your phone | A shop |
|---|---|---|
| ![A product page: pictures, the price in sats, and the shop](docs/screenshots/product.png) | ![The phone code for a listing on Plebeian Market](docs/screenshots/phone-qr.png) | ![A shop's page with its profile and listings](docs/screenshots/shop.png) |
| Pictures, the price in sats with what the shop listed it at, and the shop. | Scan the code to open the listing on its marketplace's own website. | The shop's own profile, and its listings. |

## Home: something new each time

Home is rows: signed in, your favourite shops and "New from shops you follow" (both from Nostr follows); then "Just listed", one shop
in the spotlight, "Under £10", and one row for each kind of thing that has at least five to show. "See all" at a row's end opens the rest.

- **The order changes each visit**: a new shuffle when the app opens, and after Home has been left for
  half an hour. Until then it stays put, so Back finds the same card in the same place. The shuffle leans
  a little towards things with good pictures that were listed lately. "Just listed" is never shuffled.
- **No shop takes over.** At most two things from one shop in a row (more in a row about that shop), and
  no product in more than two rows, not counting the rows about you. There is no "Popular" or "Best sellers": nobody publishes that.
- **It shows things as they come.** A row appears, below those already there, once it has enough. The
  last visit's listings (up to 300, for two weeks, kept on this TV) fill the rows at once. Each is
  checked with the marketplaces: until then its page says so and won't open a phone code, and one that
  has been taken down says "No longer listed". "Just listed" only ever shows what a relay sent this time.
- **Kinds of things** come from a small list of tags and title words, in the languages the shops use
  (`src/lib/market/curate.ts`). Tags that don't say what a thing is ("bitcoin", "italia") are ignored.
  Home leaves out things without a picture or a believable price.
- **Fit for a living room.** Home also leaves out anything adult, drugs and weapons, judged by the
  title, tags, description and details in six languages, and titles with swearing, prize draws, 18-rated
  games and the like (`src/lib/market/unfit.ts`). It would rather miss a harmless listing than show a
  doubtful one. A card whose newer version fails this says only "No longer shown here", in its place.
  Nobody looks at the pictures, though: one whose words are innocent still gets through.
  All of these are only left off Home. Search and the shop's own page still have them.
- **What Home asks for says nothing about you**, except which shops you saved and, signed in, which
  shops you follow on Nostr, as found from your follow list alone (see "Shops you follow on Nostr"). It reads the same
  listings, in an order drawn anew each visit, with the delivery options and shop names of all of them,
  and checks everything it kept from last time, shown or not. What you looked at, what is on screen and
  how far down you went change none of it. The other rows are laid out as for somebody with no history
  (signed in, except that the shops you follow come up more often), and take nothing from the rows about you. Those two, "Recently viewed" and "Suggested for you", are
  always there, after the first four others, at the same height, empty or not ("Things you look at will
  appear here."). So every other row, its pictures, and the point where more rows are read sit in the same
  place whatever you looked at. Drawing a row about you writes nothing and asks nothing of anyone.

## Suggested for you

Once you have shown interest in three things, Home gets a row of others like them, each saying why
("Because you looked at …"), with one or two that are simply different. If fewer than five are really
alike, the row stays empty, in its place.

- **What counts:** looking at something for three seconds or more (longer counts for more), opening its
  phone code. Signed in, with "Use who I follow on Nostr" on, shops you follow on Nostr count too
  (one listing each, at most ten shops). Shops saved on this TV by an older build count for nothing. Recent things count for more. Going straight back out counts for nothing.
- **It stays on this TV**, in the browser's IndexedDB (database `sofa-market`, key `looked-at`), with
  "Not interested": at most 200 of each, for 90 days. Not in localStorage, so however much was looked at,
  it never takes the room last time's shelf, the filters, saved shops or shop names need. (Only
  development builds ever kept it in localStorage; anything they left there is deleted unread.) Home never
  waits for it: it is read alongside, and "Recently viewed" fills its place when it comes. Suggestions are
  worked out only once it has been read (so a saved "off" is known) and only while Home is showing;
  leaving Home stops them. If IndexedDB doesn't answer within 1.5 s, what you look at is kept for that
  session only, and Settings says so. It says so too if a change made there couldn't be saved, until
  a later write (of anything) is: each writes the whole record as it is then, newest last. "Clear viewing history" says it is done only once IndexedDB and the
  model's helper both have it so.
- **Focus never goes into these rows by itself.** When a page opens, comes back, or loses the card it
  was on, focus goes to something everybody's Home has, never to a card about you: you reach these rows
  only by pressing towards them. So one OK does the same whatever was looked at. It is never published or sent anywhere, and has nothing to do with orders. Relays see which listings
  and shops this TV opens, as they must to answer, but nothing is asked of them because of what you looked
  at earlier. So "Recently viewed" has only what is among the listings Home reads for everybody: something
  older shows again once you open it.
- **Never remembered or suggested:** health, adult, drug, weapon and content-warning listings, judged by
  everything they say, the description included.
- **No pictures** in these two rows: each card shows the first letter of the shop's name instead. A
  picture comes from wherever the shop keeps it, often its own server, so loading one here could tell the
  shop what you looked at. Home loads the same pictures whatever you looked at.
- **Suggestions** are worked out from the newest 500 of the listings Home read for everybody, the same
  whatever was looked at; only what you looked at among those counts. Nothing else about you reaches
  the model.
- **You decide:** "Not interested" under each card, and in Settings (once what is kept has been read;
  until then both say "Loading…") "Suggestions: on/off" (off means nothing
  is recorded, and "Recently viewed" goes too) and "Clear viewing history". Clearing also deletes the
  listings kept for next time and everything the model worked out, and says so if that couldn't be done.
  Anything worked out from before the clear is thrown away. After an update from an earlier version,
  what that version kept (the listings for next time, and the model's file) is deleted before anything is asked.
- **How:** a small language model turns each listing's text into numbers, and alike numbers mean alike
  things, across languages. It is
  [paraphrase-multilingual-MiniLM-L12-v2](https://huggingface.co/sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2)
  (Apache-2.0, 118 MB). `scripts/serve.mjs` runs it on this computer's processor, never the graphics
  card, in a helper process at the lowest priority with two threads. The helper uses about 520 MB while it
  works, stops as soon as Home is left, and otherwise a few seconds after it is done. It makes no network
  connection: the model runtime's own reporting to Microsoft is switched off. Each listing is worked out once
  and kept in `~/.cache/sofa-market` (at most 12,000, about 5 MB), in the order of their ids, so the file
  doesn't show what was looked at.
- **To get the model:** `npm run model`, once. It fetches that exact version and checks each file's SHA-256.
  Nothing is downloaded later. Without it, or if it fails, there is no such row and the rest works as before.

The numbers that say how alike is alike enough (`SCALE` in `src/lib/suggest/rank.ts`) belong to this model.

## Delivers to UK

Home, categories, Search and Shops have two filters, remembered on this TV: **Delivers to UK** and
**Shop in the UK**. Change the country in Settings, or its starting value with `VITE_COUNTRY`.

"Delivers to UK" is a promise to you on the shop's behalf, so it comes only from what a shop has filled
in, never from what it writes. **Most listings don't say**, and that is never counted as a yes. "Include
shops that don't say" adds them, and each says "Delivery not stated". There is no distance filter,
because shops don't publish where exactly they are. The product page shows the listing's own words
about delivery for you to read, what delivery costs, and "Collect in person" with the town, when the
shop gives them.

The rule (`src/lib/market/places.ts`, with tests in `tests/wording.test.ts`):

- **Yes:** a shipping option whose list of countries includes the UK, or a download.
- **No:** the listing's options are all known, all list countries, and none of them is the UK. An option
  whose service is `pickup` is collected in person, and delivers nowhere.
- **Doesn't say:** everything else: no options, an option without countries (such as "Worldwide"), or an
  option that can't be found. What the description says, either way, doesn't count.
- **An option's name never counts**, only its countries and its service. "USA only" or "No UK delivery"
  listing the UK is the shop's mistake, and is taken at its word: the countries.
- **Shop in the UK** comes from the country an option is sent from, then the shop's own words about where
  it is (`wording.ts`). "Based in Paris; UK shipping available" is a shop in France, and "UK customers" or
  "Prices for UK" say nothing about where it is. One listing that says where its shop is speaks for the
  shop's other listings, too. That is learnt from every listing as a relay sends it, never from what is on
  screen, so a card can't change it. Only listings Home could show count: not tests, nor those with a
  content warning or unfit for Home. Only the verdict is kept, not the listing: a few bytes each, for up
  to 100 listings a shop (those that say nothing go first) and 300 shops, about 4 MiB at most.
- **Asking relays:** every list in every request (shops, listings, addresses) goes without repeats and in
  the order of its keys, cut to size only after that, and reading a cache never changes what it keeps.
  So what you looked at can't change what a relay is asked, or who is in it.

A listing that turns out not to fit, whenever its delivery options arrive, leaves the list, unless it has
the focus: then it stays and its label says why. Only what relays have sent on this visit counts: a listing
or option kept from an earlier day says nothing, for either filter, until it is sent again, and one that
every relay now answers without has been retired. When an option changes, the listings that have it
are judged again, and the shop's place with them, whether they are on screen or not.

## Follow and Favourite shops

**Follow** puts a shop in your public Nostr follow list (kind 3, NIP-02); **Unfollow** takes it out. It
is the one thing this app ever has your phone sign, and only when you press it and say yes. Ordering
stays locked: no order, address or payment path uses it (see "Ordering is switched off").

- **Signed in only.** Signed out, the button reads "Follow"; pressing it says "Sign in to follow shops"
  and opens the sign-in. Once the phone is paired (by QR, or a bunker:// link typed on the keyboard)
  and the sign-in's own work is done, that Follow carries on: the question, then the phone, as ever.
  If the account already follows the shop, it says "Already following <name>" (a press of Follow
  never turns into Unfollow). Given up, it goes too. An account signed in by an older build has no way
  to reach the phone: Follow says "Pair your phone again to follow shops from this TV" and opens the
  pairing, titled "Pair your phone again" (as the Account page's Pair again is).
- **Where.** Follow asks for your lists on the general relays that carry follow lists (the read
  relays, without the marketplaces' own, `relay.plebeian.market` and `relay.conduit.market`) and
  `purplepag.es` (which has most relay lists too); on every relay asked for them before, kept per
  account (`sofa-market:follow-relays:<pubkey>`, written before a relay is asked, so a refused change
  never asks fewer next time: this set only grows); and on every relay your relay lists (NIP-65, kind
  10002) name, whatever the marker: the one this TV keeps, and every one with your signature a relay
  sends in this read, newer or older (their relays asked in turn). Entries this TV won't use (`ws://`,
  a local or IP address, credentials) are skipped one by one; more than 100 relays in one change, and
  nothing is changed. Unlike Sofa Live, your phone's NIP-46 relays are asked only if your relay list
  names them. Each address is put in one normal form (as nostr-tools' pool writes it), and that same
  address is read, counted and sent to. The list is sent to the general relays and the write relays
  your relay list names, and only those whose answers to both questions finished in the last read
  before sending.
- **Asked first, in full.** Your relay list, then your follow list, from every one of those relays. A
  relay has answered only if it says it has sent everything (EOSE). **Every relay asked must answer
  both questions in full**: one not reached, or reached with no EOSE in time, is asked once more,
  waiting longer (12 seconds); one that closed the question (rate-limited), once more after a short
  pause. Still not: "Couldn't reach <relay>" or "The relay <relay> didn't answer", and nothing is
  changed. Anything a relay sent that couldn't be read (too big, a bad signature, cut off) refuses,
  naming it. Every list that arrives, from any attempt, counts. If this TV has had a newer list than
  they send (one an earlier build noted for the follows row, which kept no signed copy), nothing is
  changed: it is read again, and Follow works once that newer list is in hand. Then: "Follow <name>?" /
  "Unfollow <name>?", "This updates your public Nostr follow list. Your list: N people, last changed
  …". The first time it also says follow lists are public. Nothing is signed before you confirm. Only
  that one entry changes: everyone else, petnames, relay hints and the content stay as they were.
- **Skip when down, by choice.** When a relay that isn't one of this TV's, your signer's, or named by
  your newest relay list couldn't be reached or wants a log-in, the refusal says so ("Couldn't reach
  <relay>": "Nothing was changed. It isn't in your current relay list, so you can try again later or
  skip it when it can't be reached or read.") with **Close** and **Skip when down…**, which asks first
  ("Skip <relay> when it can't be reached or read?", and why that could drop people from your list).
  Confirmed, it is checked again under your account's follow lock (the same account, the relay still in
  no current list, no change under way: "A change to your follow list is in progress. Try again when
  it's done"), then kept with the newest relay list this TV had (`sofa-market:follow-skips-v2:<pubkey>`).
  Such a relay is still asked every time, and skipped only if it never connects (or wants a log-in) in
  that read; the question then says "Skipped <relay>: it couldn't be reached and you chose to skip
  it." A relay that connects must answer in full, as any must. A skip ends for good, at once, when
  anything finds it no longer holds: the relay configured, your signer's, or named by a relay list newer
  than the one it was chosen against (any `r` entry, whatever its marker or host), checked at every read,
  before each send, in Settings, whenever this TV's relays or a stored account change, and however a read
  or change ends. **Settings** lists, when there are any, the older relays checked for your follow list
  (**Skip when down…**) and those skipped when down (**Always wait for it**).
- **On the phone.** The change goes to your phone over NIP-46, with the session kept for that pairing
  (its own client key, the phone's key and relays: never a secret of yours). It is sent to your relays
  only if, right before each send, the same pairing is still signed in and nothing newer has turned
  up. A phone that doesn't answer marks the account "Phone not answering" on the Account page, with
  **Pair again**; the next signature clears it.
- **Safe across windows and accounts.** One change at a time per account (Web Locks: without them,
  there is no Follow). Switching account, adding one, or signing out stops a Follow under way, in
  every window, and waits for it. The newest list this TV knows, and its own changes not yet confirmed
  by a relay, are kept per account (`sofa-market:follow-known:<pubkey>`, and the relay list in
  `sofa-market:relays-known:<pubkey>`), so an unconfirmed change is never lost or undone by an older
  list. Signing out of an account drops both, unless they hold a change no relay has confirmed yet:
  then they stay, and signing in again sends it, or settles it. Every follow list the follows row reads
  is told to Follow as it arrives. **The clock: dated by the relays, not by this TV.** Before the
  question, before signing, and again just before sending (and for a change sent again too), the relays'
  time is taken: notes (kind 1) with a good signature from at least three people other than you, each
  dated within ten minutes of this TV's clock, and their median. Every configured relay is asked for up
  to 100 notes (once more, for older ones, if fewer than three people); unlike Sofa Live, nothing seen
  earlier in the session counts. Fewer than three: "Couldn't check this TV's clock against the
  relays". The new list is dated no later than the relays' time, and one second after the list it
  replaces if that is dated later (another device's clock ahead); more than ten minutes past the relays'
  time is refused ("Your follow list is dated ahead of this TV's clock"), and nothing is sent dated
  later than the relays' time allows. An unconfirmed change dated too far ahead isn't sent again, but is
  kept. At most eight changes wait for a relay at once; a list too big for the phone to sign is refused.

**Favourite shops** (signed in, with "Use who I follow on Nostr" on) are the shops you follow that
sell here, the most recently followed first. "Use who I follow on Nostr" off hides it and "New from
shops you follow", and Follow still works.

**Saved on this TV.** Older builds saved shops on this TV only (`sofa-market:favourite-shops`). Nothing
new is saved there, and nothing in it is ever published by itself. Signed in, any not yet followed
show in a small "Saved on this TV" part of Favourite shops, each with Follow. One goes from there
(and from this TV) only once a read in full shows it followed (Follow's, which every relay it needs
has answered) or a Follow of it is confirmed by a relay: never on a list as it arrives, which a later
relay may replace. **Forget these** clears them all. Signed out, they aren't shown.

## Shops you follow on Nostr

Signed in, Sofa Market reads whom you follow on Nostr, your contact list (kind 3, NIP-02), and uses the
shops among them. Reading it publishes and signs nothing; only Follow changes it (see "Follow and
Favourite shops"). Signed out, none of this happens.

- **Which list.** Your newest list that is really yours: its signature is checked here, whatever the
  relay says, and one that doesn't check out counts for nothing, even if it is newer. Of two from the
  same second, the one with the lower id counts (NIP-01). One dated more than ten minutes ahead isn't
  believed, whether a relay sent it or it was kept on this TV (while its clock was wrong, say). Only lower-case hex keys count, each once, and at most 2,000 of them (the newest on the list).
  A contact list may be far bigger than any other event (up to 20,000 entries or 2 MB, against 5,000
  and 256 KB); a bigger one isn't read at all.
- **Which of them are shops.** Those with a listing (kind 30402) that the app would show: test
  listings don't count. They are found by asking for the listings of everybody you follow, 150 to a
  question and one question at a time, once Home has shown its first cards (or after four seconds), so
  Home never waits behind them. Every relay's answer counts, a slow one's too (up to the usual five
  seconds), and only what was sent for these questions decides: nothing opened on this TV before does,
  not even a deletion learnt there (only the deletions read alongside these questions count). If a
  question's answer is full (300 listings), a busy shop may have crowded a quiet one out, so it is asked
  again without the shops already found, a few times at most.
  Nothing found that way is kept with the listings Home shows. It stops
  at once, between one question and the next, if you sign out or switch it off, in this window or
  another. One missed then, whose listing you come across later (opening its shop, say), shows in Shops
  from then on, but Home never asks about it until asking about the whole list finds it too. The two
  are kept apart, so however many you come across, none of those found is pushed out. A list kept by an
  earlier version of the app, which didn't keep them apart, counts all its shops as only come across,
  and is read again at once.
- **Shops** has a "Shops you follow" group first, each once, marked "Followed on Nostr". "More shops"
  follows. A shop that moves into the first group
  while you are on it keeps the focus.
- **Home** has a row "New from shops you follow": their listings, newest first, each once, always
  Home's first row, above "Just listed", with one listing or more. While it may still come (the list
  being read for the first time, or those shops' listings), its place at the top is kept as blank cards
  that can't be focused, so it arrives in place: for eight seconds at most (a big list can take longer),
  then the place goes and the row comes up there when it can. If it turns out empty, the place goes. When that place opens or closes above
  the card in focus, the page scrolls with it, so the focused row stays where it is. A newer list changes who is in it, and its "See all", at once, and asks for
  the listings of those you follow now, even if the row was still being read for the ones before; if
  nothing on it is from a shop you still follow, it comes back with theirs as they arrive. If you follow
  no shop any more, the row goes. Signing out or switching it off reloads the page (see "What signing out
  clears"). In the shuffled rows, their listings come up about twice as often, though still
  at most two from one shop in a row. The same rules leave things off Home as for any other shop:
  adult, drugs, weapons, tests, no picture, and so on.
- **Search** shows the same results, with those from shops you follow first, also those that come from
  a slower relay: such a one joins the end of that first group and the cards after it move along one.
  The card you are on keeps the focus. Signed out (in any window), the page reloads.
- **Suggestions** count the shops you follow (see "Suggested for you"). Health,
  adult, drug and weapon listings are never used or suggested, whoever sells them.

**What it tells others.** Reading the list sends your public key to the relays listings are read from
and `purplepag.es` (the same ones already asked for your own profile; `purplepag.es` is waited for, as
it has most lists). Then the listings relays are asked for the listings of the people you follow, 150
to a question, which names every one of them, and with each question goes one for those same people's
deletions (kind 5). The names and pictures (kind 0) of the shops among them are asked for when they
show (in Shops, or on Home), from the relays listings are read from and `purplepag.es`, like any
shop's. A follow list is public on Nostr anyway, but these questions tie it to this TV's internet
address. Home's other rows then lean towards the shops you follow, so which pictures it loads depends
on that too.

**What is kept.** The list is kept in this TV's storage (`sofa-market:follows`): whose it is, its id and
date, who is on it, and which of them sell here (those found, and those only come across, apart). It
shows at once next time and is read again once it is six hours old (at start, or when Home opens), not
sooner than five minutes after a read nobody answered; also once the TV's clock has been put right
since it was read, and then one dated more than ten minutes ahead goes, even if no relay answers. If
this TV's storage won't keep it (you are signed in for this session only), it is used for the session
all the same, read again only as a kept one would be, and not written to storage later either; such a
window still follows a sign-in or sign-out made in another window once storage works again. A relay that only has an older list never replaces a newer one
kept. Before anything is asked on its strength, whose list it is is noted in this TV's storage
(`sofa-market:follow-owner`).

**What signing out clears.** Signing out (in any window), switching "Use who I follow on Nostr" off,
another account signing in, or your list going (no list on any relay any more), clears all of this from
this TV's storage, whether or not the window you do it in ever read the list:

- the list itself (`sofa-market:follows`) and the note of whose it was (`sofa-market:follow-owner`);
- the listings Home kept for next time (`sofa-market:last-visit`), as some were read only for the
  shops you follow;
- every shop's name and picture kept on this TV (`sofa-market:shop-faces`), not only those of the shops
  you followed: they are looked up again as shops show;
- what the suggestions server worked out from the listings: it is asked to forget all of it
  (`/api/vectors/forget`, the same as "Clear viewing history" asks for). The follows epoch
  (`sofa-market:follows-epoch`, a number that only grows) goes with that, and with every listing sent
  to be worked out: the server refuses any sent under an epoch older than its last forget's, as from a
  window that hasn't heard of the sign-out yet. Until the server says it has forgotten, for that epoch
  or a later one, the forget is owed (`sofa-market:vector-forget-pending` holds the epoch): it is asked
  again at every start, and every minute, and nothing else is sent to it first. A forget for an older
  epoch never pays a newer one. Home's suggestions say the epoch as they began, before waiting for
  anything (whether the server can suggest, or a forget owed), so a sign-out meanwhile, anywhere, has
  everything they then send refused. An epoch storage couldn't keep reads as the clock, never as 0, so
  it is never older than a forget the server has had. If storage has no room even for the forget owed,
  the reload waits for the server to say it has forgotten, for up to 3 seconds (meanwhile the page shows
  and asks nothing new); if it doesn't, the page after says so. The debt is handed on from page to page
  in the tab's session storage (`sofa-market:forget-owed`) until the server has it, asked for every
  minute; a forget not answered in 10 seconds is given up on until the next try.

Signing out removes who is signed in first, and switching off removes the switch first (see Settings,
below), so the page going at any point never leaves you signed in, or switched on. Then the page reloads, in this window and every other open one (they hear of
it through a change to `sofa-market:follows-epoch`, or to who is signed in, or to the setting): every
listing, name and delivery option held in memory, every question still under way, and everything on
screen goes with it. The page after says "Signed out", or, switched off in Settings, opens Settings
again. Your viewing history, saved shops, cart and orders are not touched.

The listings kept for next time and the shops' names and pictures are kept stamped with whose follows
were in use when they were written, in the same write (kept signed out, or switched off, they aren't
stamped). Any stamped for somebody other than who is signed in now, with follows on, goes when it is
read, and at every start: so does one written by another window that hadn't heard of a sign-out yet.

The storage is cleared in an order that survives the page going at any point: a note that it has begun
(`sofa-market:purge-pending`) is written first, and it and the note of whose the list was are removed
last. At every start, before anything is shown or asked, a clearing that didn't finish is finished, and
so is one that never began (a window closed, or crashed, after the list was used): unless the note
names whoever is signed in now, with "Use who I follow on Nostr" on, everything above goes. Signed out,
no list is kept at all, and one dated more than ten minutes ahead is never kept either.

**Settings → "Use who I follow on Nostr"** is on by default once you sign in. Off forgets the list at once
and asks nothing. It is on while `sofa-market:follows-on` holds the key signed in, so switching it off
only removes something, which works even when the TV's storage is full. It is each account's own:
signing in, anew, switches it on, whatever anybody chose before. Somebody signed in already when this
build first runs keeps what an older build remembered for the whole TV (`sofa-market:use-follows`):
that is carried over to them once, and then removed, as it is when the last account signs out.
`sofa-market:follows-seen` notes that this has been done (every sign-in, and switching off, writes it
as well; switching off writes it again once the clearing has freed room). Signing out removes
`sofa-market:follows-on` with who was signed in.

A reload (after a sign-out, a switch, or follows switched off) is done a moment after it is asked for,
in the next task: closing dialogs, or changing tab, steps back in history in the same task, and that
step would otherwise cancel it.

## Test listings are left out

Developers try out their marketplaces on the same relays that real shops use: in December 2026 about
half of the shops with live listings were somebody's automated tests. Home, Shops, Categories and
Search leave those out, by one rule (`src/lib/market/testing.ts`). Hiding a real shop is worse than
letting a test through, so a listing is hidden only if:

- it carries a marker nobody puts on real goods ("[TEST] …", a `["test", "true"]` tag), or a name
  only a program or a placeholder has ("Test Widget 1782990995463", "Test product"); or
- its title starts or ends with "test" **and** there is a second sign, such as a `test` hashtag,
  "do not buy", a price of a few sats, or a description that says it's a test listing.

A word like "test", "demo" or "synthetic" alone never hides anything, so a "PCB test fixture kit"
shows, and so do some tests. Home, which has thousands to choose from, also skips titles that start or
end with "test". A shop's own page shows everything it has.

## Shop names

Names and pictures come from each seller's Nostr profile. The app asks the marketplaces' relays and
`purplepag.es`, a public directory of profiles, which has far more of them. The last known ones are
kept in this TV's browser storage (`sofa-market:shop-faces`, up to 800 shops). A shop that has no name
shows as "Shop npub1…", from its public key.

A seller chooses their own name and picture, so one shop can look like another. The product page and
the phone code therefore also show a piece of the seller's public key, which can't be copied, and
"Followed on Nostr" if the signed-in account follows that exact key.

## Reviews

A listing's page ends with what buyers have said about it:

- reviews, kind 31555 as in the Gamma Markets spec (section 5);
- comments, kind 1111 (NIP-22), whose root (`A`) is the listing.

At the top is a summary, for example "Score 72% · 5 thumbs up, 1 thumbs down · 6 reviews", with the
average of each category reviewers rated, such as value and quality. The score is Gamma's (section
5): each review's thumb counts for half, and the average of its categories for the other half (with
no categories, the thumb is all of it). The thumbs are counted separately: 0.5 or more is up. Scores
are rounded once, to a whole percentage, halves up.

Below the summary are the newest reviews, each with who wrote it, when, and what they said. "Show
all" shows the rest, and focus moves to the first review it brought in, so Down carries on from
there. Down scrolls through them like any text.

A shop's page has the same section, made from the reviews of its listings, each saying which listing
it is about. Its score also sits beside the listing count. If "Try again" brings a different set of
listings, their reviews are asked for again, and an answer about the old set is ignored. If it brings
none, there is no score; if it fails and the listings shown stay, so does their score.

Everything in a review comes from a stranger, so:

- **It must be for exactly this listing.** Its `d` must be `a:30402:<shop>:<listing>`, and it needs
  a rating labelled exactly `thumb`, from 0 to 1. Category ratings must also be from 0 to 1, with
  short one-word names, six at most.
- **A comment must have exactly one root.** One `A` tag, this listing, and one `K` tag, `30402`.
- **One review per person per listing:** the newest of everything received, chosen before the list
  is cut to length.
- **Limits.** Text is plain and capped at 1,000 characters. At most 200 reviews and 50 comments are
  shown, none dated more than a minute ahead. Each relay may send at most 300 events for a page's
  reviews (100 for comments), rejected ones counting too: past that, that relay alone is cut off.
  One over 64,000 characters is counted and then dropped, never kept.
  At most 1,500 (500) are read from all of them together. If the answer was cut short (a relay cut
  off, that total reached, or no relay finishing), for reviews or for comments, the section says
  "Some relays didn't answer: there may be more." A slow relay left behind as usual doesn't count. A shop's
  reviews come from its first 60 listings, in one request.
- **Pictures and names** come from reviewers' profiles, asked for by each page and kept nowhere:
  not on this TV, and not with shops' names. Pictures follow the same rules as shop pictures, and
  are shown small and loaded only when on screen. Authors the curator has muted are left out.
- **Nothing about you is asked for.** Each request names only the listings, and the profile request
  names every reviewer on the page. So the requests are the same whatever this TV has looked at
  before, and so are the requests of every later page.
- **Nothing is posted.** The TV never writes a review or a comment.

If no relay answers about reviews, or about comments, the section says which, quietly, and still
shows the other. If none were found, it says "No reviews yet."

## Your account

The foot of the menu says who is signed in: your Nostr display name (else your name, else a short
npub) and your picture, or your initial if there is none or it won't load. Signed out, it says "Sign
in", and OK there opens the same phone pairing as Settings. You sign in only with a NIP-46 remote
signer on your phone. OK on your name opens the Account page, which shows:

- your name, npub, nip05 and about;
- a QR code of `nostr:npub…` to open your profile on your phone;
- "Sign out of <name>", which asks first;
- with ordering off, **Accounts on this TV**: every account signed in here, with its picture and name,
  the active one tagged "Signed in", then **Add account**.

**Several accounts (ordering off).** Up to 4 accounts can be signed in on one TV, one of them active.
OK on another account switches to it at once, with no phone needed. Add account runs the same phone
pairing and makes the new account the active one; with 4 already, it says so and offers to sign out of
one first (nothing is dropped silently). "Sign out" beside an account asks first, then forgets only that
account. Signing out of the active one switches to the most recently used of the rest, or signs out
if none is left. Pairing again with an account already listed switches to it.

A switch is a sign-out and a sign-in without forgetting the account left: who is active
(`sofa-market:identity`, still the one truth for every window) and the list are written first, then,
exactly as for a sign-out, everything read for anybody's follows is cleared (see "What signing out
clears", the suggestions server's forget and its new epoch included), every dialog closes, and the page
reloads, in this window and every other (they hear of the new `sofa-market:identity`). The page after
says "Now signed in as <name>". "Use who I follow on Nostr" is each account's own: it is kept for each
in the list as it was left, and a newly added account starts with it on. Another window that adds an
account, or signs out of one that isn't active, only changes the list shown here.

With ordering off, the only thing ever signed is a Follow or Unfollow: each account keeps the session
of the pairing that signed it in, for that. If its phone doesn't answer, the account is tagged "Phone
not answering", with **Pair again**; pairing again as the same account replaces the session ("Paired
again"). An account signed in by an older build has no session, and pairs again when Follow is first
pressed. With ordering on (a developer's build) there is one phone session, as before, and no list. When
the phone doesn't answer a request there, the message is "Your phone didn’t answer. If you removed Sofa
from your signer, pair again."

Settings links to the same page. Only your own profile (kind 0) is asked for here (your follow list is
asked for separately, unless switched off: see "Shops you follow on Nostr"), from the relays the
app already reads, at most once a session per account (the last 16 profile lookups are remembered), whatever
the answer (a profile, none, or no relay answering; then whatever was shown stays shown). It is kept on this TV (`sofa-market:accounts`, up to 4 keys, with "no profile" kept as
just that), so it shows at once next time. The accounts signed in on this TV are listed in
`sofa-market:paired`: each account's public key, when it was last the active one, and its follows switch,
nothing more (no secret, nothing of the phone's); it is emptied when the last one signs out. The picture follows the same rules as every other picture:
public https addresses only. Your phone's signer is never asked to sign anything here. With ordering
switched off, signing in asks only for your public key, the connection to the phone is closed once
it arrives, and the TV keeps nothing from the phone but that key.

## Voice search: Sofa listens, not this page

The page never uses the microphone, asks for permission or sends audio anywhere. The Speak
button asks this app's own small server (`scripts/serve.mjs`), which asks Sofa over its control
socket (`$XDG_RUNTIME_DIR/sofa-launcher/control.sock`). Sofa shows that it is listening, turns
the speech into words on the TV, and sends back only the words. Back cancels, which makes Sofa
stop listening.

- The request to Sofa is fixed (`{"v":1,"cmd":"dictate","appId":"sofa-market"}`). Nothing from
  the page is passed on.
- Only our own page can ask: loopback only, exact `Host` and `Origin`, and a custom header, one
  request at a time. So another web page open on the TV can't switch on the microphone.
- Other people with their own account on the same PC aren't kept out: any program on it can reach
  a loopback address and send the same headers. That is fine for a TV PC with one account.
- The button shows only when Sofa's socket is there. If the TV is locked, Sofa is busy or it is
  too old to dictate, a short message says so and the keyboard still works.

## Brand

Sofa Market is a KnowAll AI app, in KnowAll's colours: charcoal surfaces (`#0f1216`, panels
`#1a2027` / `#232b34` / `#2d3641`), lime `#9dfe0a` with ink `#0d1013` text, and Mulish
type, bundled from `@fontsource/mulish` (no font CDN). **Lime means "you are here":** it is used
only for the focused item and the logo. A focused card has one 4px outline on its edge; a focused
button, menu item or key is solid lime. There are no glows, rings or hairline borders, and surfaces
are told apart by shade. The tokens and both focus rules are in `src/app.css`. Warnings are
amber. The app has its own mark (a shopping bag
with a sofa cut out of it). KnowAll appears only as the "by" credit, in the menu and in Settings.

- `assets/brand/logo.svg`: the app logo, also the favicon. `logo-512.png` is the same at 512 px.
- `assets/brand/tile.png`: a 1280x800 tile for Sofa.
- `assets/brand/knowall-*.png`: the KnowAll AI logo, recoloured for dark backgrounds.

`npm run brand` (`scripts/brand-assets.sh`, needs `rsvg-convert` and ImageMagick) rebuilds the two
PNGs from `logo.svg`.

## Setup (development)

```sh
npm install
npm run dev          # http://127.0.0.1:5174 (loopback only)
npm run check        # svelte-check + vitest + build
npm run check:relays # optional, read-only: parse real listings from the marketplaces' relays
```

Settings are optional, in `.env` (see `.env.example`): relays, an optional curator pubkey for
"Featured", the country, and the fiat currency (default GBP, or `off`).

Tests use fakes only. `tests/setup.ts` makes every `fetch` and `WebSocket` throw, so no test
can reach a relay, a wallet server or a price API.

## Run it on the TV

1. Copy the repo to the TV PC (for example `~/GitHub/sofa-market`), then build it:
   ```sh
   npm install && npm run build && node scripts/check-build.ts
   npm run model   # optional, once (127 MB): for "Suggested for you"
   ```
   Building and the build check need Node 22.18+ or 24 (Node runs `check-build.ts` directly, which
   older Node can't). The TV uses Node 22.
2. Serve `dist/` on loopback with the systemd user unit. It runs `scripts/serve.mjs`, a tiny
   server (Node 20.19+), which also passes voice searches to Sofa and compares listings for suggestions. It sends `index.html` with `no-cache`, so a
   rebuild shows on the next load instead of a stale page pointing at deleted files:
   ```sh
   mkdir -p ~/.config/systemd/user
   cp deploy/sofa-market.service ~/.config/systemd/user/   # adjust the paths if needed
   systemctl --user daemon-reload
   systemctl --user enable --now sofa-market.service       # start now and at login
   curl -I http://127.0.0.1:8742/                          # should say 200 OK
   ```
   If `node` comes from fnm or nvm, systemd won't find it: put the full path from
   `command -v node` in `ExecStart`. `npm run serve` runs the same server by hand.
   (`npm run preview` is Vite's own server: it skips the ordering guard, so never use it on the TV.)
3. Add a tile to Sofa's `config.toml`:
   ```toml
   [[apps]]
   id = "sofa-market"   # voice search tells Sofa it is this app
   name = "Market"
   type = "web"
   url = "http://127.0.0.1:8742/"
   # Sofa's search (and the voice assistant) appends the encoded text: /?q=bitcoin%20mug
   searchUrl = "http://127.0.0.1:8742/?q="
   # The page does its own arrow-key navigation, so leave Sofa's remote helper off.
   remoteNavigation = false
   ```
   The remote's Back goes back one screen, or closes a dialog. On the home screen it returns
   to Sofa.

Existing installs must re-copy `deploy/sofa-market.service` (then `systemctl --user daemon-reload`) to pick up `RestartPreventExitStatus=78`, so a refused build isn't restarted in a loop.

After a rebuild (`npm run build && node scripts/check-build.ts`), a running service picks up the new `dist/` with no restart needed; it checks the ordering marker on every page, and answers 503 for a build that may order. If `scripts/`
changed, restart it: `systemctl --user restart sofa-market.service`. If the service refused to start (exit 78), it stays
stopped after the rebuild: start it again with the same command.

## Safety

- **Ordering is switched off.** The code that sends events refuses to run (`Dispatcher` and
  `publishToRelays` both check), and the cart, checkout and orders screens aren't in the built app.
  `tests/ordering.test.ts` covers this. You can sign in with your phone, but only so the menu can show
  your name and picture, and so the shops you follow can be read from the relays. The phone is asked
  for your public key and nothing else: no signing, no
  encryption. The connection is closed as soon as the key arrives, and only the key is kept (no
  client secret). A sign-in that answers after you cancel is ignored.
- **No keys and no wallet on the TV.**
- **Strangers' addresses.** Pictures are loaded only over https from public names, never from an IP
  address or a home-network name. A Content-Security-Policy lets only the app's own scripts run.
  **Known limit:** only the name is checked. A public name whose DNS record, or a redirect, points
  into your home network would still be requested (as a picture, with no cookies or page access).
- **Limits.** How big a listing can be, how many pictures and details are read from it, how much one
  relay may send for one question, and how much is kept in memory are all capped.
- **Relay reads are short subscriptions** that close when the relays have answered or on timeout.

## Ordering is switched off

An independent review found that a live order could be published and then be impossible to pay, or
be paid without the shop being able to match it. So ordering is locked until that is fixed and
tested with real shops. There is no setting for it. A developer with test shops and a wallet of
their own can build it in with `SOFA_MARKET_ORDERING=developer-testing-only npm run build`. Even
then it only practises: nothing in the interface switches real sending on yet. One exception: if its storage
already holds a live order, such a build goes on sending what that order still owes.

Every build says which it is in a `<meta name="sofa-market-ordering">` tag in `index.html`. `npm run check`
ends with `scripts/check-build.ts`, which fails if that tag isn't `off`, if any of the nine ordering-only strings it lists
(`ORDERING_ONLY`, such as "Place order" and "Add to cart") is in `dist/`, or if the real app isn't there; it also fails unless `FOLLOWING` (`src/lib/features.ts`) is true and Follow's own strings (`FOLLOW_MARKERS`) are in the app; and `npm run serve` refuses to serve a `dist/` that
isn't marked `off`, on every page and not only at startup (a developer testing ordering can pass
`--allow-ordering-build`). A refused start exits with status 78, which the systemd unit won't retry.

The rest of this section describes that code. It does little and refuses a lot, on purpose.

### What would have to change for the first real order

None of this is done, and each step needs Ben's go-ahead:

1. **Build with ordering on:** `SOFA_MARKET_ORDERING=developer-testing-only npm run build`, on a developer's
   machine. The default build stays locked.
2. **Add a way to go live.** The app always starts in dry run, and no button calls
   `app.setMode('live', true)`. A control with a confirmation would have to be written and reviewed.
3. **A test shop of our own** that lists its inbox relays (kind 10050) and runs software that reads Gamma
   messages (kinds 14, 16 and 17), with one cheap listing: in sats, a stated `type`, stock, and a shipping
   option with `title`, `price`, `country` and `service` and no limits. A digital listing needs no shipping.
4. **A buyer's Nostr key** with an inbox list (kind 10050) of its own, on relays that take gift wraps.
5. **A phone signer** (NIP-46) that allows `nip44_encrypt`, `nip44_decrypt` and `sign_event:13`, plus
   `sign_event:22242` if the buyer's inbox relay asks for a login.
6. **A Lightning wallet** on the phone that shows the proof (preimage) of a payment, and a small amount.
7. **Somebody at the shop's end** to check that the order opened there, the invoice was paid into the right
   wallet, and the receipt arrived.

### One order format, straight to the shop

An order goes **from the TV to the shop's own key**, as the
[Gamma Markets spec](https://github.com/GammaMarkets/market-spec) (an extension of NIP-99) says. No
marketplace takes part. Every kind 30402 listing is treated the same, whichever site made it.

| Message | Who sends it | Kind and `type` | What's in it |
|---|---|---|---|
| Order | buyer | 16, `1` | order number, amount in sats, items, shipping option, address, email, phone |
| Payment request | shop (or buyer, for `lud16`) | 16, `2` | order number, amount, Lightning invoice, optional expiry |
| Status | shop; buyer only to cancel | 16, `3` | order number, `pending` / `confirmed` / `processing` / `completed` / `cancelled` |
| Shipping | shop | 16, `4` | order number, `processing` / `shipped` / `delivered` / `exception`, tracking |
| Note | either | 14 | order number, plain text |
| Receipt | buyer | 17 | order number, amount, the invoice and its proof (never without the proof) |

Each one is an unsigned message, sealed by your phone (kind 13) and put in a gift wrap (kind 1059)
that only the shop can open. A second copy is wrapped to you. The code refuses to send anything but a
gift wrap for an order.

**What counts as an answer.** Only a message sealed by that shop, naming this order, in the spec's
format and in date. One that is older than what was already acted on changes nothing, also after a
restart. Seals with tags, and messages that are signed, are refused as NIP-59 says.

**Where it goes.** To the relays in the shop's kind 10050 list (NIP-17), and your own copy to those in yours. If the shop
has no list, or the list can't be read, there is no order and the screen says which of the two it was.
Answers are read from your own kind 10050 relays, so you need a list too; this app never makes one for
you. All of them have to be readable from this TV (`wss://`, on a public name, six at most), or there is no order
and the screen names the one that isn't. The marketplaces' relays are used for reading listings. They carry an order, sealed, only if
the shop lists them, or your copy of it if you do. When a relay accepts a message, the screen says just that: it doesn't mean
the shop has read it.

One relay's acceptance is enough for a message to count as delivered, and that has a limit. If the shop's relays take
turns being reachable, an order and its replacement can both land on relay A while the cancellation of the first lands
only on relay B: a shop that reads only A can still see two orders to act on. This TV can't tell, so it is a reason for
shops to read all the relays they list.

Your own copy of each message goes to your own inbox relays on its own, not held up by a message for the shop that is
stuck. A receipt, an "I've paid", a correction or a cancellation is signed one wrap at a time and each is saved as soon
as it is signed: if the phone stops before your copy, only your copy is asked for next time. The shop's wrap still
goes meanwhile, and your copy stays owed until it is signed, whatever happens to the shop's. It is made again from
what the order already keeps, with the time the message was first written, so it is the very same message the shop
got (the same inner event id). Only ids are kept for it, never the message itself; a receipt's proof of payment is
kept until your copy of the receipt is made.

**Who can see what.** The order and your delivery details are private between you and the shop. Relays
and the payment provider still see some facts:

| Who | What they can see |
|---|---|
| The shop | The order, your delivery details and your public key |
| The shop's inbox relays | That the shop received a message, when it arrived, roughly how big it was, and this TV's internet address |
| Your own inbox relays | The same about you, and that you read your inbox |
| The relays listings and profiles are read from | Which listings and shop this TV looked up and, asked separately, your public key (to find your inbox list, and your follow list) and, signed in, the people you follow (their listings, deletions, and the names of those who sell) |
| The shop's payment provider | The amount, when it's paid and this TV's internet address, if the shop is paid through a Lightning address. With `lud16` the TV asks it for its limits **before the order is sent**, and later for the invoice and whether it's paid. A shop's own payment request can name such an address too |
| Whoever hosts a listing's pictures | That this TV loaded them |
| Your signer's relay | That the TV and your phone are talking |

A relay that is on both lists, or two that compare notes, could guess from the address and the timing
that you and the shop are in touch. Your phone's signer sees everything it seals or opens for you.

**A marketplace's website** is offered at checkout only when the shop can't take a direct order (no inbox
list, no delivery this TV can price, or ecash only). The button says that you leave for that website, or
"Buy on your phone" if the listing doesn't say which one it came from.

### Paying

The shop chooses, with `payment_preference` in its profile:

- **`manual`, or nothing set:** the order is sent, and the TV waits for the shop's own payment request.
  It never fetches an invoice by itself.
- **`manual`, with a recommended app** (kinds 31989 and 31990): the spec says the buyer must be sent to
  that app. This comes before every other check. The TV shows the app's own link as a QR code and sends
  no order.
- **`lud16`:** the spec lets the buyer pay the shop's Lightning address directly. Many shops' software
  can't read these orders yet, so the TV first waits for any answer from the shop. `LUD16_PAYMENT` in
  `src/lib/market/preferences.ts` is the one setting for this. If the shop stays silent you can keep
  waiting or cancel. The invoice shows only once one of the shop's inbox relays has the message that goes with it.
- **`ecash`:** not supported yet, and the screen says so.

A payment request counts only if its seal is the shop's, it names this order, and the invoice is for the
amount it says. If that isn't the amount you agreed to last, both are shown and you decide. If you say no, the
order waits for a newer request from the shop: it never goes back to the old price, or to the shop's Lightning
address. Every invoice is checked for its checksum, signature, mainnet, amount and expiry, and
has to fit in a QR code.

**Who gets the money.** The screen names the payment provider, or the Lightning node that signed the
invoice. The TV can check that the shop chose that address. It can't prove that the provider passes the
money on to the shop.

**You pay from your phone**, by scanning the QR code. Four things are kept apart, on screen and in storage:

- **Proven:** the TV has the payment's proof (its preimage), from the provider (LUD-21 `verify`) or typed in
  from your wallet, and it fits that invoice. Only then is a receipt sent. One that can't be delivered stays
  pending, is kept across restarts, and is tried again.
- **The provider says it's paid,** without proof.
- **You say you've paid.** The shop gets that as a plain message, not as a receipt.
- **The shop says it's paid** (`confirmed`). `processing` and `completed` are shown as the shop's progress:
  they say nothing about a payment.

"Paid" appears only when what is proven equals the agreed total. Otherwise the screen shows what was paid and
what was agreed, shows no more invoices for that order, and can ask the shop to put it right.

**One open order at a time.** An order is open from placing until it is cancelled, the shop says it is completed,
or you say "I've received it" (there once the shop says it has sent it; your word, kept on this TV, sent nowhere).
While one is open, checkout says "Finish your current order first" and offers to open it, and the order code refuses
another, also one placed at the same moment with another shop. Practice orders aren't held back. An open order that
can't be cancelled any more, such as a paid one, can be closed with "Close this order on this TV", after a
confirmation: it only stops waiting here and tells the shop nothing. It then shows "Closed on this TV".

Cancelled, completed, received and closed on this TV are for good. What the shop says later is still shown at the
next check, but it never changes where the order is: no new terms, no invoice, no code, no Cancel, and it doesn't
count as open again (a "completed" stays so, even if a later status says otherwise). Messages are taken in one by
one, oldest first, so terms that come after a "completed" in the same reading are only shown. If the shop cancels
after the order finished here, the status says so beside it ("Received · shop now says: cancelled"), and the page
shows the shop's latest word.

A finished order sends the shop only what it still owes it: a receipt with its proof, a correction of an "I've paid"
the shop may have, and the buyer's own cancellation. Everything else still queued for the shop is retired on finishing
(cancellation included) and never sent: the order itself, an invoice, an "I've paid", a request for a new invoice, any
other message. A message "may have reached the shop" once it was tried at a relay that didn't answer clearly (no answer
in time, a cut line); a clear no from every relay means it didn't. That is kept as evidence only: a retired "I've paid"
that may have got there can still be corrected, and the buyer's own copy of a retired message still goes when the
shop's may have got there. A cancellation is sent only if the order itself may have reached the shop; otherwise it is
just closed here ("The order never reached the shop"). Cancelling saves the cancellation and retires what it makes
stale before anything is sent, then sends what is owed in order: a receipt or a correction, then the cancellation.
An owed notice (cancellation, correction, receipt with its proof) never waits behind a message no relay takes. Until
a shop has had the cancellation of the last order, no new order goes to that shop. Only a relay's own NIP-01 answer
("blocked:", "duplicate:" and the like) counts as a clear answer, also after a login. Right before each message goes, the TV checks again that the
order is the signed-in buyer's, and holds a finished order to the same rule. Its page offers no payment actions and no
"Message the shop", only "I didn't pay it" while an "I've paid" that may have reached the shop stands uncorrected; a
proof of payment can still be entered. It says to use a Nostr app to write to the shop.

So only the one open order is ever paid: "Show code to pay" reads nothing for a finished one, and what a reveal
reads about other orders is taken in at the next check. A stored end time that isn't a positive whole number is
dropped when the orders are loaded, and never written back.

**One invoice at a time.** Once an invoice exists for an order, no other is shown for it until the first is done
with: proven paid, or you say it wasn't, which is only possible after the invoice itself has run out. Time
alone never ends that. The TV asks the provider until a day after it ran out, and stopping changes nothing.
Every invoice stays with its order, and one that was used before, for any order, is refused. This keeps a second
code off this screen. It can't stop a wallet from paying a code it has already scanned.

**An invoice belongs to the request it came with.** A newer payment request replaces it, also one for the same
amount, as the shop may want it paid elsewhere now, and also if that request runs out before it is taken in. Only a
request that names the very same invoice again leaves it. The old invoice is kept only to be settled, and still has
to be done with before the new one shows.

**Read, then show, then hide.** There is no code on the order's page until you press "Show code to pay". That
reads your whole inbox and takes in everything the shop said, while nothing else can change the order. Only if
the order still waits for that payment then is the code shown. From the moment you press, every relay of your
inbox is listened to, over a connection of its own (the phone isn't needed for that): if anything comes in before the
code would show, other than this TV's own copies, there is no code and the screen says "Try again", even if it has
been read meanwhile. The listening and the reading use one and the same list of relays, the one read when you
pressed; if it names a relay this TV can't use, there is no code. If the invoice has a provider that can be
asked, it is asked last, just before the code shows. Leaving the page stops all of this. The 90 seconds count
from the start of the reading, so a slow phone leaves less, on a timer that setting the TV's clock can't move; the
code also goes when the invoice runs out, if that is sooner. The seconds count down, then the code hides and the
button comes back. "Check for an answer" hides it at once, whatever it finds. Nothing is read by itself while it is
showing, and the screen says so: if the shop cancels meanwhile, this TV can't take the code back. A cancellation,
or a newer payment request, that was still good when the phone had opened it counts, even if it runs out before it
is taken in; one that had already run out by then counts for nothing. Messages that have run out leave the
screen when they do. The reveal takes in only its own order's news; what it read about your other orders is
taken in at the next ordinary check.
Reading completely means a full answer from **every** relay on your list, with no message left unopened. An invoice
is also only fetched after such a reading. A cancellation counts even when the rest couldn't be read. The screen
says which relay didn't answer. Watching for the payment (asking the provider, entering a proof) goes on as
before, and never shows a code by itself. A relay that ends a page with messages all from
the same second counts as not read to the end, as this TV can't know how many more that second holds.
If that relay is gone for good, take it off your message relays in your Nostr app: until then no code shows.
The newest inbox list this TV has seen is kept, also through a restart, and only a newer list takes a relay off
it: an older one that a relay still has, or none at all, changes nothing. Of two from the same second, the one with
the lower id counts. A newer list is saved as soon as it is seen, also one naming a relay this TV can't read. If the
TV can't save it, no code shows until it can.

**Known issues:**
- Don't change your inbox relays while an order is open; the TV uses the list it read when you pressed Show code.
- A cancellation the shop sends seconds before the code shows, or while it shows, can still reach your relays too
  late for this TV to hear it before you scan.
- If the TV can't save a newer inbox list and is then restarted, an older list from a relay that hasn't heard of the
  newer one counts again.
- A relay that returns exactly one message on the last page, when that page's second holds more, isn't noticed as
  cut short.
- An older invoice that isn't done with yet holds up the newer one until it runs out and you say whether you paid it,
  even if its code was never shown.

**Known limit:** anybody who knows your public key can put a message in your inbox that your phone can't open. It
might be a cancellation, so no code shows for as long as it is there. The screen says that your phone wouldn't open
some messages.

If your inbox relay wants a login, your phone is asked once per connection: one for reading and one for listening.
They stay open until you leave the page. If one is lost, the next press logs in again.

**After a cancellation**, by you or the shop, the order and any unsent invoice message aren't sent any more. An
invoice that was shown is still watched, a receipt that is owed is still sent, and so are your own copies.

### What else it does

- **Fresh at checkout.** The listing, stock, shipping option and exchange rate are read again, when checkout opens
  and when you place the order. Every marketplace's relay has to answer about the listing and the delivery price,
  and about deletions of the delivery options, by address and by event,
  or there is no order: the one that is silent may be the only one that knows of a change. An
  exchange rate older than ten minutes is refused, and so is a shipping option that doesn't clearly cover the
  country. If a delivery option or its collection runs out while your phone is asked, the order isn't saved or sent.
- **What you confirmed is what is sent.** Your details are copied when you press "Place order", and can't be
  changed until it has gone through or failed. If they differ from what you confirmed, nothing is sent.
- **The price of delivery** is the shipping option's own price, plus what the listing adds for that option. It is
  taken from the newest version the relays have, unless the shop has deleted it or it has run out. A price or extra
  cost that isn't a plain number is refused, not read as nothing. Only one that was left out is nothing.
- **No order without a known total.** A shipping option isn't offered if it has a weight, size or region limit, a
  price that depends on weight, size or distance, no name or country, a service other than the spec's four, or is
  for pickup without saying where (a `location`, or a `pickup-address` with its `pickup-city`; both are shown).
  Only a country's code or its whole name (GB, GBR, UK, "United Kingdom") shows that an option delivers there: a
  part of one ("Scotland", "Great Britain") leaves it unclear at checkout, though browsing groups it with its country.
  Any `region` tag, even an empty one, makes the option one that covers only part of a country.
  If none is left, nothing can be ordered from here, and "Buy on your phone" is offered instead.
- **Posted or digital?** If one listing has shipping options but doesn't say it's physical, you are asked. With
  more than one like that in a cart, they have to be ordered one at a time. Your address is only needed, and
  only sent, if something is posted.
- **One order, once.** It is saved as "sending" before anything leaves, so a timeout or a restart
  carries on with the same order instead of making a second one. The same filled cart can't be ordered
  twice. While an order is being placed with a shop, "Buy from the shop" shows that one. Afterwards only the cart
  that was ordered is emptied: if you changed it meanwhile, it stays. Somebody else who signs in meanwhile and
  tries the same shop is only asked to try again in a moment.
- **One window.** Only one window of the app reads, shows or changes the cart, the checkout, orders and payments. Any
  other says "Sofa Market is already open" there.
- **Each account has its own live orders.** Signing out, or in with another key, hides them, stops their messages,
  clears what was read, and closes every question that was on screen, in every open window. What was still being
  looked up for that account isn't shown any more. It doesn't delete them (see "What is kept on the TV").
- **Shared by everybody who uses this TV:** the cart, favourite shops, and practice orders made without signing in.
- **Never stuck with an invoice.** You can enter a proof of payment for any invoice of an order at any time, also
  after "I didn't pay it", and write to the shop from any live order. If you take "I've paid" back, that message
  is dropped at once and never sent, before the provider is asked once more; if the TV is switched off meanwhile, the
  provider is asked again before anything is sent. If it may have gone, the shop is owed
  a correction: it is sent when your phone approves it, tried again if it doesn't, and no other invoice is shown
  until it has been. A proof found after that drops a correction that hasn't gone yet.
- **Cancel** before paying sends the shop a `cancelled` status. A cancellation stays on screen whatever
  shipping message comes later.
- **Orders from an older version** of this code show as "Needs checking" if they were live: it didn't keep
  enough to go on with them, or to say whether they were paid. What was stored is first copied, untouched, to
  `sofa-market:orders-old`, and nothing in the app reads it. (No real order was ever placed with such a version.)
- **Cart per shop.** Each shop is a separate order and payment, as the protocol needs.
- **Sign in only with a NIP-46 remote signer.** Scan a `nostrconnect://` QR code with a signer
  on your phone (for example Amber), or enter a `bunker://` link. An `nsec`, `ncryptsec` or raw
  hex key is refused. Browsing works without signing in.
- **Buy again** puts the same items back in that shop's cart, read fresh, and lists what is gone, short
  or now at a different price.
- **Share** a product as a public kind 1 note, only when you press Share (dry run applies). It is the
  only public event this code can make, and it has nothing to do with an order.

### What is kept on the TV

All of this is in the browser's storage. **Anybody who can open that storage on this TV can read what isn't
marked as locked,** also after you sign out.

| What | Readable? | How long |
|---|---|---|
| Orders: the shop's and your public keys, the items, quantities and amounts, the state of the order, the shop's request, every invoice with its provider, the provider's description and check address, and times | **Yes** | **No end date.** A live order is never deleted by the app, only by clearing the browser's storage. Practice orders can be deleted, and the oldest go after 50 |
| Messages still to be sent | Locked (gift wraps) | Until a relay takes them |
| A payment's proof | **Yes** | From when it's known until one of the shop's inbox relays has the receipt and your own copy of the receipt is saved (signed, ready to send). If either never happens, for good |
| The cart | **Yes** | Until it's ordered or emptied |
| Checkouts you started: shop, cart version and order number, up to 50 | **Yes** | Until ordered, or 50 newer ones |
| Numbers of inbox messages that weren't about orders, so they aren't opened again | Yes, but only the numbers | The newest 8,000 for each account |
| The phone link: its own key, the signer's address and your public key | **Yes** | Until you sign out |
| With ordering off: the accounts signed in on this TV (public keys, when each was last used, and each one's follows switch), up to 4 | **Yes** | Until you sign out of each |
| Saved addresses | Locked to your key | Until you delete them |

Never stored: the delivery name, address, email, phone and note in readable form, or what the shop wrote. What
you typed is in memory until you leave the screen. What the shop wrote is in memory until you sign out or close the
app.

A payment provider writes its own descriptions and web addresses, and they are stored as they came. They could
hold anything, also something that identifies you.

### Saved addresses: locked, on this TV

Typing an address with a remote is slow, so you can save it. This is how it stays private:

- **Locked to your Nostr key.** When you save an address, the TV sends it to your phone's
  signer (for example Amber), which encrypts it with NIP-44 *to your own key*. Only that key
  can open it again. The TV never has your key, so it can't open the address by itself: each
  time you use it, your phone decrypts it (one tap).
- **Only the locked copy is stored.** The browser storage holds ciphertext and a random id,
  under your public key. The nickname ("Home", "Work") is inside the ciphertext too, so the
  list shows "Saved address 1, 2…" until you unlock it. The exact format is:
  ```
  localStorage["sofa-market:addresses:<your pubkey in hex>"] =
    {"v":1,"entries":[{"id":"<random uuid>","ct":"<NIP-44 v2 ciphertext, base64>"}]}
  ```
  If a signer hands back anything that isn't a NIP-44 payload, nothing is stored.
- **Only on this TV.** Saved addresses are never sent to a shop or published to a relay, and
  never appear in URLs or logs. (Saving and unlocking are requests to your own phone over the
  NIP-46 signer channel, which is itself encrypted between the TV and your phone, the same
  channel that signs your orders.) They don't sync to other devices, and another TV has its own list.
- **Per account.** Someone signed in with a different Nostr key sees none of yours, and their
  phone couldn't open them anyway.
- **If you lose your Nostr key, the saved addresses are lost too.** Nobody can recover them,
  not even from this TV. Just type the address again.
- **Opened addresses aren't kept.** An unlocked address lives only in the checkout (or
  Settings) screen's memory and is wiped when you leave it, like a typed one.
- **Saving is your choice, every time.** "Save this address on this TV" is off by default.
  Turning it on asks you to confirm before your phone encrypts anything. Saving works in DRY
  RUN too, because it sends nothing to a shop or relay.
- **If your phone says no** (or doesn't answer within three minutes), nothing breaks: you type
  the address as before.
- **Delete** one, or all of them, under Settings → Saved addresses.

### Rules the ordering code keeps

- **DRY RUN by default, on every start.** Going LIVE takes a confirmation dialog with Cancel
  focused. Each live order asks again, with Cancel focused.
- **No keys on the TV.** Signing, seal encryption and decryption all happen on your phone
  (NIP-46). The only keys here are a throwaway NIP-46 client key and a single-use gift-wrap
  key per message. Neither can act as you.
- **One phone per QR code.** The first phone to answer the code with its secret is the one paired, and
  from then on the TV talks only to that phone's key; a second answer counts for nothing. A saved
  sign-in keeps only the client key, the phone's key and relays, and your public key: never the
  pairing secret. After a restart the phone is asked which account it signs for before anything is
  signed, and everything it signs is checked to be exactly what was asked, as your account.
- **No wallet on the TV.** It shows an invoice as a QR code and never pays. When it asks a Lightning
  address for one (a `lud16` shop's, or one that a shop names in its payment request), it sends the amount and
  nothing about the order. **Known limits:** the screen shows the first 120 characters of the provider's
  description, and the TV doesn't compare the address the provider gives for itself with the one it asked. It only talks
  https to public names, follows no redirects, and stops after 15 seconds or 256 KB. A browser can't see
  which internet address a name leads to; a name that led to a device at home would still need a valid
  certificate for that name.
- **Delivery details** leave only inside a gift wrap to the shop (and your own copy). They are never
  logged, and never stored in readable form. The order history keeps a fixed list of fields, none of
  them meant for an address. Previews show them redacted.
- **`tests/capture.test.ts` looks for leaks** with fake relays and a fake payment server on this
  machine: in two example orders it searches every frame, request, stored value and log line for that buyer's
  details, and opens the messages with a decoder that shares no code with the app. It can't show that nothing
  else identifies you: an invoice or a provider's description is stored as it came.

## Status: what's done, and the gaps

Done: everything under "What it does", with unit tests for all of it. It builds, and `svelte-check` is
clean. Parsing has been checked read-only against real listings on both marketplaces' relays.

**No real order has been placed yet,** and nothing here has been tried with a real shop, signer or
wallet. The first live order needs your approval, and ideally should go to a shop you know.

Gaps and next steps:

1. **First real order**, to a shop that can read Gamma messages, to confirm them end to end.
2. **Not every shop can take one.** A shop needs a kind 10050 list, which about one in four had in
   December 2026, and software that reads these orders, which can't be told from outside.
3. **Splits** (a share of the price for other people) aren't paid: the shop gets the whole total.
4. **Ways to pay:** Lightning only. Payment requests for on-chain Bitcoin or ecash are shown as not supported.
5. **Product variants**: sizes and colours show on the main listing. Choosing one happens on your phone.
6. **Shipping**: options with region, weight or size limits can't be ordered from here. In December 2026 about
   three in four published options could be, from fewer than half of the shops that publish any. Conduit's
   weight-table shipping policy isn't supported either. Asking the shop for a price first isn't built.
7. **Labels**: Plebeian's NIP-32 "test" labels aren't applied, so a few test listings still show.
8. **Reviews** (kind 31555) are shown read-only (see "Reviews"); the TV never writes one. No
   marketplace shows them yet.
9. **Featured** is a row on Home only if you set `VITE_CURATOR_PUBKEY`.
10. **Saved addresses need a signer that encrypts to your own key.** They use the
    `nip44_encrypt` / `nip44_decrypt` permissions with your own pubkey as the other party.
    NIP-44 allows this, and the app asks for both permissions at pairing. A signer that refuses
    it shows "not saved" and you type the address instead. Not yet tried with Amber on the TV.
11. **Buy again** compares prices only for orders placed after this version (older order records
    didn't keep the listed price). A listing hidden or deleted by the shop shows as "no longer
    listed".
12. **On-screen polish**: Home, a product, a shop, search and Settings
    have been checked in headless Chromium at 1920x1080 against real listings, but not yet
    driven with the TV's remote.
13. **Some inbox relays only take members.** Sofa Market logs in to relays with a throwaway key, so they
    can't tell who you are. A relay that wants your real key won't take the order, and the screen says so.
14. **Long inboxes.** The TV reads up to 4,000 recent messages at a time. If there are more, it says so and shows no
    code to pay. It
    follows an order for 90 days, longer while an invoice isn't done with, and any order when you open it.

## Known issues

Small, and not fixed yet:

- A list and a product page can disagree for a while after a lookup found nothing, or once the app
  has forgotten which version of a listing was the newest (it remembers 10,000).
- A shop whose profile has no name isn't asked about again, so it keeps its stand-in name.
- If a listing changes while its page is open, the old shipping or sizes can stay on screen. If
  reading the sizes fails, there is no "Try again" for them.
- While a saved listing is being checked, opening its page starts a second check. The two share what they
  heard of older copies, so with relays answering differently the page can call it unchecked when it has
  been withdrawn (LOW).
- "Recently viewed" is in order of looking, but on a first screen made from listings kept from an earlier
  day, one that arrives sooner can come ahead of more recent ones that arrive later (NIT).
- Moving the focus into or through your own rows (Recently viewed, Suggested for you) can change which
  pictures in the other rows load, and when: what you do differs, so what loads can too (LOW).
- Working out suggestions takes a little time on the TV, which can shift when other things happen by tens
  of milliseconds (LOW).
- A listing without a picture, which Home doesn't show, still counts for where its shop is (LOW).
- When a listing's new version is unfit for Home, what its earlier version said about where the shop is
  stays known until the shop's listings are sent again (LOW).
- Where a shop is follows changes to the first 26 delivery options its listings use. A change to any
  after those counts only once a listing that uses it is sent again (LOW).
- Where shops are is learnt from every listing relays send, Search and shop pages included. So, with
  "Shop in the UK" on, what you searched for or opened earlier in the same session can change which shops'
  listings Home reads afterwards. Relays already saw those searches and pages (LOW).
- The first time your follow list is read (just after signing in), its row comes below the rows already on
  Home, and the other rows lean towards the shops you follow only from the next visit (LOW).
- Signing out clears what was read for the shops you follow only in the windows that had read the list.
  Signed out in a window that never did (opened later, say), Home's kept listings, the shops' names
  and pictures, and the descriptions sent for suggestions stay on this TV until they are replaced in
  the ordinary way, and an open list or search keeps what it shows until it is read again (MEDIUM).
- Shops you follow are found 150 at a time, from the newest 300 listings each relay has for them. A few very
  busy sellers among them can leave a quieter one out of Home's row, and out of Shops until you come across
  one of its listings elsewhere. Such an answer counts as incomplete, so shops already known to sell stay
  (LOW).
- The size limits on what relays send apply only after the relay library has read the whole message.
  In a deletion that names more than 1,000 things, the rest are ignored.

## Contributing

Contributions are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md). To report a security problem, see
[SECURITY.md](SECURITY.md).

## License

MIT, see [LICENSE](LICENSE).
