# Security Policy

Sofa Market is a web app for a living-room TV PC. It reads shop listings from public Nostr relays, loads
strangers' pictures, runs a small server on the TV's loopback address, and can pair with a Nostr signer on
your phone. We take security reports seriously and appreciate responsible disclosure.

## Supported versions

Security fixes are made against:

| Version                                                                        | Supported |
| ------------------------------------------------------------------------------ | --------- |
| `main` branch                                                                  | Yes       |
| Older commits                                                                  | No        |

Please update to the latest `main` before reporting, and check whether the issue still reproduces. The
version is shown in Settings.

## Reporting a vulnerability

**Please do not open a public issue, pull request or discussion for a security problem.**

Report it privately:

1. Go to the [Security tab](https://github.com/BenGWeeks/sofa-market/security) of this repository and
   choose **Report a vulnerability** (GitHub private vulnerability reporting).
2. Describe the issue, the affected version or commit, the steps to reproduce, and the impact you expect.

**Never include secrets in a report.** Do not paste an `nsec` or any other private key, a `bunker://`
link, a wallet connection, Lightning invoices you have paid, delivery addresses, or the contents of a
browser profile. If you need to demonstrate an issue, use a throwaway Nostr key and placeholder data. If you
have accidentally exposed a real secret, revoke or rotate it first (for example, revoke the app's
connection in your phone's signer), then tell us.

## What is in scope

- The Sofa Market app in this repository: the page (`src/`), the local server (`scripts/serve.mjs`) and
  its helpers (`scripts/`), and the systemd unit (`deploy/`).
- Parsing of everything that comes from relays: listings, shipping options, profiles, reviews, comments
  and deletions, and the limits on how much is read and kept.
- Anything that could run a stranger's script in the page, load a picture from the home network, or put a
  stranger's text where it is trusted (a phone code, a link, a shop's name next to someone else's key).
- The phone codes ("Buy on your phone"): that a code always points at the listing shown, on its own
  marketplace's site or as a `nostr:` link.
- The local server's API (`/api/capabilities`, `/api/dictate`, `/api/vectors`): that only the app's own
  page can use it, and that nothing from the page reaches Sofa's control socket.
- NIP-46 sign-in with a phone signer, and what is kept on the TV afterwards.
- What the TV keeps in browser storage, IndexedDB and `~/.cache/sofa-market`, and anything that could leak
  what was looked at to a relay, a shop or a picture server.
- The ordering lock: any way to publish, sign or pay from a normal build.
- The model download (`npm run model`) and its checksums.

## What is out of scope

- Vulnerabilities in the marketplaces (Plebeian Market, Conduit Market, Shopstr), in relays, in phone
  signers such as Amber, or in Sofa Launcher. Report those to their maintainers.
- What strangers publish: a listing can be untrue, and a picture can be unsuitable. Home filters what it
  can (see the README), but a report that a filter missed a listing is a bug, not a vulnerability.
- Issues that need physical access to an unlocked PC, root on the machine, or malware already running as the
  same user. Another account on the same PC can reach the loopback server; that is a known limit for a TV
  PC with one account (see the README, "Voice search").
- Anyone in the room with the remote being able to use the TV. That's the intended design.
- Social engineering, spam, or denial of service through volume.
- Findings from automated scanners without a demonstrated, realistic impact.

## What to expect

- We aim to **acknowledge your report within a few days**.
- We will investigate, keep you updated, and tell you whether we consider it a vulnerability.
- We follow **coordinated disclosure**: please give us reasonable time to ship a fix before you disclose
  publicly. We will agree a disclosure timeline with you, and credit you in the advisory and release notes if
  you wish.
- This is a small, volunteer-run project and we cannot offer a bug bounty.

## How Sofa Market protects itself

- **Loopback only:** `scripts/serve.mjs` listens on `127.0.0.1` (port 8742 by default) and serves only
  files inside `dist/`, never through a symlink. Every answer carries a Content Security Policy that
  allows only the app's own scripts (`script-src 'self'`); pictures and relays are left open by scheme
  (`img-src 'self' https: data:`, `connect-src 'self' https: wss:`). Answers also carry
  `X-Frame-Options: DENY`, `no-referrer`, `nosniff`, and a Permissions Policy that turns off the
  microphone, camera and location.
- **Only our own page may use the API (in a browser):** a request must come from loopback with the exact
  `Host`, and anything that acts also needs the exact `Origin` and a custom header. That stops another web
  page open on the TV, and DNS rebinding. It is a browser-origin protection only: any local process can
  send the same headers. Voice search sends Sofa a fixed request over its control socket; nothing
  from the page is passed on, and the page never touches the microphone.
- **Your signing key stays on the phone:** sign-in is only with a NIP-46 remote signer on your phone
  (`nostrconnect://` QR code or `bunker://` link). An `nsec`, `ncryptsec` or raw hex key is refused. The TV
  makes a temporary pairing key of its own, which signs and publishes the encrypted pairing requests to the
  signer relays; it can't act as you. With ordering off, the phone is asked for your public key and nothing
  else, the connection is closed as soon as it arrives, and only that public key is kept. (A build with
  ordering on can keep the pairing key, to resume the connection.)
- **No wallet on the TV:** it never holds a wallet connection and never pays for anything.
- **Ordering is locked:** off by default, with no setting to turn it on. The dispatcher and the relay
  publisher both refuse to send anything, and the cart, checkout and orders screens aren't in the build.
  Only a developer build with `SOFA_MARKET_ORDERING=developer-testing-only` includes them (a `.env` file
  can't), and `tests/ordering.test.ts` covers the lock. Even then it starts in DRY RUN.
- **The normal build can't publish orders, reviews, notes or comments.** The one thing it can publish is
  your follow list (kind 3), through **Follow / Unfollow**, never with ordering, and only once you confirm
  on the TV and approve on your phone (NIP-46; no key is ever on the TV). Favourite shops saved on the TV
  (from before Follow), what you looked at and suggestions are stored only on the TV.
- **Follow never builds on a stale list.** The newest list this TV knows (K) is kept per account; only
  that list with the one change is ever signed and sent, checked right before signing and each send.
  Every relay asked for the account's lists must answer both reads (relay list, follow list) in full, at
  the one normal address it is then sent to; one that doesn't is asked once more, then the change is
  refused, naming it. The relays asked are this TV's follow relays, every relay asked for the account
  before (a set kept per account that never shrinks), and every relay any relay list of theirs names (at
  most 100); unlike Sofa Live, the phone's own relays only if a relay list names them. None is skipped,
  except one the person chose to skip when it's down (asked first, offered only for an unreachable or
  log-in relay that no current relay list, this TV's relays or the signer names; ended for good the
  moment any of those names it), and then only if it never connects in that read. Anything a relay sent
  that couldn't be read refuses the change. A new list is dated by the relays' time, not this TV's
  clock: the median date of notes from at least three other people within 10 minutes of it (else
  refused); never past that, except one second after a list dated later, and more than 10 minutes past it
  is refused, checked again just before sending. Relays can still infer some of it
  from what the TV asks them: loading the favourites row asks for those shops' listings, and opening a
  listing or shop asks for that listing or shop.
- **Strangers' content is data:** everything from relays is size-limited and parsed strictly. A picture
  address must be `https` with a public host name, not an IP address or a home-network name. That check is
  on the address as written: there is no DNS or redirect check, so a public name that resolves or redirects
  into the home network would still be requested (as a picture). A shop's name sits beside a fragment of
  its public key, as an aid to recognising it, not proof: anyone can copy the characters shown, though
  only the full key authenticates the listing.
- **Suggestions stay local:** the language model runs in a low-priority helper on this computer, with no
  network connection; the model runtime's own reporting is switched off. `npm run model` fetches one exact
  version and checks each file's SHA-256.
- **Tests need no external services:** `tests/setup.ts` makes every `fetch` and `WebSocket` throw. The
  local server's tests use real loopback HTTP and Unix sockets.
- **Pinned CI:** every GitHub Action is pinned to a full commit SHA, and each job gets only the permissions
  it needs. Every commit is scanned with gitleaks, and tracked files with a private-details check.
