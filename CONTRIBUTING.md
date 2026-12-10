# Contributing to Sofa Market

Thanks for helping make Sofa Market better! Sofa Market is a 10-foot client for Bitcoin shops on Nostr, for a
living-room TV driven entirely by a remote. Bug reports, ideas, docs and code are all welcome.

**Found a security problem?** Please do not open a public issue. See [SECURITY.md](SECURITY.md).

## Write everything as if it were public

**This repository is public.** Anything you commit, including old commits, branches, issues, PR descriptions
and screenshots, can be read by anyone and stays in the history.

- **Never commit secrets.** That means no `nsec` or other private keys, `bunker://` links, wallet
  connections (NWC), Lightning invoices, passwords, API keys, SSH keys, Wi-Fi details, `.env` files, or
  anything copied from a browser profile. Secrets belong on your phone's signer or in a local file outside
  the repo, never in source, tests, fixtures, docs or CI logs.
- **Use placeholders for anything personal or site-specific.** Prefer `example.com`, `192.0.2.10` (a
  documentation address), `wss://relay.example.com` and made-up keys (`'ab'.repeat(32)`) over real
  domains, IP addresses, hostnames, npubs, names or delivery addresses. Real values go in your local `.env`
  (see `.env.example`), not in the repo. Public relays and marketplaces that the app reads by default are
  fine.
  A detail the maintainer has made public on purpose is let through by exact phrase, from the
  `PRIVACY_ALLOWLIST` repository variable. Only the phrase standing on its own passes: a part of it, or a
  longer name or address containing it, is still caught.
- **Check screenshots and recordings before committing.** Take them with a fresh browser profile, signed
  out. Strangers' public listings are fine (including a seller's shortened key, which is public shop
  identity), but skip anything adult or offensive, and make sure no npub of yours, account name, address
  or home-network IP shows. A QR code in a screenshot must be harmless (a public
  listing's phone code, or a pairing code from a fresh profile).
- **If a secret is ever committed, treat it as leaked**, even if you delete it in a later commit, because it
  stays in the history. Rotate or revoke it first, then tell the maintainer privately (see
  [SECURITY.md](SECURITY.md)).
- **Keep third-party assets licence-clean.** Logos and artwork must be ones we're allowed to redistribute,
  with their source noted. If in doubt, leave them out.

## Ways to contribute

- **Report a bug or suggest a feature** by opening an issue. Search existing issues first. Include the
  version (shown in Settings), your browser or Sofa Launcher version, and which marketplace the listing came
  from. Never paste keys, `bunker://` links or delivery details.
- **Pick up an issue.** Comment on it first so work isn't duplicated.
- **Improve the docs** in the [README](README.md).

## Development setup

You need Node.js 24.x (24.15.0 or newer) and npm.

```sh
git clone https://github.com/BenGWeeks/sofa-market.git
cd sofa-market
npm ci
npm run dev          # http://127.0.0.1:5174 (loopback only), hot reload
```

Settings are optional, in `.env` (see `.env.example`). `npm run model` fetches the language model for
"Suggested for you" (optional, once). To try the built app the way the TV serves it:

```sh
npm run build
npm run serve        # http://127.0.0.1:8742
```

## Checks that must pass

CI runs these on every pull request. Run them locally before you push:

```sh
npm run check        # svelte-check (zero warnings) + Vitest unit tests + production build
```

`npm run check:relays` is optional and read-only: it parses real listings from the marketplaces' relays.
It needs the network, so CI doesn't run it.

## Code conventions

- **TypeScript strict mode**, Svelte 5 runes, and no new runtime dependencies without discussion.
- **Strangers' content is data.** Everything from a relay is untrusted: size-limit it, parse it strictly,
  and never put it where it is trusted (HTML, a URL that isn't checked, a phone code for another listing).
  A picture address must be `https` with a public host name (checked as written: no DNS or redirect check).
- **Keep what the viewer does private.** What Home asks relays for must not depend on what was looked
  at. Favourites and viewing history are stored only on the TV. Relays can still infer favourites, because
  loading that row asks for those shops' listings: don't widen what can be inferred. The normal build
  can't publish orders, reviews or notes.
- **Ordering stays locked.** Don't add a setting or a `.env` switch for it. Code that sends events must go
  through `Dispatcher` / `publishToRelays`, which refuse while ordering is off.
- **Your signing key stays on the phone, and there is no wallet on the TV.** Anything signed as you is signed
  on the phone (NIP-46). The TV signs only with keys of its own: a temporary pairing key and, in a
  developer build with ordering on, a one-off key for each encrypted order envelope. Never accept an `nsec`.
- **Remote-only UX.** Every feature must be fully usable with arrows, OK and Back.
- **10-foot UI.** Keep text readable from the sofa, and give every focusable element the lime focus state
  (see "Brand" in the README and `src/app.css`).
- **No site-specific values in code.** Relays and the curator belong in `.env` or the defaults in
  `.env.example`.

## Testing

- **Unit tests** use Vitest, in `tests/`. Add tests for every behaviour change, especially parsing, the
  filters on Home, and anything that decides what is sent or shown.
- **Tests need no external services.** By default `tests/setup.ts` makes every `fetch` and `WebSocket` throw, so
  tests don't reach a relay, a wallet server or a price API unless they deliberately replace those stubs. Keep it that way: use the helpers in
  `tests/helpers/`. The local server's tests use real loopback HTTP and Unix sockets.
- **On a real TV**, drive the change with the remote. Note what you could and couldn't verify in the PR.

## Pull requests

1. Branch from `main`, and keep each PR **small and focused** on one change.
2. Use a [Conventional Commits](https://www.conventionalcommits.org/) style title in the imperative, e.g.
   `fix(home): keep a row's focus when a slow relay adds listings`.
3. Describe **what changed, why, and how you verified it**, including what you couldn't test (e.g. "not tried
   with Amber on the TV").
4. **Include before/after screenshots for any UI change**, taken with a fresh, signed-out profile.
5. Make sure the checks above pass, then address review comments until no threads are unresolved.
