<script lang="ts">
  import { app, shortKey } from '../lib/app.svelte';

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
  .mode.live { color: var(--live); }
</style>
