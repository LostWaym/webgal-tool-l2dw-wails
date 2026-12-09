<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue'
import type { UnsavedChoice } from '../../../composables/usePreviewProjectDocument'

const dialog = ref<HTMLDialogElement>()
let resolve: ((choice: UnsavedChoice) => void) | undefined

function ask(): Promise<UnsavedChoice> {
  dialog.value!.showModal()
  return new Promise(done => { resolve = done })
}

function finish(choice: UnsavedChoice) {
  dialog.value?.close()
  resolve?.(choice)
  resolve = undefined
}

onBeforeUnmount(() => finish('cancel'))
defineExpose({ ask })
</script>

<template>
  <dialog ref="dialog" class="ui-dialog unsaved-project" aria-labelledby="unsaved-project-title"
    @cancel.prevent="finish('cancel')" @keydown.stop>
    <h2 id="unsaved-project-title">是否保存当前项目的修改？</h2>
    <footer>
      <button class="ui-button" autofocus @click="finish('cancel')">取消</button>
      <button class="ui-button" @click="finish('discard')">放弃修改</button>
      <button class="ui-button ui-button--primary" @click="finish('save')">保存</button>
    </footer>
  </dialog>
</template>

<style scoped>
.unsaved-project { padding: 20px; color: var(--ui-text); }
.unsaved-project::backdrop { background: var(--ui-scrim); }
h2 { margin: 0 0 18px; font-size: 16px; }
footer { display: flex; justify-content: flex-end; gap: 8px; }
</style>
