# Sofa Market

<img src="assets/brand/logo.svg" alt="" width="96" align="right" />

A KnowAll AI app. A 10-foot client for Bitcoin shops on Nostr, for a living-room TV driven by a remote (arrows,
OK, Back). It runs alongside Sofa Launcher as a
web app on `http://127.0.0.1:8742`.

It reads the open listing data that **Plebeian Market**, **Conduit Market** and other Nostr shops
publish, so you can browse them in one place. It is an independent app with its own name and
design. It is not affiliated with any marketplace.

> **It is for browsing. To buy something, you open it on your phone.** The TV never orders, signs,
> publishes or pays for anything.

## What it does (v1)

- **Browse with the remote.** Featured (from an optional curator list) or the newest listings,
  shops and their products, categories, and search with an on-screen keyboard. `?q=` deep
  links run a search on open. Big images, prices in sats with a fiat equivalent, and a
  product page with an image gallery.
- **Buy on your phone.** Every product has a QR code that opens that listing on its own
  marketplace's website (Plebeian Market, Conduit Market or Shopstr), where you can buy it. If a
  listing doesn't show where it came from, the code is a standard `nostr:naddr…` link instead,
  which needs a phone app that shows Nostr listings, such as Amethyst. The site addresses were
  checked against the live sites (`src/lib/market/phone.ts`).
- **Fresh, and quick to show.** The first listings show as soon as one relay has sent its own, and
  shops' names are remembered on this TV, so they show at once and refresh quietly. Listings that are
  sold, expired, closed or deleted are marked or left out, and sizes and colours are one card, not
  many. If the relays don't answer, the app says so and offers "Try again".
- **Favourite shops.** "Save shop" (the heart) is on every shop and product page. Saved shops get
  a row at the top of Home and come first in Shops. No sign-in needed (see below).
- **Search by voice.** On Sofa, Search opens on a Speak button: press OK, say it, and the search
  runs (see "Voice search"). Sofa's own keyboard works too: its Enter starts the search.
## Favourite shops: only on this TV

Favourites are kept in this TV's browser storage (`sofa-market:favourite-shops`) and nowhere
else. **Nothing is published to Nostr, on purpose:** a follow list there is public, so it would
show everyone where you shop. That also means they don't follow you to another device.

Each one is a shop's public key on one marketplace, with its last known name and picture link,
so the row shows at once, and a shop that can't be reached still shows and can be removed. To
keep names fresh the app asks the relays for those shops' profiles, the same kind of read as
opening a shop, so a relay's operator can see that this TV asked.

## Shop names

Names and pictures come from each seller's Nostr profile. The app asks the marketplaces' relays and
`purplepag.es`, a public directory of profiles, which has far more of them. The last known ones are
kept in this TV's browser storage (`sofa-market:shop-faces`, up to 800 shops). A shop that has no name
shows as "Shop npub1…", from its public key.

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
"Featured", and the fiat currency (default GBP, or `off`).

Tests use fakes only. `tests/setup.ts` makes every `fetch` and `WebSocket` throw, so no test
can reach a relay, a wallet server or a price API.

## Run it on the TV

1. Copy the repo to the TV PC (for example `~/GitHub/sofa-market`), then build it:
   ```sh
   npm install && npm run build
   ```
2. Serve `dist/` on loopback with the systemd user unit. It runs `scripts/serve.mjs`, a tiny
   server with no dependencies (Node 18+), which also passes voice searches to Sofa. It sends `index.html` with `no-cache`, so a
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
  `publishToRelays` both check), no phone signer is connected, and the cart, checkout, orders and
  account screens aren't in the built app. `tests/ordering.test.ts` covers this.
- **No keys and no wallet on the TV.**
- **Strangers' addresses.** Pictures are loaded only over https from public names, never from an IP
  address or a home-network name. A Content-Security-Policy lets only the app's own scripts run.
- **Relay reads are short subscriptions** that close when the relays have answered or on timeout.

## Ordering is switched off

An independent review found that a live order could be published and then be impossible to pay, or
be paid without the shop being able to match it. So ordering is locked until that is fixed and
tested with real shops. There is no setting for it. A developer with test shops and a wallet of
their own can build it in with `SOFA_MARKET_ORDERING=developer-testing-only npm run build`. Even
then it only practises: nothing in the interface switches real sending on yet.

The rest of this section describes that code.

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

**Where it goes.** To the relays in the shop's kind 10050 list (NIP-17), and nowhere else. If the shop
has no list, or the list can't be read, there is no order and the screen says which of the two it was.
Answers are read from your own kind 10050 relays, so you need a list too; this app never makes one for
you. The marketplaces' relays are used for reading listings. They carry an order only if the shop lists
them.

**Who can see what.** The order and your delivery details are private between you and the shop. Relays
and the payment provider still see some facts:

| Who | What they can see |
|---|---|
| The shop | The order, your delivery details and your public key |
| The shop's inbox relays | That the shop received a message, when it arrived, roughly how big it was, and this TV's internet address |
| Your own inbox relays | The same about you, and that you read your inbox |
| The relays listings and profiles are read from | Which listings and shop this TV looked up and, asked separately, your public key (to find your inbox list) |
| The shop's payment provider | The amount, when it's paid and, if the TV asks it for the invoice, this TV's internet address |
| Your signer's relay | That the TV and your phone are talking |

A relay that is on both lists, or two that compare notes, could guess from the address and the timing
that you and the shop are in touch.

**A marketplace's website** is offered at checkout only when the shop can't take a direct order (no inbox
list, no usable shipping, or ecash only). The button says that you leave for that website.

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
  waiting or cancel. The invoice shows only once the shop's inbox has the message that goes with it.
- **`ecash`:** not supported yet, and the screen says so.

A payment request counts only if its seal is the shop's, it names this order, and the invoice is for the
amount it says. If that isn't the amount you agreed, both are shown and you decide. Every invoice is
checked for its checksum, signature, mainnet, amount and expiry.

**Who gets the money.** The screen names the payment provider, or the Lightning node that signed the
invoice. The TV can check that the shop chose that address. It can't prove that the provider passes the
money on to the shop.

**You pay from your phone**, by scanning the QR code. Four things are kept apart, on screen and in storage:

- **Proven:** the TV has the payment's proof (its preimage), from the provider (LUD-21 `verify`) or typed in
  from your wallet, and it fits that invoice. Only then is a receipt sent. One that can't be delivered stays
  pending, is kept across restarts, and is tried again.
- **The provider says it's paid,** without proof.
- **You say you've paid.** The shop gets that as a plain message, not as a receipt.
- **The shop says it's paid.**

**Not paying twice.** Every invoice that was shown stays on record and is watched until a day after it runs
out, also when it was replaced or the order was cancelled. No other invoice is shown until you say that
the last one wasn't paid. If two were paid, or a cancelled order was, the screen says so and can ask the
shop for the money back.

### What else it does

- **Fresh at checkout.** The listing, stock, shipping option and exchange rate are read again. An
  exchange rate older than ten minutes is refused, and so is a shipping option that doesn't cover the country.
- **Delivery the TV can't price.** If an option has a weight, size or region limit, or a price that depends
  on weight, size or distance, the order asks the shop for the total. Nothing is paid until the shop has
  named it and you have agreed.
- **Posted or digital?** If a listing has shipping options but doesn't say it's physical, you are asked. Your
  address is only needed, and only sent, if something is posted.
- **One order, once.** It is saved as "sending" before anything leaves, so a timeout or a restart
  carries on with the same order instead of making a second one. The same filled cart can't be ordered
  twice. Only ciphertext is saved.
- **One window.** A second window of the app can't order anything or change an order.
- **Each account has its own orders.** Signing out, or in with another key, hides them, stops their messages
  and clears what was read.
- **Cancel** before paying sends the shop a `cancelled` status. A cancellation stays on screen whatever
  shipping message comes later.
- **Cart per shop.** Each shop is a separate order and payment, as the protocol needs.
- **Sign in only with a NIP-46 remote signer.** Scan a `nostrconnect://` QR code with a signer
  on your phone (for example Amber), or enter a `bunker://` link. An `nsec`, `ncryptsec` or raw
  hex key is refused. Browsing works without signing in.
- **Buy again** puts the same items back in that shop's cart, read fresh, and lists what is gone, short
  or now at a different price.
- **Share** a product as a public kind 1 note, only when you press Share (dry run applies). It is the
  only public event this code can make, and it has nothing to do with an order.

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
- **No wallet on the TV.** It shows an invoice as a QR code and never pays. When it asks a Lightning
  address for one (`lud16` shops only), it sends the amount and nothing about the order. It only talks
  https to public names, follows no redirects, and stops after 15 seconds or 256 KB. A browser can't see
  which internet address a name leads to; a name that led to a device at home would still need a valid
  certificate for that name.
- **Delivery details** leave only inside a gift wrap to the shop (and your own copy). They are never
  logged, and never stored in readable form. The order history keeps a fixed list of fields, none of
  them an address. Previews show them redacted.
- **A payment's proof** is stored readable on this TV from the moment it's known until the receipt is
  delivered, so a restart can't lose it. Then it's removed.
- **`tests/capture.test.ts` checks this** against fake relays and a fake payment server on this
  machine: it searches every frame, request, stored value and log line for the buyer's details, and opens
  the messages with a decoder that shares no code with the app.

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
6. **Shipping**: region, weight and size limits can't be checked, so those orders wait for the shop's own
   price. Conduit's weight-table shipping policy isn't supported, so those items can't be checked out.
7. **Labels**: Plebeian's NIP-32 "test" labels aren't applied, so a few test listings still show.
8. **Reviews** (kind 31555): no marketplace shows them yet, so neither does this app.
9. **Featured** uses a curator list only if you set `VITE_CURATOR_PUBKEY`. Otherwise it shows
   the newest listings.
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
13. **Some inbox relays only take members.** Sofa Market logs in to relays with a throwaway key, so they
    can't tell who you are. A relay that wants your real key won't take the order, and the screen says so.
14. **Long inboxes.** The TV reads up to 4,000 recent messages at a time and says when there are more. It
    follows an order for 90 days.
