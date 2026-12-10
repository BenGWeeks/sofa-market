<script lang="ts">
  /** A shop's name; a soft placeholder while it is being looked up. `known` is one we remember. */
  import { app } from '../lib/app.svelte';
  let { pubkey, known = '' }: { pubkey: string; known?: string } = $props();
  const face = $derived(app.face(pubkey));
  $effect(() => app.faces.want([pubkey]));
</script>
{#if face.status === 'known'}{face.name}{:else if known}{known}{:else if face.status === 'none'}{face.name}{:else}<span class="wait" aria-label="Loading the shop’s name"></span>{/if}
<style>
  .wait { display: inline-block; width: 7em; max-width: 80%; height: 0.8em; border-radius: 0.4em; background: var(--raised); vertical-align: -0.05em; }
</style>
