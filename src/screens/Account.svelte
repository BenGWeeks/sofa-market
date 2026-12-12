<script lang="ts">
  /**
   * Who is signed in on this TV: their own Nostr profile, a QR to open it on the phone, and signing out.
   * With ordering off, the other accounts on this TV too (up to four): one is switched to with OK, no
   * phone needed; Add account signs in another with the phone. One whose phone stopped answering a
   * Follow says "Phone not answering", with Pair again.
   */
  import { onMount } from 'svelte';
  import { npubEncode } from 'nostr-tools/nip19';
  import { app } from '../lib/app.svelte';
  import { accountName, shortNpub } from '../lib/market/account';
  import { MAX_PAIRED } from '../lib/market/accounts';
  import { focusEl } from '../lib/nav/focus';
  import { ORDERING } from '../lib/ordering';
  import ShopAvatar from '../components/ShopAvatar.svelte';
  import QrCode from '../components/QrCode.svelte';

  const pubkey = $derived(app.userPubkey);
  const npub = $derived(pubkey ? npubEncode(pubkey) : '');
  const name = $derived(pubkey ? accountName(pubkey, app.account) : '');
  const accounts = $derived(ORDERING ? [] : app.pairedAccounts());
  const others = $derived(accounts.filter((a) => !a.active));
  let showQr = $state(false);
  const tag = (pk: string) => pk.slice(0, 8);

  onMount(() => { if (!ORDERING) app.knowPaired(); });

  /** Sign out of the active account: with others on this TV, the most recently used takes over. */
  const signOut = () => {
    const next = others[0];
    app.router.openDialog({
      kind: 'confirm', title: `Sign out of ${name}?`, confirmLabel: 'Sign out', danger: true,
      body: next ? `This TV forgets this account, and switches to ${next.name}. You can add it again with your phone at any time.` : 'This TV forgets your phone’s signer. You can sign in again with your phone at any time.',
      onConfirm: async () => {
        // Switched: the page reloads, and the next says so.
        if (next) { await app.signOutOf(app.userPubkey); return; }
        const forgot = await app.signOut();
        app.signedOutToast(forgot);
        app.router.tabTo({ name: 'home' });
      },
    });
  };
  /** Sign out of one that isn't the active one: only it is forgotten here. */
  const signOutOf = (a: { pubkey: string; name: string }) => app.router.openDialog({
    kind: 'confirm', title: `Sign out of ${a.name}?`, confirmLabel: 'Sign out', danger: true,
    body: 'This TV forgets this account. You can add it again with your phone at any time.',
    onConfirm: async () => {
      if (await app.signOutOf(a.pubkey)) app.toast(`Signed out of ${a.name}`);
      else app.toast(`Couldn’t forget ${a.name}: this TV’s storage is full.`, 'error');
      focusEl(document.querySelector<HTMLElement>('[data-key="account-add"]'));
    },
  });
  /** Another account, with the phone; with four already, says so, and offers to sign out of one first. */
  const add = () => {
    if (!app.accountsFull()) { app.router.openDialog({ kind: 'pair' }); return; }
    app.router.openDialog({
      kind: 'confirm', title: `This TV has ${MAX_PAIRED} accounts`, confirmLabel: 'Choose one',
      body: 'Sign out of one of them to add another.',
      onConfirm: () => { focusEl(document.querySelector<HTMLElement>('[data-key^="account-remove-"]')); },
    });
  };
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
      <button class="btn" data-focusable data-key="account-sign-out" onclick={signOut}>{ORDERING ? 'Sign out' : `Sign out of ${name}`}</button>
      <button class="btn" data-focusable data-key="account-back" onclick={() => app.router.back()}>Back</button>
    </div>
    {#if showQr}
      <div class="panel qr">
        <QrCode text="nostr:{npub}" size="22rem" />
        <p class="muted">Scan with your phone’s camera to open your profile in a Nostr app.</p>
      </div>
    {/if}
    {#if !ORDERING}
      <h2>Accounts on this TV</h2>
      <div class="accounts">
        {#each accounts as a (a.pubkey)}
          <div class="account" class:active={a.active}>
            {#if a.active}
              <div class="who-row"><ShopAvatar picture={a.picture} name={a.name} size="5rem" /><span class="name">{a.name}</span><span class="tag">Signed in</span></div>
              <!-- Its phone didn't answer a Follow: Sofa may have been taken off the signer app. Pairing again sets it right. -->
              {#if app.phoneOf(a.pubkey).silent}
                <span class="tag silent" data-key="account-silent">Phone not answering</span>
                <button class="btn" data-focusable data-key="account-pair-again" onclick={() => app.router.openDialog({ kind: 'pair', again: true })}>Pair again</button>
              {/if}
            {:else}
              <button class="btn who-row" data-focusable data-key="account-switch-{tag(a.pubkey)}" onclick={() => app.switchAccount(a.pubkey)}>
                <ShopAvatar picture={a.picture} name={a.name} size="5rem" /><span class="name">{a.name}</span><span class="muted small">Switch</span>
              </button>
              <button class="btn" data-focusable data-key="account-remove-{tag(a.pubkey)}" onclick={() => signOutOf(a)}>Sign out</button>
            {/if}
          </div>
        {/each}
      </div>
      <div class="row">
        <button class="btn" data-focusable data-key="account-add" onclick={add}>Add account</button>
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
  h2 { margin: 1rem 0 0; }
  .accounts { display: grid; gap: 1.2rem; }
  .account { display: flex; gap: 1.2rem; align-items: center; }
  .who-row { display: flex; gap: 1.6rem; align-items: center; min-width: 40rem; padding: 1rem 1.6rem; font-size: 2rem; text-align: left; }
  /* The active one: a quiet panel with its tag (lime is only ever the focus). */
  .account.active .who-row { background: var(--surface-2); border-radius: var(--radius); }
  .who-row .name { flex: 1; font-weight: 700; overflow-wrap: anywhere; }
  .silent { background: var(--surface-2); }
  .tag { font-size: 1.6rem; font-weight: 700; padding: 0.3rem 1rem; border-radius: 999rem; background: var(--raised); color: var(--fg); }
</style>
