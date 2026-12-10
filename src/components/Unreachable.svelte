<script lang="ts">
  /** Shown when the relays didn't answer, so it never looks as if the market were empty. */
  let { onretry }: { onretry: () => void } = $props();
</script>
<div class="down" role="alert">
  <h2>Can’t reach the marketplaces</h2>
  <p class="muted">Their relays didn’t answer. Check the TV’s internet connection, then try again.</p>
  <div class="row"><button class="btn primary" data-focusable data-autofocus data-key="retry" onclick={onretry}>Try again</button></div>
</div>
<style>
  .down { display: grid; gap: 1.2rem; padding: 3rem 0; font-size: 1.7rem; }
</style>
