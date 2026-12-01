<script setup lang="ts">
import { useNumberInput } from '../../composables/useNumberInput'

const props = withDefaults(defineProps<{
  modelValue: number
  step?: number
  min?: number
  max?: number
  /** null 保留原始数值精度。 */
  precision?: number | null
  integer?: boolean
  rejectOverflow?: boolean
  disabled?: boolean
  readonly?: boolean
  /** 使用调用方的输入框样式。 */
  plain?: boolean
  contextKey?: string | number
}>(), { step: 1, precision: 2, rejectOverflow: false })

const emit = defineEmits<{ (e: 'update:modelValue', value: number): void }>()
const input = useNumberInput(props, value => emit('update:modelValue', value))
</script>

<template>
  <input
    type="text"
    :inputmode="integer ? 'numeric' : 'decimal'"
    :class="{ 'number-input': !plain }"
    :value="input.text.value"
    :aria-invalid="input.invalid.value || undefined"
    :disabled="disabled"
    :readonly="readonly"
    autocomplete="off"
    spellcheck="false"
    @focus="input.onFocus"
    @input="input.onInput"
    @blur="input.onBlur"
    @keydown="input.onKeydown"
    @compositionstart="input.onCompositionStart"
    @compositionend="input.onCompositionEnd"
    @wheel="input.onWheel"
  />
</template>

<style scoped>
.number-input {
  font-variant-numeric: tabular-nums;
  flex: 1;
  width: 100%;
  min-width: 0;
  padding: 8px 12px;
  background: var(--ui-field-fill);
  border: 1px solid var(--ui-edge);
  border-radius: var(--ui-radius-compact);
  color: var(--ui-text);
  font-size: 13px;
  transition: border-color 0.15s, background-color 0.15s, box-shadow 0.15s;
  box-sizing: border-box;
  font-family: inherit;
  box-shadow: var(--ui-control-shadow);
  text-align: left;
}
input { user-select: text; }
.number-input:hover, .number-input:focus { border-color: var(--ui-link); }
.number-input:focus-visible { outline: 1px solid var(--ui-link); outline-offset: -2px; }
.number-input:focus {
  background: var(--ui-well);
  box-shadow: inset 0 1px 3px var(--ui-shadow);
}
</style>
