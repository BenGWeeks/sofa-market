<script lang="ts">
  import { onDestroy } from 'svelte';
  import { app } from '../lib/app.svelte';
  import { accountName } from '../lib/market/account';
  import type { SavedAddress } from '../lib/market/addresses';
  import type { Delivery } from '../lib/market/order';
  import { onMount } from 'svelte';
  import { canSuggest } from '../lib/suggest/suggestions';
  import { countryName, shortCountry } from '../lib/market/places';
  import { ORDERING } from '../lib/ordering';
  import { ALWAYS_WAIT_LABEL, alwaysWaiting, shortRelay, SKIP_CONFIRM_BODY, SKIP_CONFIRM_LABEL, SKIP_LABEL, skipConfirmTitle } from '../lib/follow/change';
  import logoUrl from '../../assets/brand/logo.svg';
  import knowallUrl from '../../assets/brand/knowall-ai-light.png';

  // Saved addresses: placeholders until the phone unlocks one; unlocked copies live only in
  // this screen's memory and are wiped when it closes or the account changes.
  const saved = $derived((app.addressTick, app.userPubkey ? app.addresses.list(app.userPubkey) : []));
  let unlocked = $state<Record<string, SavedAddress>>({});
  let unlocking = $state('');
  let ownerOfUnlocked = '';
  $effect(() => { if (app.userPubkey !== ownerOfUnlocked) { ownerOfUnlocked = app.userPubkey; unlocked = {}; } });
  onDestroy(() => { unlocked = {}; });

  const lines: (keyof Delivery)[] = ['name', 'street', 'extra', 'city', 'state', 'postcode', 'country', 'email', 'phone'];

  async function unlock(id: string) {
    const signer = app.signer, pubkey = app.userPubkey;
    if (!signer || !pubkey) { app.router.openDialog({ kind: 'pair' }); return; }
    const same = app.samePerson();
    unlocking = id;
    app.toast('Unlock it on your phone…');
    try {
      const a = await app.addresses.unlock(pubkey, signer, id);
      if (same()) unlocked = { ...unlocked, [id]: a };
    } catch (e) {
      if (same()) app.toast((e as Error).message, 'error');
    } finally {
      unlocking = '';
    }
  }
  function hide(id: string) {
    const { [id]: _, ...rest } = unlocked;
    unlocked = rest;
  }
  function remove(id: string, label: string) {
    const pubkey = app.userPubkey, same = app.samePerson();
    app.router.openDialog({
      kind: 'confirm', danger: true, title: `Delete ${unlocked[id]?.nickname || label}?`,
      body: 'It is removed from this TV. Nothing else has a copy.', confirmLabel: 'Delete',
      onConfirm: () => { if (!same()) return; app.addresses.remove(pubkey, id); hide(id); app.addressesChanged(); app.toast('Saved address deleted', 'ok'); },
    });
  }
  function removeAll() {
    const pubkey = app.userPubkey, same = app.samePerson();
    app.router.openDialog({
      kind: 'confirm', danger: true, title: 'Delete all saved addresses?',
      body: `All ${saved.length} addresses saved on this TV for this Nostr account are removed. Nothing else has a copy.`, confirmLabel: 'Delete all',
      onConfirm: () => { if (!same()) return; app.addresses.clear(pubkey); unlocked = {}; app.addressesChanged(); app.toast('All saved addresses deleted', 'ok'); },
    });
  }

  const follows = $derived((app.followTick, { on: app.follows.on, count: app.follows.shops.length }));

  // Follow (FOLLOWING, never with ordering): the relays checked for the follow list that may be skipped when down, and those that are.
  const followRelays = $derived(app.userPubkey ? app.followRelays : null);

  function skipWhenDown(relay: string) {
    const pairing = app.pairing();
    app.router.openDialog({
      kind: 'confirm', title: skipConfirmTitle(relay), body: SKIP_CONFIRM_BODY, confirmLabel: SKIP_CONFIRM_LABEL, danger: true,
      onConfirm: () => { void app.skipRelayWhenDown(pairing, relay).then((done) => { if (done) app.toast(`${shortRelay(relay)} will be skipped when it can’t be reached or read`); }); },
    });
  }

  function alwaysWait(relay: string) {
    void app.alwaysWaitFor(app.pairing(), relay).then((done) => { if (done) app.toast(alwaysWaiting(relay)); });
  }

  function toggleFiat() {
    app.fiat = app.fiat ? '' : app.config.fiatCurrency || 'GBP';
  }
  onMount(() => void canSuggest((input, init) => fetch(input, init)).then((yes) => { app.canSuggest = yes; }));
  const clearLooks = () => app.router.openDialog({
    kind: 'confirm', title: 'Clear viewing history?', danger: true, confirmLabel: 'Clear it',
    body: 'This TV forgets everything you looked at, everything you said you weren’t interested in, and what it worked out from that. Home starts afresh. Your saved shops stay.',
    onConfirm: () => app.clearLooks(),
  });
</script>

<section class="screen">
  <h1>Settings</h1>
  <!-- The same two ways as the menu's account item: one sign-in, one Account page (where signing out is). -->
  <div class="panel stack">
    <h2>Your Nostr account</h2>
    {#if app.userPubkey}
      <p>Signed in as {accountName(app.userPubkey, app.account)} through your phone’s signer. Your key never leaves your phone.</p>
      <div class="row"><button class="btn" data-focusable data-key="settings-account" onclick={() => app.router.push({ name: 'account' })}>Your account</button></div>
      <p>Shops you follow on Nostr can come first in Shops, get a row on Home and help suggestions. <span class="muted">Reading who you follow sends your public key to the relays, then asks them about those shops. Nothing is published, and signing out forgets it.</span></p>
      {#if follows.on && follows.count}<p class="small muted">{follows.count} shop{follows.count === 1 ? '' : 's'} you follow sell{follows.count === 1 ? 's' : ''} here.</p>{/if}
      <div class="row"><button class="btn" data-focusable data-key="use-follows" aria-pressed={follows.on} onclick={() => app.setUseFollows(!app.follows.on)}>Use who I follow on Nostr: {follows.on ? 'on' : 'off'}</button></div>
    {:else}
      <p class="muted">Browsing works without signing in. {ORDERING ? 'To order or share, sign in' : 'Sign in'} with a remote signer on your phone (for example Amber). Private keys (nsec) are never accepted.</p>
      <div class="row"><button class="btn primary" data-focusable data-key="settings-sign-in" onclick={() => app.router.openDialog({ kind: 'pair' })}>Sign in with your phone</button></div>
    {/if}
  </div>

  {#if ORDERING}

  <div class="panel stack">
    <h2>Saved addresses</h2>
    {#if !app.userPubkey}
      <p class="muted">Sign in to see the delivery addresses saved on this TV for your Nostr account.</p>
    {:else if !saved.length}
      <p class="muted">None saved. At checkout, turn on “Save this address on this TV”: your phone locks it to your Nostr key and only the locked copy is kept here.</p>
    {:else}
      <p class="muted small">Locked to your Nostr key and kept only on this TV. Unlocking one asks your phone. If you lose your Nostr key, they can’t be opened again.</p>
      {#each saved as s (s.id)}
        {@const a = unlocked[s.id]}
        <div class="addr">
          <div class="what">
            <strong>{a ? a.nickname || s.label : s.label}</strong>
            {#if a}
              {#each lines as k (k)}{#if a.delivery[k]}<span class="small">{a.delivery[k]}</span>{/if}{/each}
            {:else}<span class="small muted">Locked</span>{/if}
          </div>
          <div class="row">
            {#if a}<button class="btn" data-focusable onclick={() => hide(s.id)}>Lock</button>
            {:else}<button class="btn" data-focusable disabled={!!unlocking} onclick={() => unlock(s.id)}>{unlocking === s.id ? 'Check your phone…' : 'Unlock'}</button>{/if}
            <button class="btn danger" data-focusable onclick={() => remove(s.id, s.label)}>Delete</button>
          </div>
        </div>
      {/each}
      <div class="row"><button class="btn danger" data-focusable onclick={removeAll}>Delete all</button></div>
    {/if}
  </div>

  {/if}

  <div class="panel stack">
    <h2>Prices</h2>
    <p>Fiat beside sats: <strong>{app.fiat || 'off'}</strong> {#if app.fiat && !app.rates[app.fiat]}<span class="muted small">(no rate yet)</span>{/if}</p>
    <div class="row"><button class="btn" data-focusable onclick={toggleFiat}>{app.fiat ? 'Hide fiat' : 'Show fiat'}</button><button class="btn" data-focusable onclick={() => app.refreshRates()}>Refresh rates</button></div>
  </div>

  <div class="panel stack">
    <h2>Delivery</h2>
    <p>You are in <strong>{countryName(app.place.country)}</strong>. <span class="muted">“Delivers to {shortCountry(app.place.country)}” and delivery prices go by this.</span></p>
    <div class="row"><button class="btn" data-focusable data-key="country" onclick={() => app.router.openDialog({ kind: 'country' })}>Change country</button></div>
  </div>

  <div class="panel stack">
    <h2>Suggestions</h2>
    <p>This TV can remember what you look at, to suggest more like it on Home. <span class="muted">That stays on this TV, for 90 days at most. It is never published or sent anywhere, and health, adult, drug and weapon listings are never remembered.</span></p>
    {#if app.remembering && !app.canSuggest}<p class="small muted">“Suggested for you” also needs its model on this TV (<code>npm run model</code>). Until then, only “Recently viewed” uses this.</p>{/if}
    <!-- Not until it is known what is kept (a moment at start): a change made before then would be undone when it comes. -->
    {#if app.looksStore === 'session' || !app.looksSaved}<p class="small warn">This TV’s storage isn’t available right now, so a change here lasts for this session only.</p>{/if}
    <div class="row">
      {#if app.looksStore === 'loading'}
        <button class="btn" data-focusable data-key="suggestions" disabled>Loading…</button>
        <button class="btn" data-focusable data-key="clear-looks" disabled>Loading…</button>
      {:else}
        <button class="btn" data-focusable data-key="suggestions" aria-pressed={app.remembering} onclick={() => app.setSuggestions(!app.looks.on)}>Suggestions: {app.remembering ? 'on' : 'off'}{app.looksStore === 'session' || !app.looksSaved ? ' (this session only)' : ''}</button>
        <button class="btn" data-focusable data-key="clear-looks" onclick={clearLooks}>Clear viewing history</button>
      {/if}
    </div>
  </div>

  <div class="panel about">
    <img class="app-logo" src={logoUrl} alt="" />
    <div class="stack">
      <h2>About Sofa Market</h2>
      <p>Shops from Plebeian, Conduit and more, on your TV. An independent app: it reads the open listings those marketplaces publish on Nostr, and isn’t affiliated with them.</p>
      <p class="muted small">For browsing: to buy something, open it on your phone. The TV never orders or pays. Version {__APP_VERSION__} · MIT licence</p>
    </div>
    <div class="credit">
      <span class="muted small">by</span>
      <img src={knowallUrl} alt="KnowAll AI" />
    </div>
  </div>

  <div class="panel stack">
    <h2>Relays</h2>
    <p class="small muted">Listings: {app.config.readRelays.join(', ')}</p>
    {#if ORDERING}<p class="small muted">Orders: only the relays in each shop’s own inbox list, always encrypted to the shop.</p>
    <p class="small muted">Signer: {app.config.signerRelays.join(', ')}</p>{/if}
    {#if followRelays?.skippable.length}
      <h3>Relays checked for your follow list</h3>
      <p class="small muted">Before each Follow or Unfollow, Sofa Market also checks these older relays, in case your newest follow list is only there. They aren’t in your current relay list, so you can let Follow skip one when it can’t be reached.</p>
      {#each followRelays.skippable as relay (relay)}
        <div class="row relay-row"><code>{shortRelay(relay)}</code><button class="btn" data-focusable data-key={`skip:${relay}`} onclick={() => skipWhenDown(relay)}>{SKIP_LABEL}</button></div>
      {/each}
    {/if}
    {#if followRelays?.skipped.length}
      <h3>Relays skipped when down</h3>
      <p class="small muted">Still checked when they can be reached. To make Follow wait for one every time, choose Always wait for it.</p>
      {#each followRelays.skipped as relay (relay)}
        <div class="row relay-row"><code>{shortRelay(relay)}</code><button class="btn" data-focusable data-key={`always-wait:${relay}`} onclick={() => alwaysWait(relay)}>{ALWAYS_WAIT_LABEL}</button></div>
      {/each}
    {/if}
  </div>
</section>

<style>
  .warn { color: var(--warn); }
  .relay-row { align-items: center; gap: 1rem; }
  .addr { display: flex; justify-content: space-between; align-items: center; gap: 2rem; padding: 1.2rem 1.6rem; border-radius: var(--radius); background: var(--surface-2); }
  .what { display: flex; flex-wrap: wrap; gap: 0.4rem 1.4rem; align-items: baseline; }
  .about { display: grid; grid-template-columns: auto 1fr auto; gap: 2.4rem; align-items: center; }
  .app-logo { width: 9rem; height: 9rem; border-radius: 2rem; }
  .credit { display: grid; justify-items: center; gap: 0.6rem; }
  .credit img { width: 11rem; height: auto; }
</style>
