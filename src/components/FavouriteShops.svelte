<script lang="ts">
  /** One row of saved shops, from what this TV remembers, so it never waits for a relay. */
  import { app } from '../lib/app.svelte';
  import Heart from './Heart.svelte';
  import ShopAvatar from './ShopAvatar.svelte';
  const shops = $derived((app.favouriteTick, app.favourites.shops));
</script>
{#if shops.length}
  <h2>Favourite shops</h2>
  <div class="strip">
    {#each shops as f (f.market + f.pubkey)}
      <button class="fav" data-focusable data-key="fav-{f.market}-{f.pubkey}" onclick={() => app.router.push({ name: 'shop', pubkey: f.pubkey, market: f.market })}>
        <ShopAvatar picture={f.picture} name={f.name} size="4.2rem" />
        <span class="name">{f.name || 'Unnamed shop'}</span>
        <span class="heart"><Heart filled /></span>
      </button>
    {/each}
  </div>
{/if}
<style>
  h2 { font-size: 1.8rem; margin-top: 0.4rem; }
  /* Padding (and the matching negative margin) leaves room for the focus ring, which a scrolling strip would clip. */
  .strip { display: grid; grid-auto-flow: column; grid-auto-columns: calc((100% - 4 * 2rem) / 5); gap: 2rem; overflow-x: auto; scrollbar-width: none; padding: 1rem; margin: -1rem; }
  .fav { display: flex; align-items: center; gap: 1rem; min-width: 0; padding: 0.9rem 1.1rem; border-radius: calc(var(--radius) * 1.3); background: var(--surface); border: 0.1rem solid var(--line); }
  .fav:focus { border-color: var(--accent); }
  .name { flex: 1; min-width: 0; font-weight: 700; font-size: 1.5rem; line-height: 1.2; overflow: hidden; overflow-wrap: anywhere; display: -webkit-box; -webkit-line-clamp: 2; line-clamp: 2; -webkit-box-orient: vertical; }
  .heart { display: grid; color: var(--accent); font-size: 1.3rem; }
</style>
