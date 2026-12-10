<script lang="ts">
  import { onDestroy } from 'svelte';
  import { app, shortKey } from '../lib/app.svelte';
  import type { SavedAddress } from '../lib/market/addresses';
  import type { Delivery } from '../lib/market/order';
  import logoUrl from '../../assets/brand/logo.svg';
  import knowallUrl from '../../assets/brand/knowall-ai-lime.png';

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
    unlocking = id;
    app.toast('Unlock it on your phone…');
    try {
      const a = await app.addresses.unlock(pubkey, signer, id);
      if (app.userPubkey === pubkey) unlocked = { ...unlocked, [id]: a };
    } catch (e) {
      app.toast((e as Error).message, 'error');
    } finally {
      unlocking = '';
    }
  }
  function hide(id: string) {
    const { [id]: _, ...rest } = unlocked;
    unlocked = rest;
  }
  function remove(id: string, label: string) {
    const pubkey = app.userPubkey;
    app.router.openDialog({
      kind: 'confirm', danger: true, title: `Delete ${unlocked[id]?.nickname || label}?`,
      body: 'It is removed from this TV. Nothing else has a copy.', confirmLabel: 'Delete',
      onConfirm: () => { app.addresses.remove(pubkey, id); hide(id); app.addressesChanged(); app.toast('Saved address deleted', 'ok'); },
    });
  }
  function removeAll() {
    const pubkey = app.userPubkey;
    app.router.openDialog({
      kind: 'confirm', danger: true, title: 'Delete all saved addresses?',
      body: `All ${saved.length} addresses saved on this TV for this Nostr account are removed. Nothing else has a copy.`, confirmLabel: 'Delete all',
      onConfirm: () => { app.addresses.clear(pubkey); unlocked = {}; app.addressesChanged(); app.toast('All saved addresses deleted', 'ok'); },
    });
  }

  function toggleLive() {
    if (app.mode === 'live') { app.setMode('dry-run'); app.toast('Back to DRY RUN: nothing will be sent.'); return; }
    app.router.openDialog({
      kind: 'confirm', danger: true, title: 'Switch to LIVE?',
      body: 'In LIVE mode, orders and notes are signed on your phone and sent to real shops and relays, and real Lightning invoices are requested from shops.\nEach order still asks you to confirm first, and the TV never pays anything: you pay with your phone wallet.\nLIVE switches off again when the app restarts.',
      confirmLabel: 'Go LIVE', onConfirm: () => { app.setMode('live', true); app.toast('LIVE mode on', 'ok'); },
    });
  }
  function toggleFiat() {
    app.fiat = app.fiat ? '' : app.config.fiatCurrency || 'GBP';
  }
</script>

<section class="screen">
  <h1>Settings</h1>
  <div class="panel stack">
    <h2>Your Nostr account</h2>
    {#if app.userPubkey}
      <p>Signed in as {shortKey(app.userPubkey)} through your phone’s signer. Your key never leaves your phone.</p>
      <div class="row"><button class="btn" data-focusable onclick={() => app.signOut()}>Sign out</button></div>
    {:else}
      <p class="muted">Browsing works without signing in. To order or share, sign in with a remote signer on your phone (for example Amber). Private keys (nsec) are never accepted.</p>
      <div class="row"><button class="btn primary" data-focusable data-autofocus onclick={() => app.router.openDialog({ kind: 'pair' })}>Sign in with your phone</button></div>
    {/if}
  </div>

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

  <div class="panel stack">
    <h2>Sending</h2>
    <p>Mode: <strong class:live={app.mode === 'live'} class="mode">{app.mode === 'live' ? 'LIVE' : 'DRY RUN'}</strong></p>
    <p class="muted small">DRY RUN builds orders and notes and shows them, but signs and sends nothing and creates no invoices.</p>
    <div class="row"><button class="btn" class:danger={app.mode !== 'live'} data-focusable onclick={toggleLive}>{app.mode === 'live' ? 'Back to DRY RUN' : 'Switch to LIVE…'}</button></div>
  </div>

  <div class="panel stack">
    <h2>Prices</h2>
    <p>Fiat beside sats: <strong>{app.fiat || 'off'}</strong> {#if app.fiat && !app.rates[app.fiat]}<span class="muted small">(no rate yet)</span>{/if}</p>
    <div class="row"><button class="btn" data-focusable onclick={toggleFiat}>{app.fiat ? 'Hide fiat' : 'Show fiat'}</button><button class="btn" data-focusable onclick={() => app.refreshRates()}>Refresh rates</button></div>
  </div>

  <div class="panel about">
    <img class="app-logo" src={logoUrl} alt="" />
    <div class="stack">
      <h2>About Sofa Market</h2>
      <p>Shops from Plebeian, Conduit and more, on your TV. An independent app: it reads the open listings those marketplaces publish on Nostr, and isn’t affiliated with them.</p>
      <p class="muted small">Version {__APP_VERSION__} · MIT licence</p>
    </div>
    <div class="credit">
      <span class="muted small">by</span>
      <img src={knowallUrl} alt="KnowAll AI" />
    </div>
  </div>

  <div class="panel stack">
    <h2>Relays</h2>
    <p class="small muted">Listings: {app.config.readRelays.join(', ')}</p>
    <p class="small muted">Orders (Gamma / Plebeian): {app.config.gammaOrderRelays.join(', ')}</p>
    <p class="small muted">Orders (Conduit fallback): {app.config.conduitOrderRelays.join(', ')}</p>
    <p class="small muted">Signer: {app.config.signerRelays.join(', ')}</p>
  </div>
</section>

<style>
  .mode { color: var(--dry); }
  .addr { display: flex; justify-content: space-between; align-items: center; gap: 2rem; padding: 1.2rem 1.6rem; border-radius: var(--radius); background: var(--surface-2); }
  .what { display: flex; flex-wrap: wrap; gap: 0.4rem 1.4rem; align-items: baseline; }
  .mode.live { color: var(--live); }
  .about { display: grid; grid-template-columns: auto 1fr auto; gap: 2.4rem; align-items: center; }
  .app-logo { width: 9rem; height: 9rem; border-radius: 2rem; box-shadow: 0 0 2.4rem rgba(157, 254, 10, 0.25); }
  .credit { display: grid; justify-items: center; gap: 0.6rem; padding-left: 2.4rem; border-left: 0.1rem solid var(--line); }
  .credit img { width: 11rem; height: auto; }
</style>
