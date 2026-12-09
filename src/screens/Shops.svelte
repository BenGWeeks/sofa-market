<script lang="ts">
  import { onMount } from 'svelte';
  import { app } from '../lib/app.svelte';
  import { Catalog, type Shop } from '../lib/market/catalog';
  import type { MerchantProfile } from '../lib/market/model';
  import Loading from '../components/Loading.svelte';

  let shops = $state<Shop[]>([]);
  let profiles = $state(new Map<string, MerchantProfile>());
  let loading = $state(true);

  onMount(async () => {
    try {
      shops = Catalog.shops(await app.catalog.latest(400)).slice(0, 40);
      profiles = await app.catalog.profilesFor(shops.map((s) => s.pubkey));
    } finally {
      loading = false;
    }
  });
</script>

<section class="screen">
  <h1>Shops</h1>
  {#if loading}<Loading />
  {:else if !shops.length}<p class="empty">No shops found.</p>
  {:else}
    <div class="grid">
      {#each shops as s (s.pubkey)}
        {@const p = profiles.get(s.pubkey)}
        <button class="shop" data-focusable data-key="shop-{s.pubkey}" onclick={() => app.router.push({ name: 'shop', pubkey: s.pubkey })}>
          {#if p?.picture}<img src={p.picture} alt="" loading="lazy" referrerpolicy="no-referrer" />{:else}<span class="avatar">{(p?.name || '?').slice(0, 1)}</span>{/if}
          <span class="name">{p?.name || 'Unnamed shop'}</span>
          <span class="small muted">{s.count} recent listing{s.count === 1 ? '' : 's'}</span>
        </button>
      {/each}
    </div>
  {/if}
</section>

<style>
  .grid { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 2rem; }
  .shop { display: grid; justify-items: center; gap: 0.8rem; padding: 2rem 1.2rem; border-radius: calc(var(--radius) * 1.3); background: var(--surface); border: 0.1rem solid var(--line); text-align: center; }
  .shop:focus { transform: scale(1.05); }
  img, .avatar { width: 9rem; height: 9rem; border-radius: 50%; object-fit: cover; background: var(--surface-2); display: grid; place-items: center; font-size: 4rem; font-weight: 800; text-transform: uppercase; color: var(--muted); }
  .name { font-weight: 700; font-size: 1.7rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%; }
</style>
