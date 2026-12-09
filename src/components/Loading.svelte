<script lang="ts">
  let { text = 'Asking the relays…' }: { text?: string } = $props();
</script>
<p class="loading muted"><span class="dot"></span>{text}</p>
<style>
  .loading { display: flex; gap: 1rem; align-items: center; font-size: 1.8rem; padding: 3rem 0; }
  .dot { width: 1.2rem; height: 1.2rem; border-radius: 50%; background: var(--accent); animation: pulse 1s ease-in-out infinite alternate; }
  @keyframes pulse { from { opacity: 0.25; transform: scale(0.8); } to { opacity: 1; transform: scale(1.1); } }
</style>
