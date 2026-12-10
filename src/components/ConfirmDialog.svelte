<script lang="ts">
  /** Cancel is focused first, so a stray OK press never confirms. */
  import { app } from '../lib/app.svelte';
  import type { Dialog } from '../lib/nav/router.svelte';
  import Frame from './Frame.svelte';
  let { dialog }: { dialog: Extract<Dialog, { kind: 'confirm' }> } = $props();
  // Taken before closing: `dialog` is gone once this has closed.
  async function yes() {
    const { onConfirm } = dialog;
    await app.router.closeDialog();
    await onConfirm();
  }
  async function no() {
    const { onCancel } = dialog;
    await app.router.closeDialog();
    await onCancel?.();
  }
</script>

<Frame title={dialog.title}>
  <p class="body">{dialog.body}</p>
  <div class="row end">
    <button class="btn" data-focusable data-autofocus onclick={no}>{dialog.cancelLabel ?? 'Cancel'}</button>
    <button class="btn" class:danger={dialog.danger} class:primary={!dialog.danger} data-focusable onclick={yes}>{dialog.confirmLabel}</button>
  </div>
</Frame>

<style>
  .body { font-size: 1.8rem; line-height: 1.45; white-space: pre-line; }
  .end { justify-content: flex-end; }
</style>
