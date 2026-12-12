import { computed, nextTick, ref, watch } from 'vue'
import { adjustNumber, parseNumberText } from '../utils/numberAdjustment'

interface NumberInputOptions {
  modelValue: number
  min?: number
  max?: number
  step?: number
  precision?: number | null
  integer?: boolean
  rejectOverflow?: boolean
  disabled?: boolean
  readonly?: boolean
  contextKey?: string | number
}

// 文本草稿与生效值分离，父级回写和运行时刷新不打断正在输入的文本。
export function useNumberInput(options: NumberInputOptions, update: (value: number) => void) {
  const focused = ref(false)
  const composing = ref(false)
  const dirty = ref(false)
  const text = ref(format(options.modelValue))
  let revision = 0

  function format(value: number) {
    if (!Number.isFinite(value)) return ''
    return options.precision == null ? String(value) : value.toFixed(options.precision)
  }

  function inRange(value: number) {
    return (options.min === undefined || value >= options.min) &&
      (options.max === undefined || value <= options.max)
  }

  function parse() {
    const value = parseNumberText(text.value)
    return value !== null && (!options.integer || Number.isInteger(value)) ? value : null
  }

  const invalid = computed(() => {
    const value = parse()
    return value === null || !inRange(value)
  })

  function normalize(value: number) {
    const rounded = options.precision == null ? value : Number(value.toFixed(options.precision))
    return Math.max(options.min ?? -Infinity, Math.min(options.max ?? Infinity, rounded))
  }

  function apply(value: number) {
    if (!options.disabled && !options.readonly && value !== options.modelValue) update(value)
  }

  function onFocus() {
    focused.value = true
  }

  function onInput(event: Event) {
    text.value = (event.target as HTMLInputElement).value
    dirty.value = true
    if (composing.value || (event as InputEvent).isComposing) return
    const value = parse()
    if (value !== null && inRange(value)) apply(normalize(value))
  }

  function resetText() {
    text.value = format(options.modelValue)
    dirty.value = false
  }

  async function onBlur() {
    focused.value = false
    const currentRevision = ++revision
    if (dirty.value && !composing.value) {
      const value = parse()
      if (value !== null && !inRange(value) && !options.rejectOverflow) apply(normalize(value))
    }
    composing.value = false
    dirty.value = false
    await nextTick()
    if (revision === currentRevision && !focused.value) resetText()
  }

  function onKeydown(event: KeyboardEvent) {
    if (event.key !== 'Enter' && event.key !== 'Escape') return
    event.stopPropagation()
    if (event.isComposing || composing.value || event.keyCode === 229) return
    event.preventDefault()
    if (event.key === 'Escape') resetText()
    ;(event.target as HTMLInputElement).blur()
  }

  function onCompositionStart() {
    composing.value = true
  }

  function onCompositionEnd(event: CompositionEvent) {
    composing.value = false
    onInput(event)
    if (!focused.value) void onBlur()
  }

  function onWheel(event: WheelEvent) {
    if (options.disabled || options.readonly || composing.value ||
      (!focused.value && !event.altKey) || event.ctrlKey || event.metaKey || !event.deltaY) return
    event.preventDefault()
    event.stopPropagation()
    const parsed = parse()
    const value = adjustNumber(parsed !== null && inRange(parsed) ? parsed : options.modelValue,
      event.deltaY < 0 ? 1 : -1, {
        step: options.step ?? 1, min: options.min, max: options.max,
        precision: options.precision ?? 10,
      })
    text.value = format(value)
    dirty.value = false
    apply(value)
  }

  watch(() => options.modelValue, () => {
    if (!focused.value || !dirty.value) resetText()
  })
  watch(() => options.contextKey, () => {
    revision++
    composing.value = false
    resetText()
  })

  return { text, invalid, onFocus, onInput, onBlur, onKeydown, onWheel, onCompositionStart, onCompositionEnd }
}
