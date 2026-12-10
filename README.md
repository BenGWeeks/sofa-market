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
- **Favourite shops.** "Save shop" (the heart) is on every shop and product page. Saved shops get
  a row at the top of Home and come first in Shops. No sign-in needed (see below).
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

Home is rows: your favourite shops, "Just listed", one shop in the spotlight, "Under £10", and one row
for each kind of thing that has at least five to show. "See all" at a row's end opens the rest.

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
- **What Home asks for says nothing about you**, except which shops you saved. It reads the same
  listings, in an order drawn anew each visit, with the delivery options and shop names of all of them,
  and checks everything it kept from last time, shown or not. What you looked at, what is on screen and
  how far down you went change none of it. The other rows are laid out as for somebody with no history,
  and take nothing from the rows about you. Those two, "Recently viewed" and "Suggested for you", are
  always there, after the first four others, at the same height, empty or not ("Things you look at will
  appear here."). So every other row, its pictures, and the point where more rows are read sit in the same
  place whatever you looked at. Drawing a row about you writes nothing and asks nothing of anyone.

## Suggested for you

Once you have shown interest in three things, Home gets a row of others like them, each saying why
("Because you looked at …"), with one or two that are simply different. If fewer than five are really
alike, the row stays empty, in its place.

- **What counts:** looking at something for three seconds or more (longer counts for more), opening its
  phone code, and saved shops. Recent things count for more. Going straight back out counts for nothing.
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

## Favourite shops: only on this TV

Favourites are kept in this TV's browser storage (`sofa-market:favourite-shops`) and nowhere
else. **Nothing is published to Nostr, on purpose:** a follow list there is public, so it would
show everyone where you shop. That also means they don't follow you to another device.

Each one is a seller's public key, whichever marketplace you saved it from, with its last known
name and picture link, so the row shows at once, and a shop that can't be reached still shows and
can be removed. To keep names fresh the app asks the relays for those shops' profiles, the same kind
of read as opening a shop, so a relay's operator can see that this TV asked.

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
"Saved shop" if that exact key is one of your favourites.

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
- "Sign out", which asks first.

Settings links to the same page. Only your own profile (kind 0) is asked for, from the relays the
app already reads, at most once a session per account (the last 16 profile lookups are remembered), whatever
the answer (a profile, none, or no relay answering; then whatever was shown stays shown). It is kept on this TV (`sofa-market:accounts`, up to 4 keys, with "no profile" kept as
just that), so it shows at once next time. The picture follows the same rules as every other picture:
public https addresses only. Your phone's signer is never asked to sign anything here. With ordering
switched off, signing in asks only for your public key, the connection to the phone is closed once
it arrives, and the TV keeps nothing but that key.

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
   npm install && npm run build
   npm run model   # optional, once (127 MB): for "Suggested for you"
   ```
2. Serve `dist/` on loopback with the systemd user unit. It runs `scripts/serve.mjs`, a tiny
   server (Node 18+), which also passes voice searches to Sofa and compares listings for suggestions. It sends `index.html` with `no-cache`, so a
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
   (`npm run preview` also works for a quick try, but Vite says not to use it in production.)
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

After a rebuild, the service picks up the new `dist/` with no restart needed. If `scripts/`
changed, restart it: `systemctl --user restart sofa-market.service`.

## Safety

- **Ordering is switched off.** The code that sends events refuses to run (`Dispatcher` and
  `publishToRelays` both check), and the cart, checkout and orders screens aren't in the built app.
  `tests/ordering.test.ts` covers this. You can sign in with your phone, but only so the menu can show
  your name and picture. The phone is asked for your public key and nothing else: no signing, no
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
then it only practises: nothing in the interface switches real sending on yet.

The rest of this section describes that code.

- **Cart per shop.** Each shop is a separate order and payment, as the protocol needs.
- **Checkout.** Pick a shipping option and enter delivery details with the on-screen keyboard.
  The details live only in the checkout screen's memory. They are wiped when the screen
  closes, and leave the TV only inside a NIP-44 encrypted gift wrap addressed to the shop.
  They are never stored in readable form (see "Saved addresses" below).
- **Saved addresses, locked to your Nostr key.** At checkout you can choose "Save this address
  on this TV". Next time, "Use a saved address" fills the form after a tap on your phone.
  Manage them under Settings → Saved addresses.
- **Sign in only with a NIP-46 remote signer.** Scan a `nostrconnect://` QR code with a signer
  on your phone (for example Amber), or enter a `bunker://` link. An `nsec`, `ncryptsec` or raw
  hex key is refused. Browsing works without signing in.
- **Pay from your phone.** The shop's Lightning invoice is shown as a big QR code to scan with
  your phone wallet. The TV holds no wallet and never pays anything itself. Payment is detected
  through the shop's LNURL `verify` URL (LUD-21) where offered, and then the payment proof is
  sent in the shop's format.
- **Order status.** "Check for updates" reads the shop's replies: public events for Plebeian
  shops, and gift wraps that your phone decrypts for Conduit shops.
- **Buy again.** From Orders or an order's page, put the same items back in that shop's cart
  and open the cart. Each item is read fresh from the shop's latest listing, so it has today's
  price. Anything that's gone, out of stock, short or now at a different price is listed first.
  It only fills the cart: you still check out and confirm as usual.
- **Share** a product as a public kind 1 note, only when you press Share (dry run applies).


### How the two marketplaces differ

The listing format is shared, so one catalogue reads both. The order format is not, so there
is one adapter per dialect (`src/lib/market/adapters/`).

| | Plebeian Market (Gamma spec) | Conduit Market |
|---|---|---|
| Products 30402, shipping 30406, profile kind 0 | Gamma spec | Gamma spec, plus a few extra tags of its own |
| Order message | kind 16, `type` `"1"`, data in tags | kind 16, `type` `"order"`, data as JSON content |
| Is the order public? | Yes. The order and payment request are public signed events with no personal data. Delivery details go in a separate gift wrap. | No. Every message is a NIP-17 gift wrap. |
| Delivery address | One `address` tag, 5 lines, inside the gift wrap | `shippingAddress` in the JSON content, inside the gift wrap |
| Payment | Buyer gets an invoice from the shop's `lud16` | The same (pay now), or the shop sends a `payment_request` |
| Proof of payment | Public kind 17 receipt | Gift-wrapped kind 16 `payment_proof` |
| Status values | pending / confirmed / processing / completed / cancelled | adds invoiced / paid / accepted / shipped / delivered / … |

Which dialect a shop gets is decided by the NIP-89 `client` tag on its listings: Conduit's
listings say "Conduit …". Everything else gets the Gamma dialect.

**Privacy note for Plebeian-format orders:** to work with Plebeian's merchant tools, the order
summary (items, amount, your pubkey) is public, exactly as Plebeian Market publishes it. Your
name, address, email and phone are never in public events. `Dispatcher` refuses to publish
any event carrying them.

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
- **If your phone says no** (or doesn't answer within two minutes), nothing breaks: you type
  the address as before.
- **Delete** one, or all of them, under Settings → Saved addresses.

### Rules the ordering code keeps

- **DRY RUN by default, on every start.** Going LIVE takes a confirmation dialog with Cancel
  focused. Each live order asks again, with Cancel focused.
- **No keys on the TV.** Signing, seal encryption and decryption all happen on your phone
  (NIP-46). The only keys here are a throwaway NIP-46 client key and a single-use gift-wrap
  key per message. Neither can act as you.
- **No wallet on the TV.** It asks the shop's LNURL server for an invoice of exactly the order
  total (live mode only). It refuses an invoice for any other amount and only follows https on
  the lightning address's own domain. It shows the invoice as a QR code.
- **Delivery details** are never logged or put in public events, and never stored in readable
  form: a saved address is kept only as ciphertext locked to your own Nostr key. The order
  history refuses any record carrying an address. Previews show them redacted.

## Status: what's done, and the gaps

Done: everything under "What it does", with unit tests for all of it. It builds, and `svelte-check` is
clean. Parsing has been checked read-only against real listings on both marketplaces' relays.

**No real order has been placed yet.** The first live order needs your approval, and ideally
should go to a shop you know.

Gaps and next steps:

1. **First real order with each marketplace** (one Plebeian shop, one Conduit shop) to confirm
   that the merchant tools accept our messages end to end.
2. **Plebeian V4V splits** (kind 30078 `v4v_share`): Plebeian's own checkout pays a share of
   the item subtotal to other recipients with separate invoices. We currently pay the whole
   total to the shop.
3. **Zap-based payment** (NIP-57). Plebeian and Conduit prefer a zap invoice when the shop's
   LNURL allows it. We use plain LNURL with LUD-21 verify. Shops without `verify` need
   "Check for updates" or the shop's confirmation instead of automatic detection.
4. **Product variants**: sizes and colours show on the main listing. Choosing one happens on your phone.
5. **Shipping at checkout**: no check of the country against your address (Plebeian writes ISO alpha-3 codes,
   Conduit alpha-2). Conduit's weight-table shipping policy is not supported, so those items
   can't be checked out yet.
6. **Labels**: Plebeian's NIP-32 "test" labels aren't applied, so a few test listings still show.
7. **Reviews** (kind 31555) are shown read-only (see "Reviews"); the TV never writes one. Neither
   marketplace shows them yet.
8. **Other Gamma-spec clients** (Shopstr listings appear on the same relays) get the Gamma
   dialect. Their merchant tools have not been checked.
9. **Featured** is a row on Home only if you set `VITE_CURATOR_PUBKEY`.
10. **Saved addresses need a signer that encrypts to your own key.** They use the
    `nip44_encrypt` / `nip44_decrypt` permissions with your own pubkey as the other party.
    NIP-44 allows this, and the app asks for both permissions at pairing. A signer that refuses
    it shows "not saved" and you type the address instead. Not yet tried with Amber on the TV.
11. **Buy again** compares prices only for orders placed after this version (older order records
    didn't keep the listed price). A listing hidden or deleted by the shop shows as "no longer
    listed".
12. **On-screen polish**: no UI test harness yet. Home, a product, a shop, search and Settings
    have been checked in headless Chromium at 1920x1080 against real listings, but not yet
    driven with the TV's remote.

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
- The size limits on what relays send apply only after the relay library has read the whole message.
  In a deletion that names more than 1,000 things, the rest are ignored.

## Contributing

Contributions are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md). To report a security problem, see
[SECURITY.md](SECURITY.md).

## License

MIT, see [LICENSE](LICENSE).
