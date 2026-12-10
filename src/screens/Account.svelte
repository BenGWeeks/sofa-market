<script lang="ts">
  /** Who is signed in on this TV: their own Nostr profile, a QR to open it on the phone, and signing out. */
  import { npubEncode } from 'nostr-tools/nip19';
  import { app } from '../lib/app.svelte';
  import { accountName, shortNpub } from '../lib/market/account';
  import ShopAvatar from '../components/ShopAvatar.svelte';
  import QrCode from '../components/QrCode.svelte';

  const pubkey = $derived(app.userPubkey);
  const npub = $derived(pubkey ? npubEncode(pubkey) : '');
  const name = $derived(pubkey ? accountName(pubkey, app.account) : '');
  let showQr = $state(false);

  const signOut = () => app.router.openDialog({
    kind: 'confirm', title: 'Sign out?', confirmLabel: 'Sign out', danger: true,
    body: 'This TV forgets your phone’s signer. You can sign in again with your phone at any time.',
    onConfirm: async () => {
      const forgot = await app.signOut();
      app.toast(forgot ? 'Signed out' : 'Signed out here, but the TV couldn’t forget the saved login: it may sign you back in after a restart.', forgot ? 'info' : 'error');
      app.router.tabTo({ name: 'home' });
    },
  });
</script>

<section class="screen">
  {#if pubkey}
    <div class="who">
      <ShopAvatar picture={app.account?.picture ?? ''} {name} size="10rem" />
      <div class="stack">
        <h1>{name}</h1>
        <p class="key">{shortNpub(pubkey)}</p>
        {#if app.account?.nip05}<p class="muted">{app.account.nip05}</p>{/if}
      </div>
    </div>
    {#if app.account?.about}<p class="about">{app.account.about}</p>{/if}
    <p class="small muted full">{npub}</p>
    <div class="row">
      <button class="btn" data-focusable data-key="account-qr" aria-expanded={showQr} onclick={() => (showQr = !showQr)}>{showQr ? 'Hide the code' : 'Show my profile on my phone'}</button>
      <button class="btn" data-focusable data-key="account-sign-out" onclick={signOut}>Sign out</button>
      <button class="btn" data-focusable data-key="account-back" onclick={() => app.router.back()}>Back</button>
    </div>
    {#if showQr}
      <div class="panel qr">
        <QrCode text="nostr:{npub}" size="22rem" />
        <p class="muted">Scan with your phone’s camera to open your profile in a Nostr app.</p>
      </div>
    {/if}
  {:else}
    <h1>Not signed in</h1>
    <p class="muted">Browsing works without signing in.</p>
    <div class="row">
      <button class="btn primary" data-focusable data-key="account-sign-in" onclick={() => app.router.openDialog({ kind: 'pair' })}>Sign in with your phone</button>
      <button class="btn" data-focusable data-key="account-back" onclick={() => app.router.back()}>Back</button>
    </div>
  {/if}
</section>

<style>
  .screen { display: grid; gap: 2rem; max-width: 70rem; padding-bottom: 3rem; }
  .who { display: flex; gap: 2.4rem; align-items: center; }
  h1 { margin: 0; overflow-wrap: anywhere; }
  .key { font-size: 1.8rem; font-weight: 700; margin: 0; }
  .who p { margin: 0; overflow-wrap: anywhere; }
  .about { font-size: 1.7rem; line-height: 1.45; white-space: pre-line; overflow-wrap: anywhere; margin: 0; }
  .full { overflow-wrap: anywhere; margin: 0; }
  .qr { display: flex; gap: 2.4rem; align-items: center; justify-self: start; }
  .qr p { max-width: 24rem; }
</style>
