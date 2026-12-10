<script lang="ts">
  import { onMount } from 'svelte';
  import { app } from '../lib/app.svelte';
  import type { Product } from '../lib/market/model';
  import Loading from '../components/Loading.svelte';
  import Incomplete from '../components/Incomplete.svelte';
  import Unreachable from '../components/Unreachable.svelte';
  import ProductGrid from '../components/ProductGrid.svelte';

  let { tag }: { tag: string } = $props();
  let products = $state<Product[]>([]);
  let loading = $state(true);
  let down = $state(false);
  let partial = $state.raw<Promise<boolean>>();
  async function load() {
    loading = true;
    down = false;
    try {
      const found = await app.catalog.byTag(tag);
      partial = found.partial;
      products = found;
    } catch { down = true; } finally { loading = false; }
  }
  onMount(load);
</script>

<section class="screen">
  <div class="headline"><h1 class="cap">{tag}</h1>{#if !loading && !down}<Incomplete {partial} onretry={load} />{/if}</div>
  {#if loading}<Loading />
  {:else if down}<Unreachable onretry={load} />
  {:else if products.length}<ProductGrid {products} />
  {:else}<p class="empty">Nothing in this category right now.</p>{/if}
</section>

<style>.cap { text-transform: capitalize; }</style>
