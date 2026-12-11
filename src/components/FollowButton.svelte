<script lang="ts">
  /**
   * Follow / Following, for a shop (FOLLOWING): the shop's key in the signed-in person's public Nostr
   * follow list. Signed out, it reads "Follow", and pressing it says to sign in and opens the sign-in
   * (the Follow carries on once paired). Pressing it reads the list in full first, then asks (see
   * app.askFollow), and the phone signs the one change. Following: pressing it asks "Unfollow …?".
   * Leaving the page before the question stops the read, and nothing is asked.
   */
  import { onDestroy } from 'svelte';
  import { app } from '../lib/app.svelte';
  import { FOLLOWING } from '../lib/features';
  import { ORDERING } from '../lib/ordering';
  let { pubkey, name = '' }: { pubkey: string; name?: string } = $props();
  const following = $derived(app.followingShop(pubkey));
  const busy = $derived(app.followBusy.has(pubkey));
  const reading = new AbortController();
  onDestroy(() => reading.abort());
</script>
{#if FOLLOWING && !ORDERING}
  <!-- aria-disabled, not disabled: a disabled button would lose the remote's focus. -->
  <button class="btn" data-focusable data-key="follow" aria-pressed={following} aria-disabled={busy} onclick={() => void app.askFollow({ pubkey, name: name || app.shopName(pubkey) || 'this shop' }, reading.signal)}>
    {following ? 'Following' : 'Follow'}
  </button>
{/if}
