<script lang="ts">
  import { onMount } from 'svelte';
  import { app } from '../lib/app.svelte';
  import { listOf } from '../lib/market/live.svelte';
  import FilterBar from '../components/FilterBar.svelte';
  import Incomplete from '../components/Incomplete.svelte';
  import Results from '../components/Results.svelte';

  let { tag }: { tag: string } = $props();
  const live = listOf(app.router.current);
  const ask = () => app.fitting(app.catalog.byTag(tag), (p) => p.tags.includes(tag.toLowerCase()));
  const load = () => live.read(ask);
  onMount(() => void live.open(ask, (l) => app.catalog.standing(l), app.place.about));
</script>

<section class="screen">
  <div class="headline"><h1 class="cap">{tag}</h1>{#if live.ended && !live.down}<Incomplete partial={live.partial} onretry={load} />{/if}</div>
  <FilterBar onchange={() => void live.read(ask, app.place.about)} />
  <Results {live} onretry={load} empty="Nothing in this category right now." />
</section>

<style>.cap { text-transform: capitalize; }</style>
