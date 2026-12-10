<script lang="ts">
  let { filled = false }: { filled?: boolean } = $props();
</script>
<svg viewBox="0 0 24 24" aria-hidden="true" class:filled><path d="M12 20.6 4.3 13a5.1 5.1 0 0 1 0-7.2 5 5 0 0 1 7.1 0l.6.6.6-.6a5 5 0 0 1 7.1 0 5.1 5.1 0 0 1 0 7.2Z" /></svg>
<style>
  svg { width: 1.15em; height: 1.15em; flex: none; fill: none; stroke: currentColor; stroke-width: 2.2; stroke-linejoin: round; }
  .filled { fill: currentColor; }
</style>
