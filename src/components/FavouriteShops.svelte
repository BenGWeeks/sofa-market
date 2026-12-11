<script lang="ts">
  /**
   * Favourite shops: the shops the signed-in person follows on Nostr that sell here, the most recently
   * followed first. Shown only signed in, with "Use who I follow on Nostr" on. Shops saved on this TV
   * by an older build, and not followed yet, follow in a small "Saved on this TV" part, each with
   * Follow (nothing is published for them unless it is pressed), and "Forget these" clears them.
   */
  import { app } from '../lib/app.svelte';
  import FollowButton from './FollowButton.svelte';
  import ShopAvatar from './ShopAvatar.svelte';
  import ShopName from './ShopName.svelte';
  const shown = $derived(!!app.userPubkey && (app.followTick, app.follows.on));
  const followed = $derived(shown ? app.followedShops() : []);
  const saved = $derived(shown ? app.savedOnTv() : []);
</script>
{#if followed.length || saved.length}
  <h2>Favourite shops</h2>
  {#if followed.length}
    <div class="strip">
      {#each followed as f (f.pubkey)}
        {@const face = app.face(f.pubkey)}
        <button class="fav" data-focusable data-key="fav-{f.market}-{f.pubkey}" onclick={() => app.router.push({ name: 'shop', pubkey: f.pubkey, market: f.market })}>
          <ShopAvatar picture={face.picture} name={face.name} size="4.2rem" />
          <span class="name"><ShopName pubkey={f.pubkey} /></span>
        </button>
      {/each}
    </div>
  {/if}
  {#if saved.length}
    <div class="saved">
      <h3 class="small muted">Saved on this TV</h3>
      <div class="strip">
        {#each saved as f (f.pubkey)}
          <div class="fav tv" data-key="saved-{f.pubkey}">
            <button class="shop" data-focusable data-key="saved-shop-{f.pubkey}" onclick={() => app.router.push({ name: 'shop', pubkey: f.pubkey, market: f.market })}>
              <ShopAvatar picture={app.face(f.pubkey).picture || f.picture} name={f.name} size="4.2rem" />
              <span class="name"><ShopName pubkey={f.pubkey} known={f.name} /></span>
            </button>
            <FollowButton pubkey={f.pubkey} name={app.shopName(f.pubkey) || f.name} />
          </div>
        {/each}
      </div>
      <div class="row"><button class="btn" data-focusable data-key="saved-forget" onclick={() => app.forgetSaved()}>Forget these</button></div>
    </div>
  {/if}
{/if}
<style>
  h2 { font-size: 1.8rem; margin-top: 0.4rem; }
  h3 { margin: 0; font-weight: 700; }
  .saved { display: grid; gap: 1rem; }
  /* Padding (and the matching negative margin) leaves room for the focus ring, which a scrolling strip would clip. */
  .strip { display: grid; grid-auto-flow: column; grid-auto-columns: calc((100% - 3 * 2rem) / 4); gap: 2rem; overflow-x: auto; scrollbar-width: none; padding: 1rem; margin: -1rem; }
  .fav { display: flex; align-items: center; gap: 1rem; min-width: 0; padding: 0.9rem 1.1rem; border-radius: calc(var(--radius) * 1.3); background: var(--surface); }
  .fav.tv { padding: 0.6rem 0.8rem; }
  .shop { display: flex; flex: 1; align-items: center; gap: 1rem; min-width: 0; }
  .name { flex: 1; min-width: 0; font-weight: 700; font-size: 1.6rem; line-height: 1.3; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; text-align: left; }
</style>
