<script lang="ts">
  import { onMount } from 'svelte';
  import { app } from '../lib/app.svelte';
  import { LiveList } from '../lib/market/live.svelte';
  import Loading from '../components/Loading.svelte';
  import Incomplete from '../components/Incomplete.svelte';
  import Unreachable from '../components/Unreachable.svelte';
  import ProductGrid from '../components/ProductGrid.svelte';

  let { tag }: { tag: string } = $props();
  const live = new LiveList();
  const load = () => live.read(() => app.catalog.byTag(tag));
  onMount(load);
</script>

<section class="screen">
  <div class="headline"><h1 class="cap">{tag}</h1>{#if live.ended && !live.down}<Incomplete partial={live.partial} onretry={load} />{/if}</div>
  {#if live.loading}<Loading />
  {:else if live.down}<Unreachable onretry={load} />
  {:else if live.products.length}<ProductGrid products={live.products} />
  {:else}<p class="empty">Nothing in this category right now.</p>{/if}
</section>

<style>.cap { text-transform: capitalize; }</style>
